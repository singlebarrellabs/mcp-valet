import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  ensureDaemon,
  readMetadata,
  readRuntime,
  shutdownOldDaemon,
} from "../dist/daemon-control.js";
import { getProcessInfo, isPidAlive } from "../dist/process-info.js";
import {
  cleanupRoot,
  daemonRequest,
  envForRoot,
  lineCount,
  MOCK,
  mockServer,
  PACKAGE_VERSION,
  pingRaw,
  readJson,
  runCliSync,
  sleep,
  spawnShim,
  startDaemonProcess,
  tempRoot,
  waitFor,
  writeConfig,
  writeFilePrivate,
} from "./helpers.mjs";

const fixtureDir = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
const OLD_DAEMON = path.join(fixtureDir, "old-daemon.mjs");
const LOCK_CONTENDER = path.join(fixtureDir, "lock-contender.mjs");

const ENV_KEYS = [
  "MCP_VALET_CONFIG",
  "MCP_VALET_STATE_DIR",
  "MCP_VALET_SOCKET",
  "HOME",
  "OPENCODE_CONFIG",
  "MCP_VALET_DAEMON_IDLE_MS",
];

const withControlRoot = async (fn) => {
  const root = tempRoot();
  const env = envForRoot(root);
  for (const key of ENV_KEYS) process.env[key] = env[key];
  try {
    await fn({ root, env });
  } finally {
    try {
      await daemonRequest(env, { op: "shutdown" }, 1000);
    } catch {
      /* not running */
    }
    try {
      const state = path.join(root, "state");
      const metadata = path.join(state, "daemon.json");
      if (fs.existsSync(metadata)) {
        const meta = readJson(metadata);
        if (meta?.pid && isPidAlive(meta.pid)) process.kill(meta.pid, "SIGKILL");
      }
    } catch {
      /* ignore */
    }
    cleanupRoot(root);
  }
};

const startOldDaemon = async (_env, socket, extraEnv = {}) => {
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(socket), 0o700);
  const child = spawn(process.execPath, [OLD_DAEMON], {
    env: { ...process.env, ...extraEnv, OLD_SOCKET: socket },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  await waitFor(
    async () => {
      if (child.exitCode !== null) throw new Error(`old daemon exited ${stderr}`);
      if (!stdout.includes("READY")) return null;
      const ping = await pingRaw(socket, 300);
      return ping ? ping : null;
    },
    { timeout: 5000, label: "old daemon ready" },
  );
  return { child, output: () => ({ stdout, stderr }) };
};

const writeOldMetadata = (env, child, extra = {}) => {
  const state = path.join(env.MCP_VALET_STATE_DIR);
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  fs.chmodSync(state, 0o700);
  const info = getProcessInfo(child.pid);
  assert.ok(info);
  const metadata = {
    pid: child.pid,
    pgid: info.pgid,
    command: info.command,
    version: "0.0.9",
    protocol: 0,
    socket: env.MCP_VALET_SOCKET,
    startedAt: info.startTime,
    ...extra,
  };
  writeFilePrivate(path.join(state, "daemon.json"), JSON.stringify(metadata, null, 2));
  writeFilePrivate(
    path.join(state, "daemon.lock"),
    JSON.stringify({ pid: child.pid, startedAt: info.startTime }),
  );
  return { info, metadata };
};

const killChild = async (child, signal = "SIGKILL") => {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill(signal);
  } catch {
    /* ignore */
  }
  await waitFor(() => child.exitCode !== null, { timeout: 3000 }).catch(() => {});
};

test("daemon creates private runtime files, binds only a Unix socket, and removes them on shutdown", async () => {
  await withControlRoot(async ({ root, env }) => {
    const daemon = startDaemonProcess(env);
    try {
      const ping = await daemon.waitForReady();
      assert.equal(ping.protocol, 1);
      assert.equal(ping.version, PACKAGE_VERSION);
      assert.equal(ping.pid, daemon.child.pid);
      const state = path.join(root, "state");
      assert.equal(fs.statSync(state).mode & 0o777, 0o700);
      const sock = fs.statSync(env.MCP_VALET_SOCKET);
      assert.equal(sock.isSocket(), true);
      assert.equal(sock.mode & 0o777, 0o600);
      for (const name of ["daemon.lock", "daemon.pid", "daemon.json", "daemon.log"]) {
        const file = path.join(state, name);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600, name);
      }
      assert.equal(readJson(path.join(state, "daemon.json")).pid, daemon.child.pid);
      assert.equal(readJson(path.join(state, "daemon.json")).protocol, 1);
      // Verify no TCP listener is owned by the daemon when lsof is available.
      const lsof = spawnSync(
        "lsof",
        ["-a", "-p", String(daemon.child.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"],
        {
          encoding: "utf8",
        },
      );
      if (!lsof.error) {
        assert.equal(lsof.stdout.trim(), "");
      }
      const shutdown = await daemonRequest(env, { op: "shutdown" });
      assert.equal(shutdown.ok, true);
      await waitFor(() => !isPidAlive(daemon.child.pid), {
        timeout: 4000,
        label: "daemon shutdown",
      });
      for (const name of ["valet-v1.sock", "daemon.lock", "daemon.pid", "daemon.json"]) {
        assert.equal(fs.existsSync(path.join(state, name)), false, name);
      }
    } finally {
      if (daemon.child.exitCode === null) daemon.child.kill("SIGKILL");
    }
  });
});

test("daemon refuses to start when private directories cannot be established", async () => {
  await withControlRoot(async ({ root, env }) => {
    const blocked = path.join(root, "state-blocked");
    fs.writeFileSync(blocked, "not a directory");
    const result = runCliSync(
      { ...env, MCP_VALET_STATE_DIR: blocked, MCP_VALET_SOCKET: path.join(blocked, "sock") },
      ["daemon"],
      {
        timeout: 5000,
      },
    );
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(path.join(blocked, "sock")), false);
  });
});

test("concurrent shims auto-start exactly one daemon and reuse it", async () => {
  await withControlRoot(async ({ root, env }) => {
    writeConfig(root, { alpha: mockServer({ MOCK_NAME: "alpha" }) });
    const shims = [0, 1, 2].map(() => spawnShim(env, ["alpha"]));
    try {
      await Promise.all(shims.map((shim) => shim.initialize()));
      const lists = await Promise.all(shims.map((shim) => shim.list()));
      for (const list of lists) {
        assert.ok(list.tools.some((tool) => tool.name === "echo"));
      }
      const metadata = readJson(path.join(root, "state", "daemon.json"));
      assert.equal(isPidAlive(metadata.pid), true);
      assert.equal(metadata.protocol, 1);
      const ping = await pingRaw(env.MCP_VALET_SOCKET, 500);
      assert.equal(ping.pid, metadata.pid);
      const log = fs.readFileSync(path.join(root, "state", "daemon.log"), "utf8");
      assert.equal((log.match(/daemon started/g) ?? []).length, 1);
    } finally {
      for (const shim of shims) await shim.close();
    }
  });
});

test("ensureDaemon retries and returns MCP_DAEMON_UNAVAILABLE when the socket cannot open", async () => {
  await withControlRoot(async ({ root, env }) => {
    const socketDir = path.join(root, "socket-dir");
    fs.mkdirSync(socketDir, { mode: 0o700 });
    process.env.MCP_VALET_SOCKET = socketDir;
    const started = Date.now();
    await assert.rejects(
      () => ensureDaemon(350),
      (error) => error.code === "MCP_DAEMON_UNAVAILABLE",
    );
    assert.ok(Date.now() - started < 4000);
    assert.equal(fs.statSync(socketDir).isDirectory(), true);
    assert.equal(fs.existsSync(path.join(env.MCP_VALET_STATE_DIR, "launch.lock")), false);
  });
});

test("ensureDaemon reports MCP_DAEMON_UNRESPONSIVE for a live lock holder without a socket", async () => {
  await withControlRoot(async ({ root, env }) => {
    const sleeper = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      stdio: "ignore",
    });
    try {
      const info = getProcessInfo(sleeper.pid);
      fs.mkdirSync(env.MCP_VALET_STATE_DIR, { recursive: true, mode: 0o700 });
      writeFilePrivate(
        path.join(env.MCP_VALET_STATE_DIR, "launch.lock"),
        JSON.stringify({ pid: sleeper.pid, startedAt: info.startTime }),
      );
      const started = Date.now();
      await assert.rejects(
        () => ensureDaemon(300),
        (error) => error.code === "MCP_DAEMON_UNRESPONSIVE",
      );
      assert.ok(Date.now() - started >= 4500);
    } finally {
      sleeper.kill("SIGKILL");
    }
    void root;
  });
});

test("shims in different directories resolve relative command/cwd from canonical config and daemon cwd is stateDir", async () => {
  await withControlRoot(async ({ root, env }) => {
    const project = path.join(root, "project");
    const dir1 = path.join(root, "dir1");
    const dir2 = path.join(root, "dir2");
    for (const dir of [project, dir1, dir2]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(MOCK, path.join(project, "server.mjs"));
    fs.chmodSync(path.join(project, "server.mjs"), 0o600);
    const spawnLog = path.join(root, "spawn.log");
    writeConfig(root, {
      rel: {
        command: ["node", "./server.mjs"],
        cwd: "project",
        env: { MOCK_NAME: "rel", MOCK_SPAWN_LOG: spawnLog },
      },
    });
    const shim1 = spawnShim(env, ["rel"], { cwd: dir1 });
    const shim2 = spawnShim(env, ["rel"], { cwd: dir2 });
    try {
      await Promise.all([shim1.initialize(), shim2.initialize()]);
      const [r1, r2] = await Promise.all([
        shim1.call("echo", { text: "from-dir1" }),
        shim2.call("echo", { text: "from-dir2" }),
      ]);
      assert.equal(r1.content[0].text, "from-dir1");
      assert.equal(r2.content[0].text, "from-dir2");
      assert.equal(lineCount(spawnLog), 1);
      const metadata = readMetadata();
      assert.ok(metadata);
      const lsof = spawnSync("lsof", ["-a", "-p", String(metadata.pid), "-d", "cwd", "-Fn"], {
        encoding: "utf8",
      });
      if (!lsof.error && lsof.stdout.includes("n")) {
        const cwdLine = lsof.stdout.split("\n").find((line) => line.startsWith("n"));
        assert.equal(fs.realpathSync(cwdLine?.slice(1)), fs.realpathSync(env.MCP_VALET_STATE_DIR));
      }
    } finally {
      await shim1.close();
      await shim2.close();
    }
  });
});

test("old-version daemon is replaced through verified graceful handoff", async () => {
  await withControlRoot(async ({ root, env }) => {
    writeConfig(root, {});
    const old = await startOldDaemon(env, env.MCP_VALET_SOCKET, { OLD_PROTOCOL: "0" });
    const { metadata } = writeOldMetadata(env, old.child);
    assert.equal(metadata.protocol, 0);
    const shim = spawnShim(env);
    try {
      await shim.initialize();
      const list = await shim.list();
      assert.deepEqual(list.tools, []);
      await waitFor(() => old.child.exitCode !== null, { timeout: 4000, label: "old daemon exit" });
      assert.equal(old.child.exitCode, 0);
      const ping = await pingRaw(env.MCP_VALET_SOCKET, 500);
      assert.equal(ping.protocol, 1);
      const current = readMetadata();
      assert.equal(current.protocol, 1);
      assert.notEqual(current.pid, old.child.pid);
      const lock = readJson(path.join(root, "state", "daemon.lock"));
      assert.equal(lock.pid, current.pid);
    } finally {
      await killChild(old.child);
      await shim.close();
    }
  });
});

test("old-version handoff refuses identity mismatches and daemons that cannot exit", async () => {
  await withControlRoot(async ({ root, env }) => {
    writeConfig(root, {});
    const old = await startOldDaemon(env, env.MCP_VALET_SOCKET, { OLD_PROTOCOL: "0" });
    try {
      writeFilePrivate(
        path.join(env.MCP_VALET_STATE_DIR, "daemon.json"),
        JSON.stringify({
          pid: old.child.pid,
          version: "0.0.9",
          protocol: 0,
          socket: env.MCP_VALET_SOCKET,
        }),
      );
      const shim = spawnShim(env);
      try {
        await shim.initialize();
        const error = await shim.list().then(
          () => assert.fail("expected incomplete identity error"),
          (err) => err,
        );
        assert.equal(error.code, -32000);
        assert.equal(error.data?.code, "MCP_DAEMON_INCOMPATIBLE");
      } finally {
        await shim.close();
      }
      assert.equal(old.child.exitCode, null);
    } finally {
      await killChild(old.child);
    }
  });

  await withControlRoot(async ({ root, env }) => {
    writeConfig(root, {});
    const old = await startOldDaemon(env, env.MCP_VALET_SOCKET, { OLD_PROTOCOL: "0" });
    try {
      writeOldMetadata(env, old.child, { startedAt: "Mon Jan 01 00:00:00 2001" });
      const shim = spawnShim(env);
      try {
        await shim.initialize();
        const error = await shim.list().then(
          () => assert.fail("expected incompatible daemon error"),
          (err) => err,
        );
        assert.equal(error.code, -32000);
        assert.equal(error.data?.code, "MCP_DAEMON_INCOMPATIBLE");
      } finally {
        await shim.close();
      }
      assert.equal(old.child.exitCode, null);
      assert.equal(readMetadata().protocol, 0);
    } finally {
      await killChild(old.child);
    }
  });

  await withControlRoot(async ({ root, env }) => {
    writeConfig(root, {});
    const old = await startOldDaemon(env, env.MCP_VALET_SOCKET, {
      OLD_PROTOCOL: "0",
      OLD_IGNORE_TERM: "1",
      OLD_EXIT_ON_SHUTDOWN: "0",
    });
    try {
      writeOldMetadata(env, old.child);
      const started = Date.now();
      await assert.rejects(
        () => shutdownOldDaemon(env.MCP_VALET_SOCKET),
        (error) => error.code === "MCP_DAEMON_INCOMPATIBLE",
      );
      assert.ok(Date.now() - started > 2500);
      assert.equal(old.child.exitCode, null);
    } finally {
      await killChild(old.child);
    }
  });

  await withControlRoot(async ({ root, env }) => {
    writeConfig(root, {});
    const old = await startOldDaemon(env, env.MCP_VALET_SOCKET, {
      OLD_PROTOCOL: "0",
      OLD_EXIT_ON_SHUTDOWN: "0",
    });
    try {
      writeOldMetadata(env, old.child);
      const shim = spawnShim(env);
      try {
        await shim.initialize();
        const list = await shim.list();
        assert.deepEqual(list.tools, []);
        await waitFor(() => old.child.exitCode !== null || old.child.signalCode !== null, {
          timeout: 5000,
          label: "old daemon SIGTERM exit",
        });
        assert.equal(old.child.signalCode, "SIGTERM");
        const current = readMetadata();
        assert.equal(current.protocol, 1);
        assert.notEqual(current.pid, old.child.pid);
      } finally {
        await shim.close();
      }
    } finally {
      await killChild(old.child);
    }
  });
});

test("crash cleanup terminates verified orphan upstreams and skips unverifiable records", async () => {
  await withControlRoot(async ({ root, env }) => {
    const pidFile = path.join(root, "mock.pid");
    writeConfig(root, {
      alpha: mockServer({ MOCK_PID_FILE: pidFile, MOCK_NAME: "alpha" }),
    });
    let daemon = startDaemonProcess(env);
    await daemon.waitForReady();
    let shim = spawnShim(env, ["alpha"]);
    await shim.initialize();
    await shim.list();
    const mockPid = Number(fs.readFileSync(pidFile, "utf8"));
    const runtimeFile = path.join(root, "state", "runtime.json");
    await waitFor(() => fs.existsSync(runtimeFile), { timeout: 3000, label: "runtime metadata" });
    const runtime = readRuntime();
    assert.ok(runtime);
    assert.equal(runtime.daemonPid, daemon.child.pid);
    assert.equal(runtime.entries.length, 1);
    assert.equal(runtime.entries[0].pid, mockPid);
    assert.equal(runtime.entries[0].server, "alpha");
    assert.equal(typeof runtime.entries[0].pgid, "number");
    assert.equal(typeof runtime.entries[0].command, "string");
    assert.equal(typeof runtime.entries[0].startedAt, "string");
    assert.equal(fs.statSync(runtimeFile).mode & 0o777, 0o600);
    await shim.close();
    shim = null;

    // Simulate daemon crash while the upstream remains alive.
    daemon.child.kill("SIGKILL");
    await waitFor(() => daemon.child.exitCode !== null || daemon.child.signalCode !== null, {
      timeout: 3000,
    });
    await waitFor(() => isPidAlive(mockPid), { timeout: 1000 });
    assert.equal(isPidAlive(mockPid), true);

    daemon = startDaemonProcess(env);
    await daemon.waitForReady();
    await waitFor(() => !isPidAlive(mockPid), { timeout: 3000, label: "orphan cleanup" });
    assert.equal(fs.existsSync(runtimeFile), false);

    // Now create an orphan whose runtime identity is altered so cleanup must skip it.
    shim = spawnShim(env, ["alpha"]);
    await shim.initialize();
    await shim.call("echo", { text: "spawn" });
    const secondPid = Number(fs.readFileSync(pidFile, "utf8"));
    await waitFor(() => fs.existsSync(runtimeFile), { timeout: 3000, label: "runtime metadata 2" });
    await shim.close();
    shim = null;
    daemon.child.kill("SIGKILL");
    await waitFor(() => daemon.child.exitCode !== null || daemon.child.signalCode !== null, {
      timeout: 3000,
    });
    const tampered = readRuntime();
    tampered.entries[0].startedAt = "Mon Jan 01 00:00:00 2001";
    fs.writeFileSync(runtimeFile, JSON.stringify(tampered, null, 2), { mode: 0o600 });
    daemon = startDaemonProcess(env);
    await daemon.waitForReady();
    await sleep(150);
    assert.equal(isPidAlive(secondPid), true);
    assert.equal(fs.existsSync(runtimeFile), false);
    const log = fs.readFileSync(path.join(root, "state", "daemon.log"), "utf8");
    assert.match(log, /skipping unverifiable orphan/);
    try {
      process.kill(secondPid, "SIGKILL");
    } catch {
      /* ignore */
    }
  });
});

test("simultaneous stale lock reclaim grants the lock to exactly one contender", async () => {
  await withControlRoot(async ({ root, env }) => {
    const lockFile = path.join(env.MCP_VALET_STATE_DIR, "daemon.lock");
    fs.mkdirSync(env.MCP_VALET_STATE_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(env.MCP_VALET_STATE_DIR, 0o700);
    writeFilePrivate(
      lockFile,
      JSON.stringify({ pid: 99999994, startedAt: "Mon Jan 01 00:00:00 2001" }),
    );
    const log = path.join(root, "lock-results.log");
    const children = [0, 1].map(() =>
      spawn(process.execPath, [LOCK_CONTENDER], {
        env: { ...env, LOCK_FILE: lockFile, RESULT_LOG: log },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    const statuses = await Promise.all(
      children.map(
        (child) =>
          new Promise((resolve) => {
            child.once("exit", (code) => resolve(code));
          }),
      ),
    );
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    const winners = lines.filter((line) => line.startsWith("winner "));
    const losers = lines.filter((line) => line.startsWith("loser "));
    assert.equal(winners.length, 1, lines.join("; "));
    assert.equal(losers.length, 1, lines.join("; "));
    assert.deepEqual(statuses.sort(), [0, 2]);
    assert.equal(fs.existsSync(lockFile), false);
  });
});

test("idle daemon exits removing runtime files and stale state is cleaned on next start", async () => {
  await withControlRoot(async ({ root, env }) => {
    process.env.MCP_VALET_DAEMON_IDLE_MS = "120";
    const idleEnv = { ...env, MCP_VALET_DAEMON_IDLE_MS: "120" };
    const daemon = startDaemonProcess(idleEnv);
    const ping = await daemon.waitForReady();
    const state = path.join(root, "state");
    assert.equal(fs.existsSync(path.join(state, "valet-v1.sock")), true);
    await waitFor(() => !isPidAlive(ping.pid), { timeout: 4000, label: "idle daemon exit" });
    for (const name of [
      "valet-v1.sock",
      "daemon.lock",
      "daemon.pid",
      "daemon.json",
      "runtime.json",
    ]) {
      assert.equal(fs.existsSync(path.join(state, name)), false, name);
    }

    // Stale lock/PID/metadata/socket from a dead daemon are recovered by the next start.
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    fs.chmodSync(state, 0o700);
    writeFilePrivate(
      path.join(state, "daemon.lock"),
      JSON.stringify({ pid: 99999991, startedAt: "Mon Jan 01 00:00:00 2001" }),
    );
    writeFilePrivate(path.join(state, "daemon.pid"), "99999991");
    writeFilePrivate(
      path.join(state, "daemon.json"),
      JSON.stringify({
        pid: 99999991,
        version: "0.0.1",
        protocol: 0,
        socket: env.MCP_VALET_SOCKET,
        startedAt: "Mon Jan 01 00:00:00 2001",
      }),
    );
    writeFilePrivate(
      path.join(state, "runtime.json"),
      JSON.stringify({ daemonPid: 99999991, entries: [] }),
    );
    fs.writeFileSync(env.MCP_VALET_SOCKET, "stale socket placeholder", { mode: 0o600 });
    const nextEnv = { ...env, MCP_VALET_DAEMON_IDLE_MS: "600000" };
    const next = startDaemonProcess(nextEnv);
    try {
      const nextPing = await next.waitForReady();
      assert.equal(nextPing.protocol, 1);
      assert.notEqual(nextPing.pid, 99999991);
      assert.equal(fs.statSync(env.MCP_VALET_SOCKET).isSocket(), true);
    } finally {
      if (next.child.exitCode === null) next.child.kill("SIGKILL");
    }
  });
});
