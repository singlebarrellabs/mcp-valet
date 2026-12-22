import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { acquireExclusiveLock } from "../dist/daemon-control.js";
import { localDoctorChecks } from "../dist/inspect.js";
import { parseJsonc } from "../dist/jsonc.js";
import { adoptClient, planAdopt, syncClients } from "../dist/onboarding.js";
import { onboardingLockPath } from "../dist/paths.js";
import {
  cleanupRoot,
  envForRoot,
  runCliSync,
  spawnCli,
  spawnShim,
  startDaemonProcess,
  tempRoot,
  waitFor,
  writeFilePrivate,
} from "./helpers.mjs";

const ENV_KEYS = [
  "MCP_VALET_CONFIG",
  "MCP_VALET_STATE_DIR",
  "MCP_VALET_SOCKET",
  "HOME",
  "OPENCODE_CONFIG",
];

const withRoot = async (fn) => {
  const root = tempRoot();
  const env = envForRoot(root);
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const key of ENV_KEYS) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj, { recursive: true, mode: 0o700 });
  const options = {
    cwd: proj,
    home: path.join(root, "home"),
    canonicalConfig: path.join(root, "config.jsonc"),
  };
  try {
    await fn({ root, env, proj, options });
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    cleanupRoot(root);
  }
};

const writeClient = (file, value, raw) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const text = raw ?? `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
};

const readClient = (file) => parseJsonc(fs.readFileSync(file, "utf8"));
const readCanonical = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const exists = (file) => fs.existsSync(file);

const backupCount = (root) => {
  const dir = path.join(root, "state", "backups");
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir).filter((name) => name.endsWith(".bak")).length;
};

test("OpenCode adapter maps local/remote entries, disabled state, placeholders, and leaves invalid/unsupported entries unchanged", async () => {
  await withRoot(async ({ root, proj, options }) => {
    const file = path.join(proj, "opencode.json");
    const original = {
      theme: "dark",
      model: "test-model",
      mcp: {
        local1: {
          type: "local",
          command: ["node", "server.js"],
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder fixture
          environment: { TOKEN: "${TOKEN_VALUE}", LITERAL: "{env:OTHER}" },
          cwd: "sub",
          enabled: true,
        },
        remote1: {
          type: "remote",
          url: "https://example.test/mcp",
          oauth: false,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder fixture
          headers: { Authorization: "Bearer ${API_KEY}" },
          enabled: false,
        },
        "bad.name": { type: "local", command: ["node", "bad.js"] },
        sse1: { type: "sse", url: "https://sse.example.test" },
      },
    };
    writeClient(file, original);
    const before = fs.readFileSync(file, "utf8");

    const dry = planAdopt("opencode", options);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.wrote, false);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(exists(options.canonicalConfig), false);
    const byName = new Map(dry.servers.map((server) => [server.name, server]));
    assert.equal(byName.get("local1").action, "add");
    assert.equal(byName.get("remote1").action, "add");
    assert.equal(byName.get("bad.name").action, "invalid-name");
    assert.equal(byName.get("sse1").action, "unsupported");
    assert.deepEqual(dry.files[0].changes.sort(), ["local1", "remote1"]);

    const report = adoptClient("opencode", options);
    assert.equal(report.wrote, true);
    const canonical = readCanonical(options.canonicalConfig);
    assert.equal(fs.statSync(options.canonicalConfig).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(options.canonicalConfig)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(root, "state", "backups")).mode & 0o777, 0o700);
    for (const backup of report.backups) {
      assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
      assert.match(path.basename(backup), /\.\d+\.\d+\.bak$/);
    }
    assert.deepEqual(canonical.servers.local1.command, ["node", "server.js"]);
    assert.equal(canonical.servers.local1.cwd, path.join(proj, "sub"));
    assert.equal(canonical.servers.local1.enabled, true);
    assert.equal(canonical.servers.local1.env.TOKEN, "{env:TOKEN_VALUE}");
    assert.equal(canonical.servers.local1.env.LITERAL, "{env:OTHER}");
    assert.equal(canonical.servers.remote1.type, "remote");
    assert.equal(canonical.servers.remote1.url, "https://example.test/mcp");
    assert.equal(canonical.servers.remote1.headers.Authorization, "Bearer {env:API_KEY}");
    assert.equal(canonical.servers.remote1.enabled, false);
    assert.equal(canonical.servers["bad.name"], undefined);
    assert.equal(canonical.servers.sse1, undefined);

    const rewritten = readClient(file);
    assert.equal(rewritten.theme, "dark");
    assert.equal(rewritten.model, "test-model");
    assert.deepEqual(rewritten.mcp.local1, {
      type: "local",
      command: ["mcp-valet", "shim", "local1"],
      enabled: true,
    });
    assert.deepEqual(rewritten.mcp.remote1, {
      type: "local",
      command: ["mcp-valet", "shim", "remote1"],
      enabled: false,
    });
    assert.deepEqual(rewritten.mcp["bad.name"], original.mcp["bad.name"]);
    assert.deepEqual(rewritten.mcp.sse1, original.mcp.sse1);

    // Idempotent rerun reports stubs and writes nothing.
    const backupsBefore = backupCount(root);
    const mtime = fs.statSync(file).mtimeMs;
    const rerun = adoptClient("opencode", options);
    assert.equal(rerun.wrote, false);
    assert.equal(rerun.files.length, 0);
    assert.equal(backupCount(root), backupsBefore);
    assert.equal(fs.statSync(file).mtimeMs, mtime);
    const rerunByName = new Map(rerun.servers.map((server) => [server.name, server]));
    assert.equal(rerunByName.get("local1").action, "already-adopted");
    assert.equal(rerunByName.get("remote1").action, "already-adopted");
  });
});

test("OpenCode v2 adapter reads and rewrites mcp.servers entries and preserves mcp timeout", async () => {
  await withRoot(async ({ proj, options }) => {
    const file = path.join(proj, "opencode.json");
    const original = {
      theme: "dark",
      mcp: {
        timeout: 30,
        servers: {
          v2local: {
            type: "local",
            command: ["node", "v2.js"],
            environment: { TOKEN: "{env:IGNORED}" },
            cwd: "sub",
            enabled: false,
          },
          v2remote: {
            type: "remote",
            url: "https://v2.example.test/mcp",
            oauth: false,
            headers: { Authorization: "Bearer {env:API_KEY}" },
          },
        },
      },
    };
    writeClient(file, original);
    const report = adoptClient("opencode", options);
    assert.equal(report.wrote, true);
    const canonical = readCanonical(options.canonicalConfig);
    assert.deepEqual(canonical.servers.v2local.command, ["node", "v2.js"]);
    assert.equal(canonical.servers.v2local.cwd, path.join(proj, "sub"));
    assert.equal(canonical.servers.v2local.env.TOKEN, "{env:IGNORED}");
    assert.equal(canonical.servers.v2local.enabled, false);
    assert.equal(canonical.servers.v2remote.type, "remote");
    assert.equal(canonical.servers.v2remote.headers.Authorization, "Bearer {env:API_KEY}");
    const rewritten = readClient(file);
    assert.equal(rewritten.theme, "dark");
    assert.equal(rewritten.mcp.timeout, 30);
    assert.deepEqual(rewritten.mcp.servers.v2local, {
      type: "local",
      command: ["mcp-valet", "shim", "v2local"],
      enabled: false,
    });
    assert.deepEqual(rewritten.mcp.servers.v2remote, {
      type: "local",
      command: ["mcp-valet", "shim", "v2remote"],
    });
    const rerun = adoptClient("opencode", options);
    assert.equal(rerun.wrote, false);
  });
});

test("OpenCode OAuth remote entries are adopted with OAuth config while oauth:false stays header-only", async () => {
  await withRoot(async ({ proj, options }) => {
    const file = path.join(proj, "opencode.json");
    const original = {
      mcp: {
        servers: {
          plain: {
            type: "remote",
            url: "https://plain.example.test/mcp",
            oauth: false,
            headers: { Authorization: "Bearer {env:TOKEN}" },
          },
          oauthRemote: {
            type: "remote",
            url: "https://oauth.example.test/mcp",
            oauth: {
              client_id: "{env:CLIENT_ID}",
              client_secret: "{env:CLIENT_SECRET}",
              scope: "read",
              callback_port: 19876,
              redirect_uri: "http://127.0.0.1:19876/callback",
              auth_server_metadata_url:
                "https://auth.example.test/.well-known/openid-configuration",
            },
          },
          defaultOauth: {
            type: "remote",
            url: "https://default-oauth.example.test/mcp",
          },
          aliasOauth: {
            type: "remote",
            url: "https://alias-oauth.example.test/mcp",
            oauth: { clientId: "{env:ALIAS_ID}", future_field: true },
          },
        },
      },
    };
    writeClient(file, original);
    const report = adoptClient("opencode", options);
    const byName = new Map(report.servers.map((server) => [server.name, server]));
    assert.equal(byName.get("plain").action, "add");
    assert.equal(byName.get("oauthRemote").action, "add");
    assert.equal(byName.get("defaultOauth").action, "add");
    assert.equal(byName.get("aliasOauth").action, "add");
    assert.ok(
      report.warnings.some((warning) => warning.includes("future_field")),
      "unknown oauth fields are reported as warnings",
    );
    const canonical = readCanonical(options.canonicalConfig).servers;
    assert.equal(canonical.plain.type, "remote");
    assert.equal(canonical.plain.oauth, undefined);
    assert.equal(canonical.plain.headers.Authorization, "Bearer {env:TOKEN}");
    assert.deepEqual(canonical.oauthRemote.oauth, {
      client_id: "{env:CLIENT_ID}",
      client_secret: "{env:CLIENT_SECRET}",
      scope: "read",
      callback_port: 19876,
      redirect_uri: "http://127.0.0.1:19876/callback",
      auth_server_metadata_url: "https://auth.example.test/.well-known/openid-configuration",
    });
    assert.deepEqual(canonical.defaultOauth.oauth, {});
    assert.deepEqual(canonical.aliasOauth.oauth, { client_id: "{env:ALIAS_ID}" });
    const rewritten = readClient(file);
    for (const name of ["plain", "oauthRemote", "defaultOauth", "aliasOauth"]) {
      assert.deepEqual(rewritten.mcp.servers[name], {
        type: "local",
        command: ["mcp-valet", "shim", name],
      });
    }
  });
});

test("OAuth config conflicting with static Authorization header is reported malformed and unchanged", async () => {
  await withRoot(async ({ proj, options }) => {
    const file = path.join(proj, "opencode.json");
    const entry = {
      type: "remote",
      url: "https://conflict.example.test/mcp",
      headers: { Authorization: "Bearer token" },
      oauth: {},
    };
    writeClient(file, { mcp: { servers: { conflict: entry } } });
    const report = adoptClient("opencode", options);
    assert.equal(report.servers[0].action, "malformed");
    assert.deepEqual(readClient(file).mcp.servers.conflict, entry);
  });
});

test("non-OpenCode adapters leave OAuth remote entries unsupported", async () => {
  await withRoot(async ({ proj, options }) => {
    const file = writeClient(path.join(proj, ".cursor", "mcp.json"), {
      mcpServers: {
        curoauth: {
          url: "https://oauth.example.test/mcp",
          oauth: { client_id: "id" },
        },
      },
    });
    const report = adoptClient("cursor", options);
    assert.equal(report.servers[0].action, "unsupported");
    assert.equal(readClient(file).mcpServers.curoauth.oauth.client_id, "id");
  });
});

test("Claude Code, Cursor, and VS Code adapters map commands, args, env, cwd, remotes, and unsupported SSE", async () => {
  await withRoot(async ({ proj, options }) => {
    const claude = writeClient(path.join(proj, ".mcp.json"), {
      mcpServers: {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder fixture
        clocal: { command: "node", args: ["srv.js"], env: { A: "${FOO}" }, cwd: "." },
        cremote: { url: "https://claude.example.test/mcp", headers: { X: "{env:Y}" } },
      },
    });
    const cursor = writeClient(path.join(proj, ".cursor", "mcp.json"), {
      mcpServers: {
        curlocal: { command: "node", args: ["cursor.js"], env: {}, cwd: "work" },
        curremote: { type: "http", url: "https://cursor.example.test/mcp", headers: {} },
      },
    });
    const vscode = writeClient(path.join(proj, ".vscode", "mcp.json"), {
      servers: {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder fixture
        vlocal: { type: "stdio", command: "node", args: ["vs.js"], env: { VS: "${VS}" }, cwd: "." },
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder fixture
        vhttp: { type: "http", url: "https://vs.example.test/mcp", headers: { H: "${H}" } },
        vsse: { type: "sse", url: "https://vs.example.test/sse" },
      },
    });
    const r1 = adoptClient("claude-code", options);
    assert.equal(r1.wrote, true);
    const r2 = adoptClient("cursor", options);
    assert.equal(r2.wrote, true);
    const r3 = adoptClient("vscode", options);
    assert.equal(r3.wrote, true);
    assert.ok(r3.servers.find((server) => server.name === "vsse").action === "unsupported");
    const canonical = readCanonical(options.canonicalConfig).servers;
    assert.deepEqual(canonical.clocal.command, ["node", "srv.js"]);
    assert.equal(canonical.clocal.cwd, proj);
    assert.equal(canonical.clocal.env.A, "{env:FOO}");
    assert.equal(canonical.cremote.type, "remote");
    assert.deepEqual(canonical.curlocal.command, ["node", "cursor.js"]);
    assert.equal(canonical.curlocal.cwd, path.join(proj, ".cursor", "work"));
    assert.equal(canonical.curremote.type, "remote");
    assert.deepEqual(canonical.vlocal.command, ["node", "vs.js"]);
    assert.equal(canonical.vlocal.cwd, path.join(proj, ".vscode"));
    assert.equal(canonical.vhttp.type, "remote");
    assert.equal(canonical.vhttp.headers.H, "{env:H}");
    assert.equal(canonical.vsse, undefined);

    assert.deepEqual(readClient(claude).mcpServers.clocal, {
      command: "mcp-valet",
      args: ["shim", "clocal"],
    });
    assert.deepEqual(readClient(claude).mcpServers.cremote, {
      command: "mcp-valet",
      args: ["shim", "cremote"],
    });
    assert.deepEqual(readClient(cursor).mcpServers.curlocal, {
      command: "mcp-valet",
      args: ["shim", "curlocal"],
    });
    assert.deepEqual(readClient(vscode).servers.vlocal, {
      type: "stdio",
      command: "mcp-valet",
      args: ["shim", "vlocal"],
    });
    assert.deepEqual(readClient(vscode).servers.vhttp, {
      type: "stdio",
      command: "mcp-valet",
      args: ["shim", "vhttp"],
    });
    assert.deepEqual(readClient(vscode).servers.vsse, {
      type: "sse",
      url: "https://vs.example.test/sse",
    });
  });
});

test("unsupported placeholder syntax is reported and left unexpanded", async () => {
  await withRoot(async ({ proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: {
        alpha: {
          type: "local",
          command: ["node", "a.js"],
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder fixture
          env: { BAD: "${FOO:-default}", ALSO: "$PLAIN" },
        },
      },
    });
    const report = adoptClient("opencode", options);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder assertion
    assert.ok(report.warnings.some((warning) => warning.includes("${FOO:-default}")));
    assert.ok(report.warnings.some((warning) => warning.includes("$PLAIN")));
    const canonical = readCanonical(options.canonicalConfig).servers.alpha;
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder assertion
    assert.equal(canonical.env.BAD, "${FOO:-default}");
    assert.equal(canonical.env.ALSO, "$PLAIN");
    assert.ok(exists(file));
  });
});

test("dry-run and adopt never execute discovered upstream commands", async () => {
  await withRoot(async ({ proj, options }) => {
    const marker = path.join(proj, "executed.marker");
    const script = path.join(proj, "touch-marker.mjs");
    writeFilePrivate(
      script,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
    );
    writeClient(path.join(proj, "opencode.json"), {
      mcp: {
        marker: { type: "local", command: [process.execPath, script] },
      },
    });
    planAdopt("opencode", options);
    assert.equal(exists(marker), false);
    const report = adoptClient("opencode", options);
    assert.equal(report.wrote, true);
    assert.equal(exists(marker), false);
  });
});

test("exact scoped shim stubs are recognized and mismatched or cyclic shim references are rejected unchanged", async () => {
  await withRoot(async ({ proj, options }) => {
    const file = path.join(proj, "opencode.json");
    const original = {
      mcp: {
        alpha: { type: "local", command: ["mcp-valet", "shim", "beta"] },
        beta: { type: "local", command: ["mcp-valet", "shim", "alpha"] },
        gamma: { type: "local", command: ["mcp-valet", "shim", "gamma"] },
        delta: { type: "local", command: ["mcp-valet", "shim"] },
        abs: { type: "local", command: ["/usr/local/bin/mcp-valet", "shim", "abs"] },
      },
    };
    writeClient(file, original);
    const before = fs.readFileSync(file, "utf8");
    const report = adoptClient("opencode", options);
    assert.equal(report.wrote, false);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(exists(options.canonicalConfig), false);
    const byName = new Map(report.servers.map((server) => [server.name, server]));
    assert.equal(byName.get("alpha").action, "invalid-shim");
    assert.equal(byName.get("beta").action, "invalid-shim");
    assert.equal(byName.get("gamma").action, "already-adopted");
    assert.equal(byName.get("delta").action, "invalid-shim");
    assert.equal(byName.get("abs").action, "invalid-shim");
  });
});

test("backup failure aborts before any config write", async () => {
  await withRoot(async ({ root, proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: { alpha: { type: "local", command: ["node", "a.js"] } },
    });
    const before = fs.readFileSync(file, "utf8");
    fs.mkdirSync(path.join(root, "state"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(root, "state", "backups"), "blocker", { mode: 0o600 });
    assert.throws(
      () => adoptClient("opencode", options),
      (error) => /backups/.test(error.message),
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(exists(options.canonicalConfig), false);
    assert.equal(exists(path.join(root, "state", "write-journal.json")), false);
  });
});

test("write failure rollback removes newly created canonical config and restores clients", async () => {
  await withRoot(async ({ root, proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: { alpha: { type: "local", command: ["node", "a.js"] } },
    });
    const before = fs.readFileSync(file, "utf8");
    process.env.MCP_VALET_TEST_FAIL_AFTER_RENAME = "1";
    try {
      assert.throws(() => adoptClient("opencode", options), /injected write failure/);
    } finally {
      delete process.env.MCP_VALET_TEST_FAIL_AFTER_RENAME;
    }
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(exists(options.canonicalConfig), false);
    assert.equal(exists(path.join(root, "state", "write-journal.json")), false);
    const leftovers = fs.readdirSync(proj).filter((name) => name.includes("valet-tmp"));
    assert.deepEqual(leftovers, []);
  });
});

test("crash after canonical rename is rolled forward by the next adopt or sync and doctor reports the journal", async () => {
  await withRoot(async ({ root, env, proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: { alpha: { type: "local", command: ["node", "a.js"] } },
    });
    const before = fs.readFileSync(file, "utf8");
    const crashed = runCliSync(
      { ...env, MCP_VALET_TEST_CRASH_AFTER_RENAME: "1" },
      ["adopt", "--client", "opencode", "--json"],
      { cwd: proj },
    );
    assert.equal(crashed.status, 86);
    const journal = path.join(root, "state", "write-journal.json");
    assert.equal(exists(journal), true);
    assert.equal(exists(options.canonicalConfig), true);
    assert.equal(fs.readFileSync(file, "utf8"), before);

    const doctor = runCliSync(env, ["doctor", "--json"], { cwd: proj });
    assert.equal(doctor.status, 1);
    const doctorJson = JSON.parse(doctor.stdout);
    const check = doctorJson.checks.find((item) => item.name === "write-journal");
    assert.equal(check.ok, false);
    assert.match(check.message, /write-journal\.json/);

    const recovered = runCliSync(env, ["adopt", "--client", "opencode", "--json"], { cwd: proj });
    assert.equal(recovered.status, 0, recovered.stderr);
    const report = JSON.parse(recovered.stdout);
    assert.equal(report.recoveredJournal, true);
    assert.equal(exists(journal), false);
    assert.deepEqual(readClient(file).mcp.alpha, {
      type: "local",
      command: ["mcp-valet", "shim", "alpha"],
    });
    const canonical = readCanonical(options.canonicalConfig);
    assert.deepEqual(canonical.servers.alpha.command, ["node", "a.js"]);
  });
});

test("crash between multiple client writes rolls forward all remaining clients", async () => {
  await withRoot(async ({ root, env, proj }) => {
    const opencodeFile = writeClient(path.join(proj, "opencode.json"), {
      mcp: { one: { type: "local", command: ["node", "one.js"] } },
    });
    const claudeFile = writeClient(path.join(proj, ".mcp.json"), {
      mcpServers: { two: { command: "node", args: ["two.js"] } },
    });
    const crashed = runCliSync(
      { ...env, MCP_VALET_TEST_CRASH_AFTER_RENAME: "2" },
      ["sync", "--json"],
      { cwd: proj },
    );
    assert.equal(crashed.status, 86);
    assert.equal(exists(path.join(root, "state", "write-journal.json")), true);
    const recovered = runCliSync(env, ["sync", "--json"], { cwd: proj });
    assert.equal(recovered.status, 0, recovered.stderr);
    const report = JSON.parse(recovered.stdout);
    assert.equal(report.recoveredJournal, true);
    assert.deepEqual(readClient(opencodeFile).mcp.one.command, ["mcp-valet", "shim", "one"]);
    assert.deepEqual(readClient(claudeFile).mcpServers.two, {
      command: "mcp-valet",
      args: ["shim", "two"],
    });
    const canonical = readCanonical(path.join(root, "config.jsonc"));
    assert.ok(canonical.servers.one);
    assert.ok(canonical.servers.two);
  });
});

test("symlinked client config stays a symlink and hardlinked or dangling targets are rejected", async () => {
  await withRoot(async ({ root, proj, options }) => {
    const realDir = path.join(root, "real");
    fs.mkdirSync(realDir, { mode: 0o700 });
    const realFile = writeFilePrivate(
      path.join(realDir, "opencode.json"),
      JSON.stringify({ mcp: { linked: { type: "local", command: ["node", "l.js"] } } }, null, 2),
    );
    const link = path.join(proj, "opencode.json");
    fs.symlinkSync(realFile, link);
    const report = adoptClient("opencode", options);
    assert.equal(report.wrote, true);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(readClient(realFile).mcp.linked, {
      type: "local",
      command: ["mcp-valet", "shim", "linked"],
    });
    assert.ok(report.backups.some((backup) => path.basename(backup).startsWith("opencode.json.")));
  });

  await withRoot(async ({ root, proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: { hard: { type: "local", command: ["node", "h.js"] } },
    });
    const other = path.join(root, "other.json");
    fs.linkSync(file, other);
    const before = fs.readFileSync(file, "utf8");
    assert.throws(
      () => adoptClient("opencode", options),
      (error) => error.code === "MCP_CONFIG" && /hardlinked/.test(error.message),
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(exists(options.canonicalConfig), false);
  });

  await withRoot(async ({ proj, options }) => {
    const link = path.join(proj, "opencode.json");
    fs.symlinkSync(path.join(proj, "missing.json"), link);
    assert.throws(
      () => adoptClient("opencode", options),
      (error) => error.code === "MCP_CONFIG" && /unresolvable symlink/.test(error.message),
    );
  });
});

test("sync imports new servers, dedupes identical definitions, and aborts on conflicts", async () => {
  await withRoot(async ({ proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: { alpha: { type: "local", command: ["node", "a.js"], cwd: "." } },
    });
    adoptClient("opencode", options);

    // Add a brand-new server and an identical non-stub definition for an existing server.
    const next = readClient(file);
    next.mcp.beta = { type: "local", command: ["node", "b.js"] };
    next.mcp.alpha = { type: "local", command: ["node", "a.js"], cwd: "." };
    writeClient(file, next);
    const report = syncClients(options);
    assert.equal(report.wrote, true);
    const byName = new Map(report.servers.map((server) => [server.name, server]));
    assert.equal(byName.get("beta").action, "add");
    assert.equal(byName.get("alpha").action, "unchanged");
    const canonical = readCanonical(options.canonicalConfig);
    assert.ok(canonical.servers.alpha);
    assert.ok(canonical.servers.beta);
    const rewritten = readClient(file);
    assert.deepEqual(rewritten.mcp.beta, {
      type: "local",
      command: ["mcp-valet", "shim", "beta"],
    });
    assert.deepEqual(rewritten.mcp.alpha, {
      type: "local",
      command: ["mcp-valet", "shim", "alpha"],
    });
    const canonicalAfterFirstSync = fs.readFileSync(options.canonicalConfig, "utf8");

    // Idempotent rerun.
    const rerun = syncClients(options);
    assert.equal(rerun.wrote, false);
    assert.equal(fs.readFileSync(options.canonicalConfig, "utf8"), canonicalAfterFirstSync);
    assert.equal(rerun.files.length, 0);

    // Conflict with changed definition aborts before writes.
    const conflicting = readClient(file);
    conflicting.mcp.conflict = { type: "local", command: ["node", "first.js"] };
    writeClient(file, conflicting);
    syncClients(options);
    const conflictingAgain = readClient(file);
    conflictingAgain.mcp.conflict = { type: "local", command: ["node", "changed.js"] };
    writeClient(file, conflictingAgain);
    const canonicalSnapshot = fs.readFileSync(options.canonicalConfig, "utf8");
    const clientSnapshot = fs.readFileSync(file, "utf8");
    assert.throws(
      () => syncClients(options),
      (error) => error.code === "MCP_CONFLICT" && /conflict/.test(error.message),
    );
    assert.equal(fs.readFileSync(options.canonicalConfig, "utf8"), canonicalSnapshot);
    assert.equal(fs.readFileSync(file, "utf8"), clientSnapshot);
  });
});

test("onboarding lock serializes transactions and stale lock with dead owner is recovered", async () => {
  await withRoot(async ({ proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: { alpha: { type: "local", command: ["node", "a.js"] } },
    });
    const before = fs.readFileSync(file, "utf8");
    const lock = acquireExclusiveLock(onboardingLockPath());
    assert.ok(lock);
    try {
      assert.throws(
        () => adoptClient("opencode", options),
        (error) => error.code === "MCP_ONBOARDING_BUSY",
      );
      assert.equal(fs.readFileSync(file, "utf8"), before);
      assert.equal(exists(options.canonicalConfig), false);
    } finally {
      lock.release();
    }
    // Stale lock with a dead pid is removed and the transaction proceeds.
    fs.writeFileSync(
      onboardingLockPath(),
      JSON.stringify({ pid: 99999999, startedAt: "Mon Jan 1 00:00:00 2001" }),
      { mode: 0o600 },
    );
    const report = adoptClient("opencode", options);
    assert.equal(report.wrote, true);
    assert.equal(exists(onboardingLockPath()), false);
  });
});

test("backup retention keeps the latest 10 per target and prunes older backups", async () => {
  await withRoot(async ({ root, proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: { seed: { type: "local", command: ["node", "seed.js"] } },
    });
    adoptClient("opencode", options);
    for (let i = 0; i < 12; i += 1) {
      const current = readClient(file);
      current.mcp[`s${i}`] = { type: "local", command: ["node", `s${i}.js`] };
      writeClient(file, current);
      const report = syncClients(options);
      assert.equal(report.wrote, true);
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    const dir = path.join(root, "state", "backups");
    const files = fs.readdirSync(dir).filter((name) => name.endsWith(".bak"));
    const configBackups = files.filter((name) => name.startsWith("config.jsonc."));
    const clientBackups = files.filter((name) => name.startsWith("opencode.json."));
    assert.equal(configBackups.length, 10);
    assert.equal(clientBackups.length, 10);
    for (const name of files) {
      assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600);
    }
    const sorted = clientBackups
      .map((name) => {
        const parts = name.split(".");
        return {
          name,
          stamp: Number(parts[parts.length - 3]),
          counter: Number(parts[parts.length - 2]),
        };
      })
      .sort((a, b) => (a.stamp !== b.stamp ? a.stamp - b.stamp : a.counter - b.counter));
    assert.equal(sorted.length, 10);
    const allStamps = sorted.map((item) => item.stamp);
    assert.deepEqual(
      allStamps,
      [...allStamps].sort((a, b) => a - b),
    );
  });
});

test("malformed client files are reported and valid entries in other files still adopt", async () => {
  await withRoot(async ({ proj, options }) => {
    const bad = path.join(proj, "opencode.json");
    fs.writeFileSync(bad, "{ not valid", { mode: 0o600 });
    const good = writeClient(path.join(proj, ".mcp.json"), {
      mcpServers: { good: { command: "node", args: ["good.js"] } },
    });
    const report = syncClients(options);
    assert.ok(
      report.servers.some((server) => server.file === bad && server.action === "malformed"),
    );
    assert.ok(report.servers.some((server) => server.name === "good" && server.action === "add"));
    assert.equal(fs.readFileSync(bad, "utf8"), "{ not valid");
    assert.deepEqual(readClient(good).mcpServers.good, {
      command: "mcp-valet",
      args: ["shim", "good"],
    });
  });
});

test("adopted server still runs from canonical config after client config is deleted", async () => {
  await withRoot(async ({ root, env, proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: {
        adopted: {
          type: "local",
          command: [process.execPath, path.join(proj, "..", "fixture.mjs")],
          env: { MOCK_NAME: "adopted" },
        },
      },
    });
    // Use the real mock server path under the project to verify canonical path absolutization.
    const original = readClient(file);
    original.mcp.adopted.command = [
      process.execPath,
      new URL("./fixtures/mock-mcp.mjs", import.meta.url).pathname,
    ];
    writeClient(file, original);
    adoptClient("opencode", options);
    fs.rmSync(file);
    assert.equal(exists(file), false);
    const daemon = startDaemonProcess(env);
    const shim = spawnShim(env, ["adopted"]);
    try {
      await daemon.waitForReady();
      await shim.initialize();
      const list = await shim.list();
      assert.ok(list.tools.some((tool) => tool.name === "echo"));
      const result = await shim.call("echo", { text: "from-canonical" });
      assert.equal(result.content[0].text, "from-canonical");
    } finally {
      await shim.close();
      await daemon.child.kill("SIGTERM");
      await waitFor(() => daemon.child.exitCode !== null, { timeout: 4000 }).catch(() =>
        daemon.child.kill("SIGKILL"),
      );
    }
    void root;
  });
});

test("doctor checks symlink/hardlink targets, onboarding lock owner, and backup retention", async () => {
  await withRoot(async ({ root, options }) => {
    const real = writeFilePrivate(
      path.join(root, "real-config.jsonc"),
      JSON.stringify({ servers: {} }),
    );
    fs.symlinkSync(real, options.canonicalConfig);
    let checks = localDoctorChecks();
    let targetCheck = checks.find((check) => check.name.startsWith("config-target:"));
    assert.equal(targetCheck.ok, true);
    assert.match(targetCheck.message, /symlink/);
    checks = localDoctorChecks();
    assert.equal(checks.find((check) => check.name === "onboarding-lock").ok, true);

    // Hardlink the symlink target so nlink > 1.
    fs.linkSync(real, path.join(root, "second-link.jsonc"));
    checks = localDoctorChecks();
    targetCheck = checks.find((check) => check.name.startsWith("config-target:"));
    assert.equal(targetCheck.ok, false);
    assert.match(targetCheck.message, /hardlinked/);

    // Live onboarding lock is flagged; stale dead-owner lock is reported recoverable.
    const lock = acquireExclusiveLock(onboardingLockPath());
    assert.ok(lock);
    try {
      checks = localDoctorChecks();
      const lockCheck = checks.find((check) => check.name === "onboarding-lock");
      assert.equal(lockCheck.ok, false);
      assert.match(lockCheck.message, /live onboarding lock/);
    } finally {
      lock.release();
    }
    writeFilePrivate(
      onboardingLockPath(),
      JSON.stringify({ pid: 99999992, startedAt: "Mon Jan 01 00:00:00 2001" }),
    );
    checks = localDoctorChecks();
    const staleLock = checks.find((check) => check.name === "onboarding-lock");
    assert.equal(staleLock.ok, true);
    assert.match(staleLock.message, /stale onboarding lock/);

    // Backup retention > 10 for one target is flagged.
    const backups = path.join(root, "state", "backups");
    fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
    fs.chmodSync(backups, 0o700);
    for (let i = 0; i < 11; i += 1) {
      writeFilePrivate(
        path.join(backups, `opencode.json.2026122112345${String(i).padStart(2, "0")}.0.bak`),
        `backup-${i}`,
      );
    }
    checks = localDoctorChecks();
    const backupCheck = checks.find((check) => check.name === "backups");
    assert.equal(backupCheck.ok, false);
    assert.match(backupCheck.message, /retention exceeded/);
  });
});

test("canonical config symlink is preserved and target updated; non-regular targets are rejected", async () => {
  await withRoot(async ({ root, proj, options }) => {
    const real = writeFilePrivate(
      path.join(root, "real-config.jsonc"),
      JSON.stringify({ servers: {} }),
    );
    fs.symlinkSync(real, options.canonicalConfig);
    writeClient(path.join(proj, "opencode.json"), {
      mcp: { linked: { type: "local", command: ["node", "l.js"] } },
    });
    const report = adoptClient("opencode", options);
    assert.equal(report.wrote, true);
    assert.equal(fs.lstatSync(options.canonicalConfig).isSymbolicLink(), true);
    assert.equal(readClient(options.canonicalConfig).servers.linked.type, "local");
    assert.equal(readCanonical(real).servers.linked.type, "local");
    assert.ok(report.backups.some((backup) => backup.includes("real-config.jsonc.")));
  });

  await withRoot(async ({ proj, options }) => {
    fs.mkdirSync(path.join(proj, "opencode.json"), { mode: 0o700 });
    assert.throws(
      () => adoptClient("opencode", options),
      (error) => error.code === "MCP_CONFIG" && /not a regular file/.test(error.message),
    );
    assert.equal(exists(options.canonicalConfig), false);
  });
});

test("two concurrent sync processes abort cleanly while lock is held, then one retry adopts both servers", async () => {
  await withRoot(async ({ env, proj, options }) => {
    const opencodeFile = writeClient(path.join(proj, "opencode.json"), {
      mcp: { one: { type: "local", command: ["node", "one.js"] } },
    });
    const claudeFile = writeClient(path.join(proj, ".mcp.json"), {
      mcpServers: { two: { command: "node", args: ["two.js"] } },
    });
    const opencodeBefore = fs.readFileSync(opencodeFile, "utf8");
    const claudeBefore = fs.readFileSync(claudeFile, "utf8");
    const lock = acquireExclusiveLock(onboardingLockPath());
    assert.ok(lock);
    let first;
    let second;
    try {
      first = spawnCli({ ...env, MCP_VALET_CONFIG: options.canonicalConfig }, ["sync", "--json"], {
        cwd: proj,
      });
      second = spawnCli({ ...env, MCP_VALET_CONFIG: options.canonicalConfig }, ["sync", "--json"], {
        cwd: proj,
      });
      const [r1, r2] = await Promise.all([first.wait(), second.wait()]);
      assert.notEqual(r1.code, 0);
      assert.notEqual(r2.code, 0);
      assert.match(r1.stderr, /MCP_ONBOARDING_BUSY/);
      assert.match(r2.stderr, /MCP_ONBOARDING_BUSY/);
      assert.equal(fs.readFileSync(opencodeFile, "utf8"), opencodeBefore);
      assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeBefore);
      assert.equal(exists(options.canonicalConfig), false);
    } finally {
      lock.release();
    }
    const retry = runCliSync(
      { ...env, MCP_VALET_CONFIG: options.canonicalConfig },
      ["sync", "--json"],
      { cwd: proj },
    );
    assert.equal(retry.status, 0, retry.stderr);
    const canonical = readCanonical(options.canonicalConfig);
    assert.ok(canonical.servers.one);
    assert.ok(canonical.servers.two);
    assert.deepEqual(readClient(opencodeFile).mcp.one.command, ["mcp-valet", "shim", "one"]);
    assert.deepEqual(readClient(claudeFile).mcpServers.two, {
      command: "mcp-valet",
      args: ["shim", "two"],
    });
  });
});

test("crash after the final rename leaves a journal-only state that next sync recovers", async () => {
  await withRoot(async ({ root, env, proj, options }) => {
    const opencodeFile = writeClient(path.join(proj, "opencode.json"), {
      mcp: { one: { type: "local", command: ["node", "one.js"] } },
    });
    const claudeFile = writeClient(path.join(proj, ".mcp.json"), {
      mcpServers: { two: { command: "node", args: ["two.js"] } },
    });
    const crashed = runCliSync(
      { ...env, MCP_VALET_CONFIG: options.canonicalConfig, MCP_VALET_TEST_CRASH_AFTER_RENAME: "3" },
      ["sync", "--json"],
      { cwd: proj },
    );
    assert.equal(crashed.status, 86);
    const journal = path.join(root, "state", "write-journal.json");
    assert.equal(exists(journal), true);
    assert.deepEqual(readClient(opencodeFile).mcp.one.command, ["mcp-valet", "shim", "one"]);
    assert.deepEqual(readClient(claudeFile).mcpServers.two, {
      command: "mcp-valet",
      args: ["shim", "two"],
    });
    const recovered = runCliSync(
      { ...env, MCP_VALET_CONFIG: options.canonicalConfig },
      ["sync", "--json"],
      { cwd: proj },
    );
    assert.equal(recovered.status, 0, recovered.stderr);
    const report = JSON.parse(recovered.stdout);
    assert.equal(report.recoveredJournal, true);
    assert.equal(exists(journal), false);
    assert.equal(report.wrote, false);
    assert.deepEqual(readClient(opencodeFile).mcp.one.command, ["mcp-valet", "shim", "one"]);
  });
});

test("relative client command paths are absolutized and sync ignores invalid/mismatched entries", async () => {
  await withRoot(async ({ proj, options }) => {
    writeClient(path.join(proj, "opencode.json"), {
      mcp: {
        rel: { type: "local", command: ["./bin/run-server"], cwd: "sub" },
        bad: { type: "local", command: ["mcp-valet", "shim", "other"] },
        "bad.name": { type: "local", command: ["node", "ignored.js"] },
      },
    });
    const report = syncClients(options);
    assert.equal(report.wrote, true);
    const canonical = readCanonical(options.canonicalConfig);
    assert.deepEqual(canonical.servers.rel.command, [path.join(proj, "bin", "run-server")]);
    assert.equal(canonical.servers.rel.cwd, path.join(proj, "sub"));
    assert.equal(canonical.servers.bad, undefined);
    assert.equal(canonical.servers["bad.name"], undefined);
    const client = readClient(path.join(proj, "opencode.json"));
    assert.deepEqual(client.mcp.rel, {
      type: "local",
      command: ["mcp-valet", "shim", "rel"],
    });
    assert.deepEqual(client.mcp.bad, {
      type: "local",
      command: ["mcp-valet", "shim", "other"],
    });
    assert.deepEqual(client.mcp["bad.name"], {
      type: "local",
      command: ["node", "ignored.js"],
    });
  });
});

test("crash after journal write before temp writes recovers without partial changes", async () => {
  await withRoot(async ({ root, env, proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: { alpha: { type: "local", command: ["node", "a.js"] } },
    });
    const before = fs.readFileSync(file, "utf8");
    const crashed = runCliSync(
      {
        ...env,
        MCP_VALET_CONFIG: options.canonicalConfig,
        MCP_VALET_TEST_CRASH_AFTER_JOURNAL: "1",
      },
      ["adopt", "--client", "opencode", "--json"],
      { cwd: proj },
    );
    assert.equal(crashed.status, 86);
    const journal = path.join(root, "state", "write-journal.json");
    assert.equal(exists(journal), true);
    assert.equal(exists(options.canonicalConfig), false);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    // doctor reports the interrupted journal before recovery.
    const doctor = runCliSync(env, ["doctor", "--json"], { cwd: proj });
    assert.equal(doctor.status, 1);
    assert.equal(
      JSON.parse(doctor.stdout).checks.find((check) => check.name === "write-journal").ok,
      false,
    );
    const recovered = runCliSync(
      { ...env, MCP_VALET_CONFIG: options.canonicalConfig },
      ["adopt", "--client", "opencode", "--json"],
      { cwd: proj },
    );
    assert.equal(recovered.status, 0, recovered.stderr);
    const report = JSON.parse(recovered.stdout);
    assert.equal(report.recoveredJournal, true);
    assert.equal(report.wrote, true);
    assert.equal(exists(journal), false);
    assert.ok(readCanonical(options.canonicalConfig).servers.alpha);
    assert.deepEqual(readClient(file).mcp.alpha.command, ["mcp-valet", "shim", "alpha"]);
  });
});

test("backup retention is tracked per resolved target for files sharing a basename", async () => {
  await withRoot(async ({ root, proj, options }) => {
    const projectFile = writeClient(path.join(proj, "opencode.json"), {
      mcp: { one: { type: "local", command: ["node", "one.js"] } },
    });
    const homeFile = writeClient(path.join(options.home, ".config", "opencode", "opencode.json"), {
      mcp: { two: { type: "local", command: ["node", "two.js"] } },
    });
    const adopt = adoptClient("opencode", options);
    assert.equal(adopt.wrote, true);
    const hashOf = (target) => crypto.createHash("sha256").update(target).digest("hex").slice(0, 8);
    const backupDir = path.join(root, "state", "backups");
    const countPrefix = (prefix) =>
      fs.readdirSync(backupDir).filter((name) => name.startsWith(prefix)).length;
    const projectPrefix = `opencode.json.${hashOf(projectFile)}.`;
    const homePrefix = `opencode.json.${hashOf(homeFile)}.`;
    assert.equal(countPrefix(projectPrefix), 1);
    assert.equal(countPrefix(homePrefix), 1);

    for (let i = 0; i < 11; i += 1) {
      const current = readClient(projectFile);
      current.mcp[`added${i}`] = { type: "local", command: ["node", `added${i}.js`] };
      writeClient(projectFile, current);
      syncClients(options);
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    assert.equal(countPrefix(projectPrefix), 10);
    assert.equal(countPrefix(homePrefix), 1);
  });
});

test("journal recovery refuses manual recovery when a renamed target no longer matches its new hash", async () => {
  await withRoot(async ({ root, env, proj, options }) => {
    const file = writeClient(path.join(proj, "opencode.json"), {
      mcp: { alpha: { type: "local", command: ["node", "a.js"] } },
    });
    const before = fs.readFileSync(file, "utf8");
    const crashed = runCliSync(
      { ...env, MCP_VALET_CONFIG: options.canonicalConfig, MCP_VALET_TEST_CRASH_AFTER_RENAME: "1" },
      ["adopt", "--client", "opencode", "--json"],
      { cwd: proj },
    );
    assert.equal(crashed.status, 86);
    const journal = path.join(root, "state", "write-journal.json");
    assert.equal(exists(journal), true);
    // External edit to the renamed canonical target after the crash.
    fs.writeFileSync(
      options.canonicalConfig,
      JSON.stringify(
        { servers: { tampered: { type: "local", command: ["node", "t.js"] } } },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    const attempt = runCliSync(
      { ...env, MCP_VALET_CONFIG: options.canonicalConfig },
      ["adopt", "--client", "opencode", "--json"],
      { cwd: proj },
    );
    assert.equal(attempt.status, 1);
    assert.match(attempt.stderr, /MCP_ONBOARDING_INTERRUPTED/);
    assert.match(attempt.stderr, /manual recovery/);
    assert.equal(exists(journal), true);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});
