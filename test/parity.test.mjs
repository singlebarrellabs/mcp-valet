import assert from "node:assert/strict";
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
