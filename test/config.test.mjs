import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  expandEnvValue,
  expandedEnv,
  expandedHeaders,
  expandedOAuth,
  isLoopbackRedirectUri,
  isValidServerName,
  loadConfig,
  parseConfig,
  resolveCommand,
  resolveCwd,
  serverHash,
} from "../dist/config.js";
import { ConfigError, SecretRedactor } from "../dist/errors.js";
import { parseJsonc } from "../dist/jsonc.js";
import { cleanupRoot, ROOT, tempRoot } from "./helpers.mjs";

const baseLocal = { command: ["node", "server.js"] };

const expectCode = (fn, code = "MCP_CONFIG", pattern) => {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
};

test("jsonc strips comments and trailing commas string-aware", () => {
  const text = `{
    // line comment
    "servers": {
      /* block comment */
      "alpha": { "command": ["node", "s.js"], "env": { "A": "//not comment", "B": "/* also */" }, },
    },
  }`;
  const parsed = parseConfig(text);
  assert.equal(parsed.servers.alpha.type, "local");
  assert.deepEqual(parsed.servers.alpha.command, ["node", "s.js"]);
  assert.equal(parsed.servers.alpha.env.A, "//not comment");
  assert.equal(parsed.servers.alpha.env.B, "/* also */");
  assert.equal(parseJsonc('{"x":"a\\"b",}').x, 'a"b');
});

test("missing config loads as empty and malformed config fails MCP_CONFIG", () => {
  const root = tempRoot();
  try {
    const missing = loadConfig(path.join(root, "missing.jsonc"));
    assert.deepEqual(missing, { servers: {} });
    const bad = path.join(root, "bad.jsonc");
    fs.writeFileSync(bad, "{ not json");
    expectCode(() => loadConfig(bad), "MCP_CONFIG", /invalid config JSON/);
  } finally {
    cleanupRoot(root);
  }
});

test("config schema defaults, aliases, and strict unknown fields", () => {
  const parsed = parseConfig(
    JSON.stringify({
      servers: {
        local: { command: ["node", "a.js"], environment: { A: "1" } },
        remote: {
          url: "http://127.0.0.1:1234/mcp",
          headers: { Authorization: "Bearer {env:TOKEN}" },
        },
      },
    }),
  );
  const local = parsed.servers.local;
  assert.equal(local.type, "local");
  assert.equal(local.enabled, true);
  assert.equal(local.idleTimeoutMs, 300000);
  assert.equal(local.timeoutMs, 300000);
  assert.equal(local.initTimeoutMs, 60000);
  assert.equal(local.maxConcurrent, 4);
  assert.equal(local.maxQueued, 16);
  assert.equal(local.parkAfterFailures, 3);
  assert.equal(local.parkedRetryMs, 300000);
  assert.deepEqual(local.env, { A: "1" });
  assert.equal(local.cwd, "");
  const remote = parsed.servers.remote;
  assert.equal(remote.type, "remote");
  assert.equal(remote.transport, "http");
  assert.deepEqual(remote.headers, { Authorization: "Bearer {env:TOKEN}" });
});

test("config validation rejects every invalid field and range", () => {
  const cases = [
    [{ servers: [] }, /config\.servers must be an object/],
    [{ other: {} }, /unknown top-level field other/],
    [{ servers: { alpha: { command: ["node"], unknown: 1 } } }, /unknown field unknown/],
    [
      { servers: { alpha: { url: "https://x", command: ["node"] } } },
      /cannot set both command and url/,
    ],
    [{ servers: { alpha: { type: "weird", command: ["node"] } } }, /type must be local or remote/],
    [{ servers: { alpha: { type: "remote", command: ["node"] } } }, /unknown field command/],
    [{ servers: { alpha: { type: "local", url: "https://x" } } }, /unknown field url/],
    [{ servers: { alpha: {} } }, /needs non-empty command array/],
    [{ servers: { alpha: { command: [] } } }, /needs non-empty command array/],
    [{ servers: { alpha: { command: ["node", ""] } } }, /non-empty strings/],
    [{ servers: { alpha: { command: [1] } } }, /non-empty strings/],
    [{ servers: { alpha: { command: ["node"], cwd: 5 } } }, /cwd must be a non-empty string/],
    [{ servers: { alpha: { command: ["node"], env: { A: 1 } } } }, /env\.A must be a string/],
    [{ servers: { alpha: { command: ["node"], env: [] } } }, /env must be an object/],
    [
      { servers: { alpha: { command: ["node"], env: { A: "1" }, environment: { A: "2" } } } },
      /set only one of env or environment/,
    ],
    [{ servers: { alpha: { command: ["node"], enabled: "yes" } } }, /enabled must be a boolean/],
    [
      { servers: { alpha: { command: ["node"], idleTimeoutMs: -1 } } },
      /idleTimeoutMs must be an integer >= 0/,
    ],
    [
      { servers: { alpha: { command: ["node"], idleTimeoutMs: 1.5 } } },
      /idleTimeoutMs must be an integer >= 0/,
    ],
    [
      { servers: { alpha: { command: ["node"], timeoutMs: -1 } } },
      /timeoutMs must be an integer >= 0/,
    ],
    [
      { servers: { alpha: { command: ["node"], initTimeoutMs: 0 } } },
      /initTimeoutMs must be an integer >= 1/,
    ],
    [
      { servers: { alpha: { command: ["node"], initTimeoutMs: 1.2 } } },
      /initTimeoutMs must be an integer >= 1/,
    ],
    [
      { servers: { alpha: { command: ["node"], maxConcurrent: 0 } } },
      /maxConcurrent must be an integer >= 1/,
    ],
    [
      { servers: { alpha: { command: ["node"], maxQueued: -1 } } },
      /maxQueued must be an integer >= 0/,
    ],
    [
      { servers: { alpha: { command: ["node"], parkAfterFailures: -1 } } },
      /parkAfterFailures must be an integer >= 0/,
    ],
    [
      { servers: { alpha: { command: ["node"], parkedRetryMs: -1 } } },
      /parkedRetryMs must be an integer >= 0/,
    ],
    [{ servers: { alpha: { url: "ftp://example.test" } } }, /url must be http or https/],
    [{ servers: { alpha: { url: "not a url" } } }, /url is invalid/],
    [{ servers: { alpha: { url: "" } } }, /remote config needs url/],
    [
      { servers: { alpha: { url: "https://x", headers: { A: 1 } } } },
      /headers\.A must be a string/,
    ],
    [
      { servers: { alpha: { url: "https://x", transport: "websocket" } } },
      /transport must be http or sse/,
    ],
    [{ servers: { alpha: { url: "https://x", enabled: 1 } } }, /enabled must be a boolean/],
  ];
  for (const [value, pattern] of cases) {
    expectCode(() => parseConfig(JSON.stringify(value)), "MCP_CONFIG", pattern);
  }
  // transport sse is accepted by config parsing and fails at runtime transport creation.
  const sse = parseConfig(
    JSON.stringify({ servers: { alpha: { url: "https://x", transport: "sse" } } }),
  );
  assert.equal(sse.servers.alpha.transport, "sse");
});

test("server names reject leading dash/underscore, double underscores, and invalid chars", () => {
  for (const name of ["-bad", "_bad", "has__double", "has space", "dot.name", ""]) {
    assert.equal(isValidServerName(name), false, name);
    expectCode(
      () => parseConfig(JSON.stringify({ servers: { [name]: baseLocal } })),
      "MCP_CONFIG",
      /name must match/,
    );
  }
  for (const name of ["a", "A1", "alpha-beta_1"]) {
    assert.equal(isValidServerName(name), true, name);
  }
});

test("recursive mcp-valet shim commands are rejected", () => {
  for (const command of [
    ["mcp-valet", "shim"],
    ["mcp-valet", "shim", "alpha"],
    ["/usr/local/bin/mcp-valet", "shim", "alpha"],
    ["./bin/mcp-valet", "shim"],
  ]) {
    expectCode(
      () => parseConfig(JSON.stringify({ servers: { alpha: { command } } })),
      "MCP_CONFIG",
      /cannot resolve to mcp-valet shim/,
    );
  }
  // Unrelated commands are accepted.
  const ok = parseConfig(
    JSON.stringify({ servers: { alpha: { command: ["node", "mcp-valet-shim-helper.js"] } } }),
  );
  assert.equal(ok.servers.alpha.type, "local");
});

test("canonical hash is key-order stable and ignores env expansion", () => {
  const a = parseConfig(
    JSON.stringify({
      servers: {
        alpha: {
          command: ["node", "a.js"],
          env: { B: "2", A: "{env:SECRET}" },
          timeoutMs: 1000,
          initTimeoutMs: 500,
        },
      },
    }),
  ).servers.alpha;
  const b = parseConfig(
    JSON.stringify({
      servers: {
        alpha: {
          initTimeoutMs: 500,
          timeoutMs: 1000,
          env: { A: "{env:SECRET}", B: "2" },
          command: ["node", "a.js"],
        },
      },
    }),
  ).servers.alpha;
  assert.equal(serverHash(a), serverHash(b));
  const expanded = { ...a, env: { A: "resolved-secret-value", B: "2" } };
  assert.notEqual(serverHash(expanded), serverHash(a));
  const changed = { ...a, timeoutMs: 2000 };
  assert.notEqual(serverHash(changed), serverHash(a));
  const reordered = parseConfig(
    JSON.stringify({
      servers: {
        alpha: {
          url: "https://example.test/mcp",
          headers: { Z: "1", A: "2" },
          transport: "http",
        },
      },
    }),
  ).servers.alpha;
  const reordered2 = parseConfig(
    JSON.stringify({
      servers: {
        alpha: {
          transport: "http",
          headers: { A: "2", Z: "1" },
          url: "https://example.test/mcp",
        },
      },
    }),
  ).servers.alpha;
  assert.equal(serverHash(reordered), serverHash(reordered2));
});

test("env expansion is single-pass, only in env/headers, and missing vars fail MCP_CONFIG", () => {
  const env = { A: "value", B: "{env:A}", MISSING: undefined };
  assert.equal(expandEnvValue("pre-{env:A}-{env:B}-post", env), "pre-value-{env:A}-post");
  // Expansion is single-pass: A's value is not recursively expanded even if it looks like a placeholder.
  assert.equal(expandEnvValue("{env:B}", env), "{env:A}");
  assert.throws(
    () => expandEnvValue("{env:MISSING}", env),
    (error) =>
      error instanceof ConfigError && error.code === "MCP_CONFIG" && /MISSING/.test(error.message),
  );
  const parsed = parseConfig(
    JSON.stringify({
      servers: {
        local: {
          command: ["{env:A}"],
          cwd: "{env:A}",
          env: { X: "{env:A}", BAD: "{env:MISSING}" },
        },
        remote: { url: "https://example.test/{env:A}", headers: { X: "{env:A}" } },
      },
    }),
  );
  // command/cwd/url placeholders are not expanded by config helpers.
  assert.deepEqual(parsed.servers.local.command, ["{env:A}"]);
  assert.equal(
    resolveCwd(parsed.servers.local, "/tmp/c/config.jsonc"),
    path.resolve("/tmp/c", "{env:A}"),
  );
  assert.deepEqual(resolveCommand(parsed.servers.local, "/tmp/c/config.jsonc"), ["{env:A}"]);
  assert.deepEqual(expandedHeaders(parsed.servers.remote, env), { X: "value" });
  assert.throws(() => expandedEnv(parsed.servers.local, env), /MISSING/);
  const good = parseConfig(
    JSON.stringify({
      servers: { local: { command: ["node"], env: { X: "{env:A}", Y: "plain" } } },
    }),
  );
  assert.deepEqual(expandedEnv(good.servers.local, env), { X: "value", Y: "plain" });
});

test("secret redactor replaces longest values and tolerates empty", () => {
  const redactor = new SecretRedactor();
  redactor.add("");
  redactor.add("abc");
  redactor.add("abcdef");
  assert.equal(redactor.redact("token abcdef and abc"), "token [redacted] and [redacted]");
});

test("README documented config example parses", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const match = readme.match(/```jsonc config-example\n([\s\S]*?)```/);
  assert.ok(match, "README must include a ```jsonc config-example block");
  const parsed = parseConfig(match[1]);
  assert.ok(Object.keys(parsed.servers).length >= 2);
});

test("remote oauth config preserves placeholders and validates fields", () => {
  const parsed = parseConfig(
    JSON.stringify({
      servers: {
        remote: {
          url: "https://oauth.example.test/mcp",
          oauth: {
            client_id: "{env:CLIENT_ID}",
            client_secret: "{env:CLIENT_SECRET}",
            scope: "read write",
            callback_port: 19876,
            redirect_uri: "http://127.0.0.1:19876/callback",
            auth_server_metadata_url: "https://auth.example.test/.well-known/openid-configuration",
          },
        },
        auto: { url: "https://auto.example.test/mcp", oauth: {} },
      },
    }),
  );
  assert.deepEqual(parsed.servers.remote.oauth, {
    client_id: "{env:CLIENT_ID}",
    client_secret: "{env:CLIENT_SECRET}",
    scope: "read write",
    callback_port: 19876,
    redirect_uri: "http://127.0.0.1:19876/callback",
    auth_server_metadata_url: "https://auth.example.test/.well-known/openid-configuration",
  });
  assert.deepEqual(parsed.servers.auto.oauth, {});
  const expanded = expandedOAuth(parsed.servers.remote, {
    CLIENT_ID: "id-value",
    CLIENT_SECRET: "secret-value",
  });
  assert.equal(expanded.clientId, "id-value");
  assert.equal(expanded.clientSecret, "secret-value");
  assert.equal(expanded.callbackPort, 19876);
  const other = parseConfig(
    JSON.stringify({
      servers: { remote: { url: "https://example.test/mcp", timeoutMs: 5000, oauth: {} } },
    }),
  );
  const plain = parseConfig(
    JSON.stringify({ servers: { remote: { url: "https://example.test/mcp", timeoutMs: 5000 } } }),
  );
  assert.notEqual(serverHash(other.servers.remote), serverHash(plain.servers.remote));
  const cases = [
    [{ url: "https://x.test/mcp", oauth: "yes" }, /oauth must be an object/],
    [{ url: "https://x.test/mcp", oauth: { unknown: "x" } }, /unknown field unknown/],
    [
      { url: "https://x.test/mcp", oauth: { client_id: "" } },
      /client_id must be a non-empty string/,
    ],
    [
      { url: "https://x.test/mcp", oauth: { callback_port: 0 } },
      /callback_port must be an integer/,
    ],
    [
      { url: "https://x.test/mcp", oauth: { callback_port: 70000 } },
      /callback_port must be an integer/,
    ],
    [
      { url: "https://x.test/mcp", oauth: { callback_port: 1.5 } },
      /callback_port must be an integer/,
    ],
    [
      { url: "https://x.test/mcp", oauth: { redirect_uri: "https://x.test/cb" } },
      /non-loopback oauth.redirect_uri requires oauth.client_id/,
    ],
    [
      { url: "https://x.test/mcp", oauth: { redirect_uri: "http://example.test/cb" } },
      /redirect_uri must be a loopback http:\/\/ URL or an https:\/\/ URL/,
    ],
    [
      { url: "https://x.test/mcp", oauth: { auth_server_metadata_url: "http://x.test/meta" } },
      /auth_server_metadata_url must be an https:\/\/ URL/,
    ],
    [
      { url: "https://x.test/mcp", headers: { authorization: "Bearer x" }, oauth: {} },
      /cannot be combined with an Authorization header/,
    ],
  ];
  for (const [server, pattern] of cases) {
    expectCode(
      () => parseConfig(JSON.stringify({ servers: { remote: server } })),
      "MCP_CONFIG",
      pattern,
    );
  }
  assert.equal(isLoopbackRedirectUri("http://localhost:9000/callback"), true);
  assert.equal(isLoopbackRedirectUri("http://127.0.0.1/cb?x=1"), true);
  assert.equal(isLoopbackRedirectUri("http://127.0.0.1:1/cb#frag"), false);
  assert.equal(isLoopbackRedirectUri("http://[::1]:1/cb"), false);
  const preRegistered = parseConfig(
    JSON.stringify({
      servers: {
        remote: {
          url: "https://x.test/mcp",
          oauth: {
            client_id: "pre-id",
            redirect_uri: "https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl",
            callback_port: 19876,
          },
        },
      },
    }),
  );
  assert.equal(
    preRegistered.servers.remote.oauth?.redirect_uri,
    "https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl",
  );
});
