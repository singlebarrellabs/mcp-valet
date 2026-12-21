import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadCatalog } from "../dist/catalog.js";
import { parseJsonc } from "../dist/jsonc.js";
import {
  cleanupRoot,
  daemonRequest,
  envForRoot,
  isAlive,
  lineCount,
  pingRaw,
  runCliSync,
  spawnShim,
  startDaemonProcess,
  tempRoot,
  waitFor,
  writeConfig,
} from "./helpers.mjs";

test("end-to-end isolated flow: adopt, cached list, lazy call, idle stop, timeout/park, status/doctor", async () => {
  const root = tempRoot();
  const env = envForRoot(root);
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj, { recursive: true, mode: 0o700 });
  const spawnLog = path.join(root, "spawn.log");
  const pidFile = path.join(root, "mock.pid");
  const mockPath = new URL("./fixtures/mock-mcp.mjs", import.meta.url).pathname;
  const clientFile = path.join(proj, "opencode.json");
  fs.writeFileSync(
    clientFile,
    JSON.stringify(
      {
        theme: "dark",
        mcp: {
          fixture: {
            type: "local",
            command: [process.execPath, mockPath],
            environment: { MOCK_NAME: "fixture", MOCK_SPAWN_LOG: spawnLog, MOCK_PID_FILE: pidFile },
            timeoutMs: 220,
            idleTimeoutMs: 180,
            maxConcurrent: 1,
            parkAfterFailures: 2,
            parkedRetryMs: 5000,
          },
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  let daemon = null;
  let shim = null;
  try {
    // 1. Adopt the fixture client config to scoped shim.
    const adopt = runCliSync(env, ["adopt", "--client", "opencode", "--json"], { cwd: proj });
    assert.equal(adopt.status, 0, adopt.stderr);
    const adoptReport = JSON.parse(adopt.stdout);
    assert.equal(adoptReport.wrote, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(clientFile, "utf8")).mcp.fixture, {
      type: "local",
      command: ["mcp-valet", "shim", "fixture"],
    });
    const canonical = JSON.parse(fs.readFileSync(path.join(root, "config.jsonc"), "utf8"));
    assert.equal(canonical.servers.fixture.enabled, true);
    // Adapters only import transport fields; tune the adopted canonical server for the flow.
    Object.assign(canonical.servers.fixture, {
      timeoutMs: 220,
      idleTimeoutMs: 180,
      maxConcurrent: 1,
      parkAfterFailures: 2,
      parkedRetryMs: 5000,
    });
    writeConfig(root, canonical.servers);
    assert.equal(
      parseJsonc(fs.readFileSync(path.join(root, "config.jsonc"), "utf8")).servers.fixture
        .timeoutMs,
      220,
    );

    daemon = startDaemonProcess(env);
    await daemon.waitForReady();

    // 2. Start shim; cold list populates catalog, then idle stops upstream.
    shim = spawnShim(env, ["fixture"]);
    await shim.initialize();
    const coldList = await shim.list();
    assert.ok(coldList.tools.some((tool) => tool.name === "echo"));
    assert.equal(lineCount(spawnLog), 1);
    const cached = loadCatalog(path.join(root, "state", "catalog.json"));
    assert.ok(cached.servers.fixture);
    const firstPid = Number(fs.readFileSync(pidFile, "utf8"));
    await shim.close();
    shim = null;
    await waitFor(() => !isAlive(firstPid), { timeout: 3000, label: "idle stop" });

    // 3. New shim with cached list starts no upstream; first tool call starts it.
    shim = spawnShim(env, ["fixture"]);
    await shim.initialize();
    const cachedList = await shim.list();
    assert.ok(cachedList.tools.some((tool) => tool.name === "echo"));
    assert.equal(lineCount(spawnLog), 1);
    let status = await daemonRequest(env, { op: "status" });
    assert.equal(status.servers.fixture.loaded, false);
    assert.equal(status.servers.fixture.catalogFresh, true);
    const called = await shim.call("echo", { text: "e2e" });
    assert.equal(called.content[0].text, "e2e");
    assert.equal(lineCount(spawnLog), 2);
    const secondPid = Number(fs.readFileSync(pidFile, "utf8"));
    status = await daemonRequest(env, { op: "status" });
    assert.equal(status.servers.fixture.loaded, true);
    assert.equal(status.servers.fixture.failures, 0);

    // 4. Idle timeout stops the upstream again.
    await waitFor(() => !isAlive(secondPid), { timeout: 3000, label: "second idle stop" });
    status = await daemonRequest(env, { op: "status" });
    assert.equal(status.servers.fixture.loaded, false);

    // 5. Timeout/park semantics with maxConcurrent:1 and parkAfterFailures:2.
    const t1 = await shim.call("slow", { ms: 600 }).then(
      () => assert.fail("expected timeout"),
      (error) => error,
    );
    assert.equal(t1.data?.code, "MCP_TIMEOUT");
    const t2 = await shim.call("slow", { ms: 600 }).then(
      () => assert.fail("expected timeout"),
      (error) => error,
    );
    assert.equal(t2.data?.code, "MCP_TIMEOUT");
    status = await daemonRequest(env, { op: "status" });
    assert.equal(status.servers.fixture.failures, 2);
    assert.ok(status.servers.fixture.parkedUntil);
    assert.ok(status.servers.fixture.lastError);
    const spawnsBeforeParked = lineCount(spawnLog);
    const parked = await shim.call("echo", { text: "blocked" }).then(
      () => assert.fail("expected parked"),
      (error) => error,
    );
    assert.equal(parked.data?.code, "MCP_PARKED");
    assert.equal(lineCount(spawnLog), spawnsBeforeParked);
    await shim.close();
    shim = null;

    // 6. Confirm status and doctor via CLI.
    const cliStatus = JSON.parse(runCliSync(env, ["status", "--json"]).stdout);
    assert.equal(cliStatus.daemon.pid, daemon.child.pid);
    assert.equal(cliStatus.servers.fixture.catalogFresh, true);
    assert.equal(cliStatus.servers.fixture.failures, 2);
    assert.ok(cliStatus.servers.fixture.parkedUntil);
    const cliDoctor = runCliSync(env, ["doctor", "--json"]);
    assert.equal(cliDoctor.status, 0, cliDoctor.stdout);
    const doctor = JSON.parse(cliDoctor.stdout);
    assert.equal(doctor.ok, true, JSON.stringify(doctor.checks.filter((check) => !check.ok)));
    assert.equal(doctor.status.servers.fixture.failures, 2);

    // 7. Shutdown cleans everything.
    const shutdown = runCliSync(env, ["shutdown"]);
    assert.equal(shutdown.status, 0, shutdown.stderr);
    await waitFor(() => !isAlive(daemon.child.pid), { timeout: 4000, label: "daemon exit" });
    assert.equal(await pingRaw(env.MCP_VALET_SOCKET, 200), null);
  } finally {
    if (shim) await shim.close();
    try {
      await daemonRequest(env, { op: "shutdown" }, 1000);
    } catch {
      /* not running */
    }
    if (daemon?.child.exitCode === null) daemon.child.kill("SIGKILL");
    cleanupRoot(root);
  }
});
