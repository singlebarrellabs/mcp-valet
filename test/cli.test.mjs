import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadCatalog } from "../dist/catalog.js";
import { parseConfig } from "../dist/config.js";
import {
  CLI,
  cleanupRoot,
  daemonRequest,
  envForRoot,
  isAlive,
  lineCount,
  mockServer,
  PACKAGE_VERSION,
  pingRaw,
  ROOT,
  runCliSync,
  spawnShim,
  startDaemonProcess,
  tempRoot,
  waitFor,
  writeConfig,
} from "./helpers.mjs";

const withCliRoot = async (fn) => {
  const root = tempRoot();
  const env = envForRoot(root);
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj, { recursive: true, mode: 0o700 });
  try {
    await fn({ root, env, proj });
  } finally {
    try {
      await daemonRequest(env, { op: "shutdown" }, 1000);
    } catch {
      /* not running */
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

test("CLI help and errors", async () => {
  await withCliRoot(async ({ env }) => {
    const help = runCliSync(env, ["--help"]);
    assert.equal(help.status, 0);
    for (const command of [
      "daemon",
      "shim",
      "status",
      "doctor",
      "refresh",
      "stop",
      "shutdown",
      "adopt",
      "sync",
    ]) {
      assert.ok(help.stdout.includes(command), `help missing ${command}`);
    }
    const version = runCliSync(env, ["--version"]);
    assert.equal(version.status, 0);
    assert.equal(version.stdout.trim(), PACKAGE_VERSION);
    const shebang = fs.readFileSync(CLI, "utf8").split("\n")[0];
    assert.equal(shebang, "#!/usr/bin/env node");
    const direct = spawnSync(CLI, ["--version"], { env, encoding: "utf8" });
    assert.equal(direct.status, 0, direct.error?.message);
    assert.equal(direct.stdout.trim(), PACKAGE_VERSION);

    // Direct entrypoint works from an install path containing spaces/encoded URL characters.
    const installRoot = tempRoot("mcp-valet space ");
    try {
      const installDir = path.join(installRoot, "install dir");
      fs.mkdirSync(installDir, { recursive: true, mode: 0o700 });
      fs.cpSync(path.dirname(CLI), path.join(installDir, "dist"), { recursive: true });
      const packageManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
      fs.writeFileSync(
        path.join(installDir, "package.json"),
        `${JSON.stringify({ ...packageManifest, version: "9.9.9" })}\n`,
      );
      const installedCli = path.join(installDir, "dist", "cli.js");
      fs.chmodSync(installedCli, 0o755);
      const viaSpace = spawnSync(installedCli, ["--version"], { env, encoding: "utf8" });
      assert.equal(viaSpace.status, 0, viaSpace.stderr);
      assert.equal(viaSpace.stdout.trim(), "9.9.9");
    } finally {
      cleanupRoot(installRoot);
    }

    const missing = runCliSync(env, ["adopt"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /MCP_BAD_REQUEST/);
    assert.match(missing.stderr, /--client/);

    const badClient = runCliSync(env, ["adopt", "--client", "unknown"]);
    assert.equal(badClient.status, 1);
    assert.match(badClient.stderr, /MCP_BAD_REQUEST/);

    const badName = runCliSync(env, ["refresh", "bad__name"]);
    assert.equal(badName.status, 1);
    assert.match(badName.stderr, /MCP_CONFIG/);

    const unknown = runCliSync(env, ["nonsense"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown command/);
  });
});

test("CLI status, doctor, refresh, stop, shutdown, and offline status", async () => {
  await withCliRoot(async ({ root, env }) => {
    const spawnLog = path.join(root, "spawn.log");
    const listLog = path.join(root, "list.log");
    const pidFile = path.join(root, "mock.pid");
    writeConfig(root, {
      alpha: mockServer({
        MOCK_SPAWN_LOG: spawnLog,
        MOCK_LIST_LOG: listLog,
        MOCK_PID_FILE: pidFile,
      }),
    });
    const daemon = startDaemonProcess(env);
    let daemonPid;
    try {
      const ping = await daemon.waitForReady();
      daemonPid = ping.pid;
      const shim = spawnShim(env, ["alpha"]);
      try {
        await shim.initialize();
        const list = await shim.list();
        assert.ok(list.tools.length > 0);
        await shim.call("echo", { text: "cli" });

        const statusJson = runCliSync(env, ["status", "--json"]);
        assert.equal(statusJson.status, 0, statusJson.stderr);
        const status = JSON.parse(statusJson.stdout);
        assert.equal(status.daemon.pid, daemonPid);
        assert.equal(status.daemon.protocol, 1);
        assert.equal(status.servers.alpha.loaded, true);
        assert.equal(status.servers.alpha.catalogFresh, true);
        assert.ok(status.servers.alpha.cachedTools > 0);
        assert.ok(Array.isArray(status.gatewayIssues));

        const statusHuman = runCliSync(env, ["status"]);
        assert.equal(statusHuman.status, 0);
        assert.match(statusHuman.stdout, /daemon: running/);
        assert.match(statusHuman.stdout, /server alpha: /);
        assert.match(statusHuman.stdout, /loaded=true/);

        const doctorJson = runCliSync(env, ["doctor", "--json"]);
        assert.equal(doctorJson.status, 0, doctorJson.stdout);
        const doctor = JSON.parse(doctorJson.stdout);
        assert.equal(doctor.ok, true);
        const names = doctor.checks.map((check) => check.name);
        for (const expected of [
          "config",
          "config-mode",
          "state-dir-mode",
          "socket-mode",
          "socket-reachable",
          "protocol-match",
          "catalog-hash",
          "write-journal",
          "onboarding-lock",
          "backups",
        ]) {
          assert.ok(names.includes(expected), `doctor missing ${expected}`);
        }
        const doctorHuman = runCliSync(env, ["doctor"]);
        assert.equal(doctorHuman.status, 0);
        assert.match(doctorHuman.stdout, /doctor: ok/);

        // refresh invalidates cache; next list refetches.
        const listCallsBefore = lineCount(listLog);
        const refresh = runCliSync(env, ["refresh", "alpha"]);
        assert.equal(refresh.status, 0, refresh.stderr);
        assert.equal(
          loadCatalog(path.join(root, "state", "catalog.json")).servers.alpha,
          undefined,
        );
        await shim.list();
        assert.equal(lineCount(listLog), listCallsBefore + 1);
        assert.ok(loadCatalog(path.join(root, "state", "catalog.json")).servers.alpha);

        // stop removes runtime entry but keeps config and cache.
        const mockPid = Number(fs.readFileSync(pidFile, "utf8"));
        const stop = runCliSync(env, ["stop", "alpha"]);
        assert.equal(stop.status, 0, stop.stderr);
        await waitFor(() => !isAlive(mockPid), { timeout: 3000, label: "stopped mock" });
        const afterStop = JSON.parse(runCliSync(env, ["status", "--json"]).stdout);
        assert.equal(afterStop.servers.alpha.loaded, false);
        assert.ok(
          parseConfig(fs.readFileSync(path.join(root, "config.jsonc"), "utf8")).servers.alpha,
        );
        const callsBefore = lineCount(spawnLog);
        const restarted = await shim.call("echo", { text: "after-stop" });
        assert.equal(restarted.content[0].text, "after-stop");
        assert.equal(lineCount(spawnLog), callsBefore + 1);
      } finally {
        await shim.close();
      }

      const shutdown = runCliSync(env, ["shutdown"]);
      assert.equal(shutdown.status, 0, shutdown.stderr);
      await waitFor(() => !isAlive(daemonPid), { timeout: 4000, label: "daemon shutdown" });
      await waitFor(() => !fs.existsSync(env.MCP_VALET_SOCKET), { timeout: 2000 });
      const metadataGone = !fs.existsSync(path.join(root, "state", "daemon.json"));
      assert.equal(metadataGone, true);

      const offline = JSON.parse(runCliSync(env, ["status", "--json"]).stdout);
      assert.equal(offline.daemon.running, false);
      assert.equal(offline.daemon.pid, null);
      assert.equal(offline.servers.alpha.loaded, false);
      assert.equal(offline.servers.alpha.catalogFresh, true);
      assert.ok(offline.servers.alpha.cachedTools > 0);

      const offlineDoctor = runCliSync(env, ["doctor", "--json"]);
      assert.equal(offlineDoctor.status, 1);
      const offlineDoctorJson = JSON.parse(offlineDoctor.stdout);
      assert.equal(offlineDoctorJson.ok, false);
      assert.ok(
        offlineDoctorJson.checks.some((check) => check.name === "daemon-reachable" && !check.ok),
      );

      const offlineRefresh = runCliSync(env, ["refresh", "alpha"]);
      assert.equal(offlineRefresh.status, 0, offlineRefresh.stderr);
      assert.equal(loadCatalog(path.join(root, "state", "catalog.json")).servers.alpha, undefined);

      const stopAgain = runCliSync(env, ["stop"]);
      assert.equal(stopAgain.status, 0);
      const shutdownAgain = runCliSync(env, ["shutdown"]);
      assert.equal(shutdownAgain.status, 0);
      assert.match(shutdownAgain.stdout, /not running/);
      assert.equal(await pingRaw(env.MCP_VALET_SOCKET, 200), null);
      void daemonPid;
    } finally {
      if (daemon.child.exitCode === null) daemon.child.kill("SIGKILL");
    }
  });
});

test("CLI adopt and sync report dry-run, JSON, and human output", async () => {
  await withCliRoot(async ({ root, env, proj }) => {
    const file = path.join(proj, "opencode.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ mcp: { alpha: { type: "local", command: ["node", "a.js"] } } }, null, 2),
      { mode: 0o600 },
    );
    const before = fs.readFileSync(file, "utf8");
    const dry = runCliSync(env, ["adopt", "--client", "opencode", "--dry-run", "--json"], {
      cwd: proj,
    });
    assert.equal(dry.status, 0, dry.stderr);
    const dryReport = JSON.parse(dry.stdout);
    assert.equal(dryReport.dryRun, true);
    assert.equal(dryReport.wrote, false);
    assert.equal(dryReport.servers[0].action, "add");
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(fs.existsSync(path.join(root, "config.jsonc")), false);

    const adopt = runCliSync(env, ["adopt", "--client", "opencode", "--json"], { cwd: proj });
    assert.equal(adopt.status, 0, adopt.stderr);
    const adoptReport = JSON.parse(adopt.stdout);
    assert.equal(adoptReport.wrote, true);
    assert.ok(adoptReport.backups.length >= 1);
    assert.ok(fs.existsSync(path.join(root, "config.jsonc")));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcp.alpha, {
      type: "local",
      command: ["mcp-valet", "shim", "alpha"],
    });
    const humanAdopt = runCliSync(env, ["adopt", "--client", "opencode"], { cwd: proj });
    assert.equal(humanAdopt.status, 0);
    assert.match(humanAdopt.stdout, /already-adopted/);
    assert.match(humanAdopt.stdout, /no files written/);

    const current = JSON.parse(fs.readFileSync(file, "utf8"));
    current.mcp.beta = { type: "local", command: ["node", "b.js"] };
    fs.writeFileSync(file, JSON.stringify(current, null, 2), { mode: 0o600 });
    const sync = runCliSync(env, ["sync", "--json"], { cwd: proj });
    assert.equal(sync.status, 0, sync.stderr);
    const syncReport = JSON.parse(sync.stdout);
    assert.equal(syncReport.wrote, true);
    assert.ok(
      syncReport.servers.some((server) => server.name === "beta" && server.action === "add"),
    );
    const humanSync = runCliSync(env, ["sync"], { cwd: proj });
    assert.equal(humanSync.status, 0);
    assert.match(humanSync.stdout, /no files written/);
  });
});
