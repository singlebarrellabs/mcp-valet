import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  CLI,
  cleanupRoot,
  daemonRequest,
  envForRoot,
  lineCount,
  MOCK,
  readJson,
  runCliSync,
  spawnShim,
  tempRoot,
  waitFor,
} from "./helpers.mjs";

const commandVersion = (command) => {
  const result = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 15000 });
  if (result.error) return null;
  return `${result.stdout}${result.stderr}`.trim().split("\n")[0];
};

const writeShimBin = (root) => {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  const script = path.join(bin, "mcp-valet");
  fs.writeFileSync(
    script,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(script, 0o755);
  return bin;
};

const waitForServeReady = (child, timeoutMs) =>
  new Promise((resolve, reject) => {
    let output = "";
    const finish = (error, value) => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.stderr.off("data", onData);
      child.off("exit", onExit);
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      output += chunk;
      const url = output.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/);
      const password = output.match(/server password (\S+)/);
      if (url && password) finish(null, { url: url[1], password: password[1] });
    };
    const onExit = (code) => {
      finish(new Error(`opencode serve exited ${code}: ${output.slice(0, 2000)}`));
    };
    const timer = setTimeout(() => {
      finish(new Error(`opencode serve did not report address: ${output.slice(0, 2000)}`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", onExit);
  });

test("real client smoke: OpenCode config-load, session MCP registration, and scoped shim calls", async (t) => {
  const opencodeVersion = commandVersion("opencode");
  console.log(`client-smoke opencode version: ${opencodeVersion ?? "not installed"}`);
  const claudeVersion = commandVersion("claude");
  console.log(
    `client-smoke claude-code version: ${claudeVersion ?? "not installed (limitation: adapter path/key fixture only; session startup unverified)"}`,
  );
  const cursorVersion = commandVersion("cursor");
  console.log(
    `client-smoke cursor version: ${cursorVersion ?? "not installed (limitation: adapter path/key fixture only; session startup unverified)"}`,
  );
  const codeResult = spawnSync("code", ["--version"], { encoding: "utf8", timeout: 15000 });
  const codeVersion = codeResult.error ? null : `${codeResult.stdout}`.trim().split("\n")[0];
  console.log(
    `client-smoke vscode/code version: ${codeVersion ?? "not installed"} (adapter path/key fixture only; session startup remains an assumption unless smoke-tested)`,
  );
  t.diagnostic(`opencode=${opencodeVersion ?? "unavailable"}`);

  if (!opencodeVersion) {
    t.skip("opencode is not installed; real-client smoke recorded as unavailable limitation");
    return;
  }

  const root = tempRoot();
  const env = envForRoot(root);
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj, { recursive: true, mode: 0o700 });
  const bin = writeShimBin(root);
  const spawnLog = path.join(root, "spawn.log");
  const callLog = path.join(root, "calls.log");
  const pidFile = path.join(root, "mock.pid");

  // Canonical config will be produced by adopt; create the client entry with the fixture command.
  fs.writeFileSync(
    path.join(proj, "opencode.json"),
    JSON.stringify(
      {
        mcp: {
          servers: {
            fixture: {
              type: "local",
              command: [process.execPath, MOCK],
              environment: {
                MOCK_NAME: "fixture",
                MOCK_SPAWN_LOG: spawnLog,
                MOCK_CALL_LOG: callLog,
                MOCK_PID_FILE: pidFile,
              },
              idleTimeoutMs: 60000,
            },
          },
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  try {
    const adopt = runCliSync(env, ["adopt", "--client", "opencode", "--json"], { cwd: proj });
    assert.equal(adopt.status, 0, adopt.stderr);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(proj, "opencode.json"), "utf8")).mcp.servers.fixture,
      {
        type: "local",
        command: ["mcp-valet", "shim", "fixture"],
      },
    );

    const childEnv = {
      ...env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      XDG_CONFIG_HOME: path.join(root, "home", ".config"),
      XDG_DATA_HOME: path.join(root, "home", ".local", "share"),
      XDG_STATE_HOME: path.join(root, "home", ".local", "state"),
      XDG_CACHE_HOME: path.join(root, "home", ".cache"),
    };
    for (const key of [
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE",
      "OPENCODE_SESSION_ID",
      "OPENCODE_TERMINAL",
      "AI_AGENT",
    ]) {
      delete childEnv[key];
    }
    const debugConfig = spawnSync("opencode", ["--standalone", "debug", "config"], {
      cwd: proj,
      env: childEnv,
      encoding: "utf8",
      timeout: 30000,
    });
    const debugOutput = `${debugConfig.stdout}${debugConfig.stderr}`;
    assert.equal(debugConfig.status, 0, debugOutput.slice(0, 2000));
    assert.match(debugOutput, /fixture/);
    assert.match(debugOutput, /mcp-valet/);
    assert.match(debugOutput, /shim/);
    console.log(
      "client-smoke opencode config-load: adopted scoped shim entry is loaded by debug config",
    );

    const realProj = fs.realpathSync(proj);
    const serve = spawn(
      "opencode",
      ["serve", "--port", "0", "--hostname", "127.0.0.1", "--print-logs"],
      { cwd: proj, env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      const ready = await waitForServeReady(serve, 20000);
      console.log(`client-smoke opencode serve: listening at ${ready.url}`);
      const mcpForProject = () => {
        const result = spawnSync(
          "opencode",
          [
            "api",
            "--server",
            ready.url,
            "GET",
            `/api/mcp?location[directory]=${encodeURIComponent(realProj)}`,
          ],
          {
            cwd: proj,
            env: { ...childEnv, OPENCODE_PASSWORD: ready.password },
            encoding: "utf8",
            timeout: 15000,
          },
        );
        if (result.status !== 0) {
          throw new Error(`opencode api failed: ${result.stdout}${result.stderr}`.slice(0, 2000));
        }
        const parsed = JSON.parse(result.stdout.trim());
        return Array.isArray(parsed.data) ? parsed.data : [];
      };
      const registered = await waitFor(
        () => {
          const data = mcpForProject();
          return data.find((item) => item.name === "fixture") ?? null;
        },
        { timeout: 20000, interval: 250, label: "opencode registering adopted MCP server" },
      );
      console.log(
        `client-smoke opencode session-startup: adopted scoped shim registered (${JSON.stringify(registered)})`,
      );
      await waitFor(() => lineCount(spawnLog) >= 1, {
        timeout: 15000,
        label: "opencode starting adopted shim upstream",
      });
      console.log(
        "client-smoke opencode session-startup: adopted shim started the fixture upstream",
      );
    } finally {
      serve.kill("SIGTERM");
      await waitFor(() => serve.exitCode !== null || serve.signalCode !== null, {
        timeout: 5000,
        label: "opencode serve exit",
      }).catch(() => serve.kill("SIGKILL"));
    }

    // Verify initialize/tools/list/tools/call through the scoped shim directly as well.
    const shim = spawnShim(env, ["fixture"]);
    try {
      const init = await shim.initialize("2025-11-25");
      assert.equal(init.serverInfo.name, "mcp-valet:fixture");
      const tools = await shim.list();
      assert.ok(tools.tools.some((tool) => tool.name === "echo"));
      const called = await shim.call("echo", { text: "opencode-smoke" });
      assert.equal(called.content[0].text, "opencode-smoke");
    } finally {
      await shim.close();
    }
    const shutdown = runCliSync(env, ["shutdown"]);
    assert.equal(shutdown.status, 0, shutdown.stderr);
  } finally {
    try {
      await daemonRequest(env, { op: "shutdown" }, 1000);
    } catch {
      /* not running */
    }
    try {
      const metadata = readJson(path.join(root, "state", "daemon.json"));
      if (metadata?.pid) process.kill(metadata.pid, "SIGKILL");
    } catch {
      /* ignore */
    }
    cleanupRoot(root);
  }
});
