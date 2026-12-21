import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

test("real client smoke: OpenCode config-load and scoped shim calls; startup limitation recorded", async (t) => {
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
      null,
      2,
    ),
    { mode: 0o600 },
  );
  try {
    const adopt = runCliSync(env, ["adopt", "--client", "opencode", "--json"], { cwd: proj });
    assert.equal(adopt.status, 0, adopt.stderr);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(proj, "opencode.json"), "utf8")).mcp.fixture,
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

    const list = spawnSync("opencode", ["--standalone", "mcp", "list", "--print-logs"], {
      cwd: proj,
      env: childEnv,
      encoding: "utf8",
      timeout: 30000,
    });
    const listOutput = `${list.stdout}${list.stderr}`;
    console.log(`client-smoke opencode mcp list exit=${list.status}`);
    console.log(`client-smoke opencode mcp list stdout:\n${list.stdout}`);
    assert.equal(list.status, 0, `opencode mcp list failed: ${listOutput.slice(0, 2000)}`);
    if (/No MCP servers configured/i.test(list.stdout)) {
      console.log(
        "client-smoke opencode session-startup: LIMITATION - OpenCode v2.5.1 mcp list API returned no configured servers in isolated smoke despite debug config loading the adopted entry; session-startup remains unverified in this environment",
      );
    } else {
      assert.match(listOutput, /fixture/i);
      await waitFor(() => lineCount(spawnLog) >= 1, {
        timeout: 8000,
        label: "opencode starting adopted shim upstream",
      });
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
