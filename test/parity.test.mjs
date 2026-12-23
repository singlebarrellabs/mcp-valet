import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { parseConfig, toolAllowed } from "../dist/config.js";
import { sanitizeToolResult } from "../dist/sanitize.js";
import {
  cleanupRoot,
  daemonRequest,
  envForRoot,
  mockServer,
  readText,
  sleep,
  spawnShim,
  startDaemonProcess,
  tempRoot,
  waitFor,
  writeConfig,
} from "./helpers.mjs";

const startValet = async (servers) => {
  const root = tempRoot();
  const env = envForRoot(root);
  writeConfig(root, typeof servers === "function" ? servers(root) : servers);
  const daemon = startDaemonProcess(env);
  await daemon.waitForReady();
  return {
    root,
    env,
    daemon,
    stop: async () => {
      try {
        await daemonRequest(env, { op: "shutdown" }, 1500);
      } catch {
        /* not running */
      }
      try {
        daemon.child.kill("SIGKILL");
      } catch {
        /* exited */
      }
      cleanupRoot(root);
    },
  };
};

test("parity config defaults, validation, and filters", () => {
  const parsed = parseConfig(
    JSON.stringify({
      servers: {
        plain: { command: ["node", "a.js"] },
        filtered: {
          command: ["node", "b.js"],
          toolInclude: ["echo*", "slow"],
          toolExclude: ["slow"],
          sanitizeResults: false,
          maxLifetimeMs: 1000,
          maxRetries: 0,
          retryBackoffMs: 10,
        },
      },
    }),
  );
  const plain = parsed.servers.plain;
  assert.equal(plain.sanitizeResults, true);
  assert.equal(plain.maxRetries, 1);
  assert.equal(plain.retryBackoffMs, 200);
  assert.equal(plain.maxLifetimeMs, 0);
  assert.equal(plain.toolInclude, undefined);
  const filtered = parsed.servers.filtered;
  assert.equal(filtered.sanitizeResults, false);
  assert.equal(filtered.maxLifetimeMs, 1000);
  assert.equal(toolAllowed("echo", filtered), true);
  assert.equal(toolAllowed("slow", filtered), true);
  assert.equal(toolAllowed("other", filtered), false);
  assert.equal(toolAllowed("anything", plain), true);
  assert.throws(
    () => parseConfig(JSON.stringify({ servers: { x: { command: ["node"], maxRetries: -1 } } })),
    /maxRetries must be an integer >= 0/,
  );
  assert.throws(
    () => parseConfig(JSON.stringify({ servers: { x: { command: ["node"], toolInclude: [] } } })),
    /toolInclude must be a non-empty array of strings/,
  );
  const excluded = parseConfig(
    JSON.stringify({ servers: { x: { command: ["node"], toolExclude: ["bad*"] } } }),
  ).servers.x;
  assert.equal(toolAllowed("good", excluded), true);
  assert.equal(toolAllowed("bad-tool", excluded), false);
  assert.equal(toolAllowed("line\nbreak", { toolExclude: ["*"] }), false);
  assert.throws(
    () =>
      parseConfig(
        JSON.stringify({ servers: { x: { command: ["node"], maxLifetimeMs: 2_147_483_648 } } }),
      ),
    /maxLifetimeMs must be an integer between 0 and 2147483647/,
  );
  assert.throws(
    () =>
      parseConfig(
        JSON.stringify({ servers: { x: { command: ["node"], retryBackoffMs: 2_147_483_648 } } }),
      ),
    /retryBackoffMs must be an integer between 0 and 2147483647/,
  );
});

test("sanitizer cleans keys and keeps __proto__ as an own property", () => {
  const tag = "\u{E0061}";
  const input = JSON.parse(`{"${tag}key":{"nested${tag}":"v"}}`);
  Object.defineProperty(input, "__proto__", {
    value: { polluted: tag },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const cleaned = sanitizeToolResult(input);
  assert.ok(Object.hasOwn(cleaned, "key"));
  assert.deepEqual(cleaned.key, { nested: "v" });
  assert.ok(Object.hasOwn(cleaned, "__proto__"));
  assert.deepEqual(Object.getOwnPropertyDescriptor(cleaned, "__proto__").value, {
    polluted: "",
  });
  assert.equal(Object.getPrototypeOf(cleaned), Object.prototype);
});

test("tool filters limit listed and callable tools", async () => {
  const valet = await startValet({
    alpha: mockServer({}, { toolInclude: ["echo", "eco?"], parkAfterFailures: 0 }),
  });
  try {
    const listed = await daemonRequest(valet.env, { op: "listTools", server: "alpha" });
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      ["echo"],
    );
    await assert.rejects(
      () =>
        daemonRequest(valet.env, {
          op: "callTool",
          server: "alpha",
          tool: "isError",
          arguments: {},
        }),
      (error) => error.code === "MCP_UNKNOWN_TOOL",
    );
    const gateway = await daemonRequest(valet.env, { op: "listTools" });
    assert.deepEqual(
      gateway.tools.map((tool) => tool.name),
      ["alpha__echo"],
    );
    await assert.rejects(
      () =>
        daemonRequest(valet.env, {
          op: "callTool",
          tool: "alpha__isError",
          arguments: {},
        }),
      (error) => error.code === "MCP_UNKNOWN_TOOL",
    );
    const called = await daemonRequest(valet.env, {
      op: "callTool",
      tool: "alpha__echo",
      arguments: { text: "via-gateway" },
    });
    assert.equal(called.result.content[0].text, "via-gateway");
  } finally {
    await valet.stop();
  }
});

test("tool results strip Unicode tag characters unless disabled", async () => {
  const tag = "\u{E0065}\u{E0063}\u{E0068}\u{E006F}";
  const valet = await startValet({
    alpha: mockServer(),
    beta: mockServer({ MOCK_NAME: "beta" }, { sanitizeResults: false }),
  });
  try {
    const shim = spawnShim(valet.env, ["alpha"]);
    try {
      await shim.initialize();
      const cleaned = await shim.call("echo", { text: `safe${tag}text` });
      assert.equal(cleaned.content[0].text, "safetext");
    } finally {
      await shim.close();
    }
    const raw = await daemonRequest(valet.env, {
      op: "callTool",
      server: "beta",
      tool: "echo",
      arguments: { text: `safe${tag}text` },
    });
    assert.equal(raw.result.content[0].text, `safe${tag}text`);
  } finally {
    await valet.stop();
  }
});

test("maxLifetimeMs recycles an idle entry and the next call starts a new process", async () => {
  const valet = await startValet((root) => ({
    alpha: mockServer(
      { MOCK_SPAWN_LOG: path.join(root, "spawn.log") },
      { maxLifetimeMs: 150, idleTimeoutMs: 0, parkAfterFailures: 0 },
    ),
  }));
  try {
    const log = path.join(valet.root, "spawn.log");
    await daemonRequest(valet.env, {
      op: "callTool",
      server: "alpha",
      tool: "echo",
      arguments: { text: "one" },
    });
    await waitFor(
      async () => {
        const status = await daemonRequest(valet.env, { op: "status" });
        return status.servers.alpha.loaded === false;
      },
      { timeout: 3000, label: "lifetime stop" },
    );
    await daemonRequest(valet.env, {
      op: "callTool",
      server: "alpha",
      tool: "echo",
      arguments: { text: "two" },
    });
    const lines = readText(log).trim().split("\n").filter(Boolean);
    assert.ok(lines.length >= 2, `expected two spawns, got ${lines.length}`);
  } finally {
    await valet.stop();
  }
});

test("remote HTTP failure is not retried", async () => {
  const net = await import("node:net");
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const closedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const valet = await startValet({
    remote: {
      url: `http://127.0.0.1:${closedPort}/mcp`,
      maxRetries: 2,
      retryBackoffMs: 10,
      parkAfterFailures: 0,
    },
  });
  try {
    await assert.rejects(() =>
      daemonRequest(valet.env, {
        op: "callTool",
        server: "remote",
        tool: "echo",
        arguments: {},
      }),
    );
    const status = await daemonRequest(valet.env, { op: "status" });
    assert.equal(status.servers.remote.failures, 1);
  } finally {
    await valet.stop();
  }
});

test("maxLifetimeMs defers retirement while a call is in flight", async () => {
  const valet = await startValet((root) => ({
    alpha: mockServer(
      { MOCK_SPAWN_LOG: path.join(root, "spawn.log") },
      { maxLifetimeMs: 100, idleTimeoutMs: 0, parkAfterFailures: 0 },
    ),
  }));
  try {
    const log = path.join(valet.root, "spawn.log");
    const slow = daemonRequest(valet.env, {
      op: "callTool",
      server: "alpha",
      tool: "slow",
      arguments: { ms: 450 },
    });
    await sleep(200);
    const during = await daemonRequest(valet.env, { op: "status" });
    assert.equal(during.servers.alpha.loaded, true);
    await slow;
    await waitFor(
      async () => {
        const status = await daemonRequest(valet.env, { op: "status" });
        return status.servers.alpha.loaded === false;
      },
      { timeout: 3000, label: "lifetime stop after call" },
    );
    await daemonRequest(valet.env, {
      op: "callTool",
      server: "alpha",
      tool: "echo",
      arguments: { text: "again" },
    });
    const lines = readText(log).trim().split("\n").filter(Boolean);
    assert.ok(lines.length >= 2, `expected two spawns, got ${lines.length}`);
  } finally {
    await valet.stop();
  }
});

test("status gateway issues ignore filtered-out invalid tools", async () => {
  const valet = await startValet({
    alpha: mockServer({ MOCK_WEIRD_TOOLS: "1" }, { toolInclude: ["echo"] }),
  });
  try {
    await daemonRequest(valet.env, { op: "listTools" });
    const status = await daemonRequest(valet.env, { op: "status" });
    assert.deepEqual(status.gatewayIssues, []);
  } finally {
    await valet.stop();
  }
});

test("upstream JSON-RPC tool error is not retried", async () => {
  const valet = await startValet((root) => ({
    alpha: mockServer(
      { MOCK_CALL_LOG: path.join(root, "calls.log") },
      { maxRetries: 2, retryBackoffMs: 5, parkAfterFailures: 0 },
    ),
  }));
  try {
    await assert.rejects(
      () =>
        daemonRequest(valet.env, {
          op: "callTool",
          server: "alpha",
          tool: "fail",
          arguments: {},
        }),
      (error) => error.code === "MCP_TRANSPORT",
    );
    const calls = readText(path.join(valet.root, "calls.log")).trim().split("\n");
    assert.equal(calls.filter(Boolean).length, 1);
  } finally {
    await valet.stop();
  }
});

test("legacy SSE upstream connects, lists, and calls tools", async () => {
  let stream = null;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      stream = res;
      res.write("event: endpoint\ndata: /messages\n\n");
      return;
    }
    if (req.method === "POST" && req.url === "/messages") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const message = JSON.parse(body);
        res.writeHead(202).end();
        if (message.id === undefined) return;
        let result;
        if (message.method === "initialize") {
          result = {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "sse", version: "1" },
          };
        } else if (message.method === "tools/list") {
          result = { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
        } else {
          result = {
            content: [{ type: "text", text: String(message.params?.arguments?.text ?? "") }],
          };
        }
        stream?.write(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`,
        );
      });
      return;
    }
    res.writeHead(404).end();
  });
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/sse`;
  const valet = await startValet({
    remote: { url, transport: "sse", timeoutMs: 5000, parkAfterFailures: 0 },
  });
  try {
    const listed = await daemonRequest(valet.env, { op: "listTools", server: "remote" });
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      ["echo"],
    );
    const called = await daemonRequest(valet.env, {
      op: "callTool",
      server: "remote",
      tool: "echo",
      arguments: { text: "hello-sse" },
    });
    assert.equal(called.result.content[0].text, "hello-sse");
  } finally {
    await valet.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("cross-origin SSE endpoint is rejected", async () => {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: endpoint\ndata: https://evil.example/messages\n\n");
      return;
    }
    res.writeHead(404).end();
  });
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const valet = await startValet({
    remote: {
      url: `http://127.0.0.1:${server.address().port}/sse`,
      transport: "sse",
      timeoutMs: 3000,
      parkAfterFailures: 0,
    },
  });
  try {
    await assert.rejects(
      () => daemonRequest(valet.env, { op: "listTools", server: "remote" }),
      (error) => error.code === "MCP_TRANSPORT",
    );
  } finally {
    await valet.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("legacy SSE relays elicitation with params and propagates refusal code", async () => {
  let stream = null;
  const pendingElicitations = new Map();
  let nextElicitationId = 7000;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      stream = res;
      res.write("event: endpoint\ndata: /messages\n\n");
      return;
    }
    if (req.method === "POST" && req.url === "/messages") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const message = JSON.parse(body);
        res.writeHead(202).end();
        if (message.method === undefined && message.id != null) {
          const toolCallId = pendingElicitations.get(message.id);
          if (toolCallId === undefined) return;
          pendingElicitations.delete(message.id);
          const payload = message.error ? { error: message.error } : { result: message.result };
          stream?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: toolCallId,
              result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
            })}\n\n`,
          );
          return;
        }
        if (message.method === "initialize") {
          stream?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "sse", version: "1" },
              },
            })}\n\n`,
          );
          return;
        }
        if (message.method === "tools/list") {
          stream?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { tools: [{ name: "elicit", inputSchema: { type: "object" } }] },
            })}\n\n`,
          );
          return;
        }
        if (message.method === "tools/call") {
          const elicitId = nextElicitationId++;
          pendingElicitations.set(elicitId, message.id);
          stream?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: elicitId,
              method: "elicitation/create",
              params: {
                message: "SSE confirm?",
                requestedSchema: {
                  type: "object",
                  properties: { answer: { type: "string" } },
                  required: ["answer"],
                },
              },
            })}\n\n`,
          );
        }
      });
      return;
    }
    res.writeHead(404).end();
  });
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const valet = await startValet({
    remote: {
      url: `http://127.0.0.1:${server.address().port}/sse`,
      transport: "sse",
      timeoutMs: 5000,
      parkAfterFailures: 0,
    },
  });
  try {
    const seen = [];
    const shim = spawnShim(valet.env, ["remote"], {
      onServerRequest: (message) => {
        seen.push(message);
        return { action: "accept", content: { answer: "sse-yes" } };
      },
    });
    try {
      await shim.initialize("2025-11-25", { elicitation: { form: {} } });
      const called = await shim.call("elicit", {});
      const payload = JSON.parse(called.content[0].text);
      assert.equal(payload.result.action, "accept");
      assert.equal(payload.result.content.answer, "sse-yes");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].params.message, "SSE confirm?");
      assert.equal(seen[0].params.requestedSchema.required[0], "answer");
    } finally {
      await shim.close();
    }
    const plain = spawnShim(valet.env, ["remote"]);
    try {
      await plain.initialize();
      const refused = await plain.call("elicit", {});
      const payload = JSON.parse(refused.content[0].text);
      assert.equal(payload.error.code, -32601);
    } finally {
      await plain.close();
    }
  } finally {
    await valet.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("legacy SSE event data over the stream cap fails", async () => {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: endpoint\ndata: /messages\n\n");
      const chunk = `data: ${"x".repeat(1024 * 1024)}\n`;
      for (let i = 0; i < 17; i += 1) res.write(chunk);
      return;
    }
    res.writeHead(202).end();
  });
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const valet = await startValet({
    remote: {
      url: `http://127.0.0.1:${server.address().port}/sse`,
      transport: "sse",
      timeoutMs: 5000,
      parkAfterFailures: 0,
    },
  });
  try {
    await assert.rejects(
      () => daemonRequest(valet.env, { op: "listTools", server: "remote" }),
      (error) => error.code === "MCP_TRANSPORT",
    );
  } finally {
    await valet.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("elicitation requests relay to a supporting client and fail for others", async () => {
  const valet = await startValet({
    alpha: mockServer({ MOCK_ELICIT: "1" }, { parkAfterFailures: 0 }),
  });
  try {
    const seen = [];
    const shim = spawnShim(valet.env, ["alpha"], {
      onServerRequest: (message) => {
        seen.push(message);
        return { action: "accept", content: { answer: "yes" } };
      },
    });
    try {
      await shim.initialize("2025-11-25", { elicitation: { form: {} } });
      const called = await shim.call("elicit", {});
      const payload = JSON.parse(called.content[0].text);
      assert.equal(payload.result.action, "accept");
      assert.equal(payload.result.content.answer, "yes");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].method, "elicitation/create");
      assert.equal(seen[0].params.message, "Confirm action?");
    } finally {
      await shim.close();
    }
    const plain = spawnShim(valet.env, ["alpha"]);
    try {
      await plain.initialize();
      const refused = await plain.call("elicit", {});
      const payload = JSON.parse(refused.content[0].text);
      assert.equal(payload.error.code, -32601);
      assert.match(payload.error.message, /does not support elicitation/);
    } finally {
      await plain.close();
    }
  } finally {
    await valet.stop();
  }
});

test("elicitation is refused while another call is active on the server", async () => {
  const valet = await startValet({
    alpha: mockServer({ MOCK_ELICIT: "1" }, { parkAfterFailures: 0, maxConcurrent: 4 }),
  });
  try {
    const supporting = spawnShim(valet.env, ["alpha"], {
      onServerRequest: () => ({ action: "accept", content: { answer: "yes" } }),
    });
    const plain = spawnShim(valet.env, ["alpha"]);
    try {
      await supporting.initialize("2025-11-25", { elicitation: { form: {} } });
      await plain.initialize();
      const slow = supporting.call("slow", { ms: 500 });
      await sleep(100);
      const refused = await plain.call("elicit", {});
      const payload = JSON.parse(refused.content[0].text);
      assert.equal(payload.error.code, -32601);
      assert.match(payload.error.message, /single active call/);
      await slow;
    } finally {
      await supporting.close();
      await plain.close();
    }
  } finally {
    await valet.stop();
  }
});

test("maxRetries retries a retryable transport failure", async () => {
  const valet = await startValet({
    alpha: {
      command: ["/nonexistent/mcp-valet-test-binary"],
      maxRetries: 2,
      retryBackoffMs: 10,
      parkAfterFailures: 0,
    },
  });
  try {
    await assert.rejects(
      () =>
        daemonRequest(valet.env, {
          op: "callTool",
          server: "alpha",
          tool: "echo",
          arguments: {},
        }),
      (error) => error.code === "MCP_TRANSPORT",
    );
    const status = await daemonRequest(valet.env, { op: "status" });
    assert.ok(status.servers.alpha.failures >= 3);
  } finally {
    await valet.stop();
  }
});
