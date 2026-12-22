import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { DaemonClient } from "../dist/daemon-ipc.js";
import {
  cleanupRoot,
  daemonRequest,
  envForRoot,
  isAlive,
  lineCount,
  mockServer,
  PACKAGE_VERSION,
  pingRaw,
  spawnShim,
  tempRoot,
  waitFor,
  writeConfig,
} from "./helpers.mjs";

const withRoot = async (servers, fn, extraEnv = {}) => {
  const root = tempRoot();
  const env = envForRoot(root, extraEnv);
  writeConfig(root, typeof servers === "function" ? servers({ root, env }) : servers);
  try {
    await fn({ root, env });
  } finally {
    try {
      await daemonRequest(env, { op: "shutdown" }, 1000);
    } catch {
      /* daemon not running */
    }
    try {
      const metadata = JSON.parse(fs.readFileSync(path.join(root, "state", "daemon.json"), "utf8"));
      if (metadata?.pid && isAlive(metadata.pid)) process.kill(metadata.pid, "SIGKILL");
    } catch {
      /* ignore */
    }
    cleanupRoot(root);
  }
};

const waitForLine = (shim, predicate, timeout = 3000) => {
  const before = shim.lines().length;
  return waitFor(
    () => {
      const lines = shim
        .lines()
        .slice(before)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      return lines.find(predicate) ?? null;
    },
    { timeout, label: "shim response line" },
  );
};

test("shim local protocol matrix works without starting daemon or upstream", async () => {
  await withRoot(
    ({ root }) => ({
      alpha: mockServer({ MOCK_SPAWN_LOG: path.join(root, "spawn.log") }),
    }),
    async ({ root, env }) => {
      const shim = spawnShim(env);
      try {
        const init = await shim.initialize("2025-11-25");
        assert.equal(init.protocolVersion, "2025-11-25");
        assert.deepEqual(init.capabilities, { tools: { listChanged: true } });
        assert.deepEqual(init.serverInfo, { name: "mcp-valet", version: PACKAGE_VERSION });
        const ping = await shim.request("ping");
        assert.deepEqual(ping, {});
        // Unsupported requested version falls back to 2025-11-25.
        const second = spawnShim(env);
        try {
          const old = await second.initialize("1999-01-01");
          assert.equal(old.protocolVersion, "2025-11-25");
          const supported = spawnShim(env);
          try {
            const older = await supported.initialize("2025-06-18");
            assert.equal(older.protocolVersion, "2025-06-18");
          } finally {
            await supported.close();
          }
        } finally {
          await second.close();
        }

        const beforeNotifications = shim.lines().length;
        shim.notify("notifications/initialized");
        shim.notify("notifications/cancelled", { requestId: 42 });
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(shim.lines().length, beforeNotifications);

        for (const method of ["resources/list", "prompts/list", "unknown/method"]) {
          const error = await shim.request(method).then(
            () => assert.fail("expected method not found"),
            (err) => err,
          );
          assert.equal(error.code, -32601);
          assert.match(error.message, new RegExp(method));
        }

        // Malformed JSON -> -32700.
        let pending = waitForLine(shim, (line) => line.error?.code === -32700);
        shim.rawWrite("{not json\n");
        const parseError = await pending;
        assert.equal(parseError.id, null);

        // Invalid request objects -> -32600.
        pending = waitForLine(shim, (line) => line.error?.code === -32600);
        shim.rawWrite("[]\n");
        assert.equal((await pending).id, null);
        pending = waitForLine(shim, (line) => line.error?.code === -32600);
        shim.rawWrite(JSON.stringify({ jsonrpc: "2.0", id: 7 }) + "\n");
        assert.equal((await pending).id, 7);
        pending = waitForLine(shim, (line) => line.error?.code === -32600);
        shim.rawWrite(JSON.stringify({ jsonrpc: "2.0", id: 8, method: 123 }) + "\n");
        assert.equal((await pending).id, 8);
        // Wrong or missing jsonrpc version and invalid request ids -> -32600.
        pending = waitForLine(shim, (line) => line.error?.code === -32600 && line.id === 10);
        shim.rawWrite(JSON.stringify({ jsonrpc: "1.0", id: 10, method: "ping" }) + "\n");
        await pending;
        pending = waitForLine(shim, (line) => line.error?.code === -32600);
        shim.rawWrite(JSON.stringify({ id: 11, method: "ping" }) + "\n");
        await pending;
        pending = waitForLine(shim, (line) => line.error?.code === -32600 && line.id === null);
        shim.rawWrite(JSON.stringify({ jsonrpc: "2.0", id: { bad: true }, method: "ping" }) + "\n");
        await pending;

        // tools/call without name -> -32602.
        pending = waitForLine(shim, (line) => line.error?.code === -32602);
        shim.rawWrite(
          JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: {} }) + "\n",
        );
        assert.equal((await pending).error.code, -32602);

        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(fs.existsSync(env.MCP_VALET_SOCKET), false);
        assert.equal(lineCount(path.join(root, "spawn.log")), 0);
      } finally {
        await shim.close();
      }

      const scoped = spawnShim(env, ["alpha"]);
      try {
        const init = await scoped.initialize();
        assert.deepEqual(init.serverInfo, {
          name: "mcp-valet:alpha",
          version: PACKAGE_VERSION,
        });
      } finally {
        await scoped.close();
      }
    },
  );
});

test("daemon IPC disconnect errors carry MCP_DAEMON_UNAVAILABLE code", async () => {
  const root = tempRoot();
  const socketPath = path.join(root, "fake.sock");
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.once("data", () => {
      socket.destroy();
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const client = new DaemonClient(socketPath);
    try {
      const error = await client.request("status").then(
        () => assert.fail("expected disconnect"),
        (err) => err,
      );
      assert.equal(error.code, "MCP_DAEMON_UNAVAILABLE");
    } finally {
      client.close();
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    cleanupRoot(root);
  }
});

test("shim handles concurrent requests over one persistent daemon connection and reconnects after restart", async () => {
  await withRoot(
    ({ root }) => ({
      alpha: mockServer(
        { MOCK_SPAWN_LOG: path.join(root, "spawn.log"), MOCK_NAME: "alpha" },
        { maxConcurrent: 2, timeoutMs: 5000 },
      ),
    }),
    async ({ root, env }) => {
      const shim = spawnShim(env);
      try {
        await shim.initialize();
        const list = await shim.list();
        assert.ok(list.tools.some((tool) => tool.name === "alpha__echo"));
        const [e1, e2, slow, e3] = await Promise.all([
          shim.call("alpha__echo", { text: "one" }),
          shim.call("alpha__echo", { text: "two" }),
          shim.call("alpha__slow", { ms: 150 }),
          shim.call("alpha__echo", { text: "three" }),
        ]);
        assert.equal(e1.content[0].text, "one");
        assert.equal(e2.content[0].text, "two");
        assert.equal(slow.content[0].text, "slept");
        assert.equal(e3.content[0].text, "three");
        assert.equal(lineCount(path.join(root, "spawn.log")), 1);

        const status = await daemonRequest(env, { op: "status" });
        const oldPid = status.daemon.pid;
        await daemonRequest(env, { op: "shutdown" });
        await waitFor(() => !isAlive(oldPid), { timeout: 4000, label: "daemon exit" });
        await waitFor(() => !fs.existsSync(env.MCP_VALET_SOCKET), { timeout: 2000 });

        const afterRestart = await shim.call("alpha__echo", { text: "reconnected" });
        assert.equal(afterRestart.content[0].text, "reconnected");
        const ping = await waitFor(() => pingRaw(env.MCP_VALET_SOCKET, 300), {
          timeout: 4000,
          label: "new daemon",
        });
        assert.notEqual(ping.pid, oldPid);
        assert.equal(lineCount(path.join(root, "spawn.log")), 2);
      } finally {
        await shim.close();
      }
    },
  );
});
