import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { ValetError } from "../dist/errors.js";
import { createUpstream, HttpUpstream, StdioUpstream } from "../dist/upstream.js";
import {
  cleanupRoot,
  isAlive,
  MOCK,
  readJson,
  SDK_HTTP,
  SDK_STDIO,
  sleep,
  tempRoot,
  waitFor,
} from "./helpers.mjs";

const baseOptions = {
  enabled: true,
  idleTimeoutMs: 300000,
  timeoutMs: 300000,
  initTimeoutMs: 60000,
  maxConcurrent: 1,
  maxQueued: 16,
  parkAfterFailures: 3,
  parkedRetryMs: 300000,
};

let root;
test.before(() => {
  root = tempRoot();
});
test.after(() => {
  cleanupRoot(root);
});

const localConfig = (env = {}, overrides = {}) => ({
  type: "local",
  command: [process.execPath, MOCK],
  cwd: root,
  env: Object.fromEntries(
    Object.entries({ MOCK_NAME: "mock", ...env }).map(([k, v]) => [k, String(v)]),
  ),
  ...baseOptions,
  ...overrides,
});

const remoteConfig = (url, headers = {}, overrides = {}) => ({
  type: "remote",
  url,
  headers,
  transport: "http",
  ...baseOptions,
  ...overrides,
});

const startHttp = async (handler) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    const record = { method: req.method, url: req.url, headers: req.headers, body };
    requests.push(record);
    res.on("error", () => {});
    await handler(record, res, requests);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/mcp`;
  return {
    url,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
};

const jsonRpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });

test("stdio upstream initializes, lists, calls concurrently, and maps errors", async () => {
  const upstream = new StdioUpstream(localConfig(), {
    canonicalConfigPath: path.join(root, "config.jsonc"),
  });
  try {
    await upstream.initialize();
    const tools = await upstream.listTools();
    const names = tools.map((tool) => tool.name);
    assert.ok(names.includes("echo"));
    assert.ok(names.includes("slow"));
    const [echo, slow] = await Promise.all([
      upstream.callTool("echo", { text: "hello" }),
      upstream.callTool("slow", { ms: 120 }),
    ]);
    assert.equal(echo.content[0].text, "hello");
    assert.equal(slow.content[0].text, "slept");
    await assert.rejects(
      () => upstream.callTool("fail", {}),
      (error) =>
        error instanceof ValetError &&
        error.code === "MCP_TRANSPORT" &&
        /tool exploded/.test(error.message),
    );
    const isError = await upstream.callTool("isError", {});
    assert.equal(isError.isError, true);
    assert.equal(isError.content[0].text, "failure result");
  } finally {
    await upstream.terminate();
  }
});

test("stdio upstream negotiates older versions and rejects unsupported or missing versions", async () => {
  const older = new StdioUpstream(localConfig({ MOCK_PROTOCOL: "2025-06-18" }));
  try {
    await older.initialize();
  } finally {
    await older.terminate();
  }
  for (const value of ["missing", "1999-01-01"]) {
    const upstream = new StdioUpstream(localConfig({ MOCK_PROTOCOL: value }));
    try {
      await assert.rejects(
        () => upstream.initialize(),
        (error) => error instanceof ValetError && error.code === "MCP_TRANSPORT",
      );
    } finally {
      await upstream.terminate();
    }
  }
});

test("stdio upstream disables internal timer under daemon signal and supports abort", async () => {
  const upstream = new StdioUpstream(localConfig(), { timeoutMs: 80 });
  try {
    await upstream.initialize({ signal: new AbortController().signal });
    const controller = new AbortController();
    const value = await upstream.callTool("slow", { ms: 220 }, { signal: controller.signal });
    assert.equal(value.content[0].text, "slept");
    await assert.rejects(
      () => upstream.callTool("slow", { ms: 250 }),
      (error) =>
        error instanceof ValetError &&
        error.code === "MCP_TRANSPORT" &&
        /timeout/i.test(error.message),
    );
    const aborter = new AbortController();
    setTimeout(() => aborter.abort(), 30);
    await assert.rejects(
      () => upstream.callTool("slow", { ms: 400 }, { signal: aborter.signal }),
      /aborted/i,
    );
    const echo = await upstream.callTool(
      "echo",
      { text: "still alive" },
      { signal: new AbortController().signal },
    );
    assert.equal(echo.content[0].text, "still alive");
  } finally {
    await upstream.terminate();
  }
});

test("stdio upstream replies -32601 to server requests and reports tool list changes", async () => {
  const responseFile = path.join(root, "server-request-response.json");
  let changes = 0;
  const upstream = new StdioUpstream(localConfig({ MOCK_SERVER_REQ_RESPONSE_FILE: responseFile }), {
    onToolsChanged: () => {
      changes += 1;
    },
  });
  try {
    await upstream.initialize();
    await upstream.callTool("server_request", {});
    const reply = await waitFor(() =>
      fs.existsSync(responseFile) ? readJson(responseFile) : null,
    );
    assert.equal(reply.id, 900);
    assert.equal(reply.error.code, -32601);
    await upstream.callTool("notify", {});
    await waitFor(() => changes === 1);
  } finally {
    await upstream.terminate();
  }
});

test("stdio upstream termination kills the process group including grandchildren", async () => {
  const grandchildFile = path.join(root, "grandchild.pid");
  const primaryFile = path.join(root, "primary.pid");
  const upstream = new StdioUpstream(
    localConfig({
      MOCK_GRANDCHILD_PID_FILE: grandchildFile,
      MOCK_GRANDCHILD_IGNORE_SIGTERM: "1",
      MOCK_IGNORE_SIGTERM: "1",
      MOCK_PID_FILE: primaryFile,
    }),
  );
  try {
    await upstream.initialize();
    await waitFor(() => fs.existsSync(grandchildFile), {
      timeout: 3000,
      label: "grandchild pid file",
    });
    const childPid = Number(fs.readFileSync(grandchildFile, "utf8"));
    const parentPid = Number(fs.readFileSync(primaryFile, "utf8"));
    assert.equal(isAlive(childPid), true);
    assert.equal(isAlive(parentPid), true);
    const started = Date.now();
    await upstream.terminate();
    assert.equal(isAlive(parentPid), false);
    assert.equal(isAlive(childPid), false);
    assert.ok(Date.now() - started < 4000);
  } finally {
    await upstream.terminate();
  }
});

test("stdio upstream termination escalates for a SIGTERM-ignoring grandchild when the parent exits", async () => {
  const grandchildFile = path.join(root, "grandchild-exit-parent.pid");
  const primaryFile = path.join(root, "primary-exit-parent.pid");
  const upstream = new StdioUpstream(
    localConfig({
      MOCK_GRANDCHILD_PID_FILE: grandchildFile,
      MOCK_GRANDCHILD_IGNORE_SIGTERM: "1",
      MOCK_PID_FILE: primaryFile,
    }),
  );
  try {
    await upstream.initialize();
    await waitFor(() => fs.existsSync(grandchildFile), {
      timeout: 3000,
      label: "grandchild pid file",
    });
    const childPid = Number(fs.readFileSync(grandchildFile, "utf8"));
    const parentPid = Number(fs.readFileSync(primaryFile, "utf8"));
    assert.equal(isAlive(childPid), true);
    assert.equal(isAlive(parentPid), true);
    const started = Date.now();
    await upstream.terminate();
    assert.equal(isAlive(parentPid), false);
    assert.equal(isAlive(childPid), false);
    assert.ok(Date.now() - started >= 700 && Date.now() - started < 3500);
  } finally {
    await upstream.terminate();
  }
});

test("Streamable HTTP negotiates older version, sends headers/session, parses JSON and SSE", async () => {
  const server = await startHttp((request, res) => {
    const { body } = request;
    if (body.method === "initialize") {
      res.setHeader("mcp-session-id", "sess-1");
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          jsonRpcResult(body.id, {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            instructions: "Use HTTP tools.",
          }),
        ),
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      assert.equal(request.headers["mcp-session-id"], "sess-1");
      res.statusCode = 202;
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      assert.equal(request.headers["mcp-protocol-version"], "2025-06-18");
      assert.equal(request.headers["mcp-session-id"], "sess-1");
      assert.equal(request.headers.authorization, "Bearer secret-token");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(jsonRpcResult(body.id, { tools: [{ name: "t1" }] })));
      return;
    }
    if (body.method === "tools/call") {
      res.setHeader("content-type", "text/event-stream");
      res.write(
        `event: message\ndata: ${JSON.stringify(jsonRpcResult(body.id, { content: [{ type: "text", text: "sse-ok" }] }))}\n\n`,
      );
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const upstream = new HttpUpstream(
    remoteConfig(server.url, { Authorization: "Bearer secret-token" }),
  );
  try {
    await upstream.initialize();
    assert.equal(server.requests[0].headers["mcp-protocol-version"], "2025-11-25");
    assert.equal(upstream.instructions, "Use HTTP tools.");
    const tools = await upstream.listTools();
    assert.deepEqual(tools, [{ name: "t1" }]);
    const called = await upstream.callTool("t1", { a: 1 });
    assert.equal(called.content[0].text, "sse-ok");
    const initialized = server.requests.find(
      (request) => request.body?.method === "notifications/initialized",
    );
    assert.ok(initialized);
    assert.equal(initialized.body.id, undefined);
  } finally {
    await server.close();
  }
});

test("upstream instructions are capped at 32 KiB per server", async () => {
  const below = "x".repeat(32 * 1024 - 1);
  const exact = "x".repeat(32 * 1024);
  const over = "x".repeat(32 * 1024 + 1);
  const stdioInstructions = async (text) => {
    const upstream = new StdioUpstream(localConfig({ MOCK_INSTRUCTIONS: text }), {
      canonicalConfigPath: path.join(root, "config.jsonc"),
    });
    try {
      await upstream.initialize();
      return upstream.instructions;
    } finally {
      await upstream.terminate();
    }
  };
  assert.equal(await stdioInstructions(below), below);
  assert.equal(await stdioInstructions(exact), exact);
  assert.equal(await stdioInstructions(over), undefined);

  let serverInstructions = below;
  const server = await startHttp((request, res) => {
    const { body } = request;
    if (body.method === "initialize") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          jsonRpcResult(body.id, {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            instructions: serverInstructions,
          }),
        ),
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.statusCode = 202;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const upstream = new HttpUpstream(remoteConfig(server.url));
  try {
    await upstream.initialize();
    assert.equal(upstream.instructions, below);
    upstream.reset();
    serverInstructions = exact;
    await upstream.initialize();
    assert.equal(upstream.instructions, exact);
    upstream.reset();
    serverInstructions = over;
    await upstream.initialize();
    assert.equal(upstream.instructions, undefined);
  } finally {
    await server.close();
  }
});

test("Streamable HTTP rejects unsupported or missing protocol versions", async () => {
  for (const version of ["1999-01-01", undefined]) {
    const server = await startHttp((request, res) => {
      const result = { capabilities: {} };
      if (version !== undefined) result.protocolVersion = version;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(jsonRpcResult(request.body.id, result)));
    });
    const upstream = new HttpUpstream(remoteConfig(server.url));
    try {
      await assert.rejects(
        () => upstream.initialize(),
        (error) => error instanceof ValetError && error.code === "MCP_TRANSPORT",
      );
    } finally {
      await server.close();
    }
  }
});

test("Streamable HTTP 400/404 clears session and requests reinitialize with renegotiation", async () => {
  let initializeCount = 0;
  let expired = false;
  const server = await startHttp((request, res) => {
    const { body } = request;
    if (body.method === "initialize") {
      initializeCount += 1;
      res.setHeader("mcp-session-id", `sess-${initializeCount}`);
      res.setHeader("content-type", "application/json");
      const version = initializeCount === 1 ? "2025-06-18" : "2025-11-25";
      res.end(
        JSON.stringify(jsonRpcResult(body.id, { protocolVersion: version, capabilities: {} })),
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.statusCode = 202;
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      if (!expired) {
        expired = true;
        res.statusCode = 404;
        res.end("session lost");
        return;
      }
      assert.equal(request.headers["mcp-session-id"], "sess-2");
      assert.equal(request.headers["mcp-protocol-version"], "2025-11-25");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(jsonRpcResult(body.id, { tools: [{ name: "after-reset" }] })));
      return;
    }
    res.statusCode = 400;
    res.end();
  });
  const upstream = new HttpUpstream(remoteConfig(server.url));
  try {
    await upstream.initialize();
    await assert.rejects(
      () => upstream.listTools(),
      (error) => error instanceof ValetError && error.code === "MCP_TRANSPORT",
    );
    assert.equal(upstream.consumeInitializationReset(), true);
    await upstream.initialize();
    const tools = await upstream.listTools();
    assert.deepEqual(tools, [{ name: "after-reset" }]);
    assert.equal(initializeCount, 2);
  } finally {
    await server.close();
  }
});

test("Streamable HTTP 400 with existing session resets state", async () => {
  let initializeCount = 0;
  let failOnce = true;
  const server = await startHttp((request, res) => {
    const { body } = request;
    if (body.method === "initialize") {
      initializeCount += 1;
      res.setHeader("mcp-session-id", `s-${initializeCount}`);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(jsonRpcResult(body.id, { protocolVersion: "2025-11-25", capabilities: {} })),
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.statusCode = 202;
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      if (failOnce) {
        failOnce = false;
        res.statusCode = 400;
        res.end("bad session");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(jsonRpcResult(body.id, { tools: [{ name: "ok" }] })));
    }
  });
  const upstream = new HttpUpstream(remoteConfig(server.url));
  try {
    await upstream.initialize();
    await assert.rejects(() => upstream.listTools(), /MCP HTTP 400/);
    assert.equal(upstream.consumeInitializationReset(), true);
    await upstream.initialize();
    const tools = await upstream.listTools();
    assert.deepEqual(tools, [{ name: "ok" }]);
  } finally {
    await server.close();
  }
});

test("Streamable HTTP malformed, oversized, and redirect responses fail MCP_TRANSPORT", async () => {
  const malformed = await startHttp((request, res) => {
    if (request.body.method === "tools/list") {
      res.setHeader("content-type", "application/json");
      res.end("{ broken");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(jsonRpcResult(request.body.id, { protocolVersion: "2025-11-25" })));
  });
  const upstreamMalformed = new HttpUpstream(remoteConfig(malformed.url));
  try {
    await upstreamMalformed.initialize();
    await assert.rejects(
      () => upstreamMalformed.listTools(),
      (error) =>
        error instanceof ValetError &&
        error.code === "MCP_TRANSPORT" &&
        /malformed/i.test(error.message),
    );
  } finally {
    await malformed.close();
  }

  const oversized = await startHttp((request, res) => {
    if (request.body.method === "tools/list") {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(17 * 1024 * 1024),
      });
      res.end("{}");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(jsonRpcResult(request.body.id, { protocolVersion: "2025-11-25" })));
  });
  const upstreamOversized = new HttpUpstream(remoteConfig(oversized.url));
  try {
    await upstreamOversized.initialize();
    await assert.rejects(
      () => upstreamOversized.listTools(),
      (error) =>
        error instanceof ValetError &&
        error.code === "MCP_TRANSPORT" &&
        /16 MiB/.test(error.message),
    );
  } finally {
    await oversized.close();
  }

  const chunked = await startHttp((request, res) => {
    if (request.body.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      const chunk = "x".repeat(64 * 1024);
      let sent = 0;
      const pump = () => {
        while (sent < 17 * 1024 * 1024 && !res.destroyed) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once("drain", pump);
            return;
          }
        }
        if (!res.destroyed) res.end();
      };
      pump();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(jsonRpcResult(request.body.id, { protocolVersion: "2025-11-25" })));
  });
  const upstreamChunked = new HttpUpstream(remoteConfig(chunked.url));
  try {
    await upstreamChunked.initialize();
    await assert.rejects(
      () => upstreamChunked.listTools(),
      (error) =>
        error instanceof ValetError &&
        error.code === "MCP_TRANSPORT" &&
        /16 MiB/.test(error.message),
    );
  } finally {
    await chunked.close();
  }

  const redirecting = await startHttp((_request, res) => {
    res.statusCode = 302;
    res.setHeader("location", "http://127.0.0.1:1/elsewhere");
    res.end();
  });
  const upstreamRedirect = new HttpUpstream(
    remoteConfig(redirecting.url, { Authorization: "Bearer secret" }),
  );
  try {
    await assert.rejects(() => upstreamRedirect.initialize());
  } finally {
    await redirecting.close();
  }
});

test("Streamable HTTP abort does not poison client, and server requests are detected and ignored", async () => {
  const serverRequests = [];
  const server = await startHttp(async (request, res) => {
    const { body } = request;
    if (body.method === "initialize") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(jsonRpcResult(body.id, { protocolVersion: "2025-11-25", capabilities: {} })),
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.statusCode = 202;
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      res.setHeader("content-type", "application/json");
      const messages = [
        { jsonrpc: "2.0", id: 99, method: "sampling/createMessage", params: {} },
        jsonRpcResult(body.id, { tools: [{ name: "after-abort" }] }),
      ];
      res.end(JSON.stringify(messages));
      return;
    }
    if (body.method === "tools/call") {
      if (body.params.name === "slow") {
        await sleep(600);
        if (!res.writableEnded) {
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify(jsonRpcResult(body.id, { content: [{ type: "text", text: "late" }] })),
          );
        }
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(jsonRpcResult(body.id, { content: [{ type: "text", text: "ok" }] })));
    }
  });
  const upstream = new HttpUpstream(remoteConfig(server.url), {
    onServerRequest: (method, id) => serverRequests.push({ method, id }),
  });
  try {
    await upstream.initialize();
    const tools = await upstream.listTools();
    assert.deepEqual(tools, [{ name: "after-abort" }]);
    assert.deepEqual(serverRequests, [{ method: "sampling/createMessage", id: 99 }]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(() => upstream.callTool("slow", {}, { signal: controller.signal }));
    const called = await upstream.callTool("quick", {});
    assert.equal(called.content[0].text, "ok");
  } finally {
    await server.close();
  }
});

test("legacy SSE transport is rejected with MCP_TRANSPORT", () => {
  assert.throws(
    () => createUpstream(remoteConfig("https://example.test/sse", {}, { transport: "sse" })),
    (error) =>
      error instanceof ValetError &&
      error.code === "MCP_TRANSPORT" &&
      /legacy SSE/i.test(error.message),
  );
});

test("official SDK stdio fixture interoperability", async () => {
  const config = {
    ...baseOptions,
    type: "local",
    command: [process.execPath, SDK_STDIO],
    cwd: root,
    env: {},
  };
  const upstream = new StdioUpstream(config, {
    canonicalConfigPath: path.join(root, "config.jsonc"),
  });
  try {
    await upstream.initialize();
    const tools = await upstream.listTools();
    assert.ok(tools.some((tool) => tool.name === "sdk_echo"));
    const echo = await upstream.callTool("sdk_echo", { text: "sdk-hello" });
    assert.equal(echo.content[0].text, "sdk-hello");
    const isError = await upstream.callTool("sdk_isError", {});
    assert.equal(isError.isError, true);
    assert.equal(isError.content[0].text, "sdk tool error result");
    await assert.rejects(
      () => upstream.callTool("sdk_error", {}),
      (error) => error instanceof ValetError && error.code === "MCP_TRANSPORT",
    );
    const requestResult = await upstream.callTool("sdk_server_request", {});
    assert.match(requestResult.content[0].text, /-32601/);
  } finally {
    await upstream.terminate();
  }
});

test("official SDK Streamable HTTP fixture interoperability", async () => {
  const portFile = path.join(root, "sdk-http-port");
  const child = spawn(process.execPath, [SDK_HTTP], {
    env: { ...process.env, MOCK_HTTP_PORT_FILE: portFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    const port = await waitFor(() => {
      if (child.exitCode !== null) throw new Error(`sdk http exited: ${stderr}`);
      if (!fs.existsSync(portFile)) return null;
      return Number(fs.readFileSync(portFile, "utf8"));
    });
    const detected = [];
    const upstream = new HttpUpstream(remoteConfig(`http://127.0.0.1:${port}/mcp`), {
      onServerRequest: (method, id) => detected.push({ method, id }),
    });
    await upstream.initialize();
    const tools = await upstream.listTools();
    assert.ok(tools.some((tool) => tool.name === "sdk_http_echo"));
    const echo = await upstream.callTool("sdk_http_echo", { text: "sdk-http-hello" });
    assert.equal(echo.content[0].text, "sdk-http-hello");
    const isError = await upstream.callTool("sdk_http_isError", {});
    assert.equal(isError.isError, true);
    await assert.rejects(
      () => upstream.callTool("sdk_http_error", {}),
      (error) => error instanceof ValetError && error.code === "MCP_TRANSPORT",
    );
    const requestResult = await upstream.callTool("sdk_http_server_request", {});
    assert.match(requestResult.content[0].text, /request failed code=/);
    // The SDK server delivers unsolicited requests on a standalone SSE stream, which this
    // change intentionally does not open; the ignored request times out and the client stays usable.
    const after = await upstream.callTool("sdk_http_echo", { text: "still working" });
    assert.equal(after.content[0].text, "still working");
  } finally {
    child.kill("SIGTERM");
    await waitFor(() => child.exitCode !== null, { timeout: 3000 }).catch(() =>
      child.kill("SIGKILL"),
    );
  }
});
