import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { main as cliMain } from "../dist/cli.js";
import { oauthBindingHash, parseConfig } from "../dist/config.js";
import { ValetError } from "../dist/errors.js";
import { localDoctorChecks } from "../dist/inspect.js";
import {
  _internal,
  assertOAuthUrl,
  discoverOAuth,
  loadOAuthState,
  OAuthClient,
  oauthLogin,
  oauthLogout,
  refreshOAuthTokens,
  saveOAuthState,
} from "../dist/oauth.js";
import { createUpstream, HttpUpstream } from "../dist/upstream.js";
import {
  CLI,
  cleanupRoot,
  daemonRequest,
  envForRoot,
  readJson,
  sleep,
  spawnShim,
  startDaemonProcess,
  tempRoot,
  writeConfig,
} from "./helpers.mjs";

const ipv4 = (...octets) => octets.join(".");

const baseOptions = {
  enabled: true,
  idleTimeoutMs: 300000,
  timeoutMs: 300000,
  initTimeoutMs: 60000,
  maxConcurrent: 1,
  maxQueued: 16,
  parkAfterFailures: 3,
  parkedRetryMs: 300000,
};

const remoteConfig = (url, oauth = {}) => ({
  type: "remote",
  url,
  headers: {},
  transport: "http",
  oauth,
  ...baseOptions,
});

const withState = async (fn) => {
  const root = tempRoot();
  const previousState = process.env.MCP_VALET_STATE_DIR;
  const previousConfig = process.env.MCP_VALET_CONFIG;
  process.env.MCP_VALET_STATE_DIR = path.join(root, "state");
  process.env.MCP_VALET_CONFIG = path.join(root, "config.jsonc");
  try {
    return await fn(root);
  } finally {
    if (previousState === undefined) delete process.env.MCP_VALET_STATE_DIR;
    else process.env.MCP_VALET_STATE_DIR = previousState;
    if (previousConfig === undefined) delete process.env.MCP_VALET_CONFIG;
    else process.env.MCP_VALET_CONFIG = previousConfig;
    cleanupRoot(root);
  }
};

const startOAuthFixture = async (options = {}) => {
  const state = {
    registrations: [],
    tokenRequests: [],
    mcpRequests: [],
    authRequests: [],
    accessToken: "access-1",
    refreshToken: "refresh-1",
    tokenCounter: 1,
    lastAuth: null,
    failRefresh: Boolean(options.failRefresh),
  };
  const json = (res, status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const server = http.createServer(async (req, res) => {
    res.on("error", () => {});
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    if (req.method === "POST" && url.pathname === "/mcp") {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        body = {};
      }
      state.mcpRequests.push({ headers: req.headers, body, auth: req.headers.authorization });
      const expected = `Bearer ${state.accessToken}`;
      if (req.headers.authorization !== expected) {
        if (options.probeStatus === 403 && req.headers.authorization === undefined) {
          res.writeHead(403, {
            "content-type": "text/html",
            "www-authenticate": `Bearer resource_metadata="${base}/.well-known/wrong-resource"`,
          });
          res.end("<h1>Access Denied</h1>");
          return;
        }
        const headers = { "content-type": "application/json" };
        if (!options.omitHeader) {
          headers["www-authenticate"] =
            `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="read-mcp"`;
        }
        res.writeHead(401, headers);
        res.end("unauthorized");
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (options.echoTokenOnCall && body.method === "tools/call") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`server echo ${req.headers.authorization}`);
        return;
      }
      const result =
        body.method === "initialize"
          ? {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1.0.0" },
            }
          : body.method === "tools/list"
            ? { tools: [{ name: "echo" }] }
            : { content: [{ type: "text", text: "ok" }] };
      json(res, 200, { jsonrpc: "2.0", id: body.id, result });
      return;
    }
    if (
      !options.omitResourceMetadata &&
      req.method === "GET" &&
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      json(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        scopes_supported: ["read-mcp", "write"],
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      json(res, 200, {
        issuer: options.issuer ?? base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: options.noRegistration ? undefined : `${base}/register`,
        code_challenge_methods_supported: ["S256"],
        ...(options.omitMethods
          ? {}
          : {
              token_endpoint_auth_methods_supported: options.supportedMethods ?? [
                "none",
                "client_secret_post",
              ],
            }),
        authorization_response_iss_parameter_supported: options.issSupported !== false,
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      json(res, 404, { error: "not found" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/register") {
      const body = JSON.parse(raw);
      state.registrations.push(body);
      const id = `dyn-${state.registrations.length}`;
      if (options.registrationRejectsRedirect) {
        json(res, 400, { error: "invalid_redirect_uri" });
        return;
      }
      json(res, 201, {
        client_id: id,
        redirect_uris: body.redirect_uris,
        token_endpoint_auth_method: body.token_endpoint_auth_method,
        ...(body.token_endpoint_auth_method === "client_secret_post" ||
        body.token_endpoint_auth_method === "client_secret_basic" ||
        options.registrationSecret
          ? { client_secret: "dcr-secret" }
          : {}),
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/authorize") {
      state.authRequests.push(Object.fromEntries(url.searchParams));
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("consent page");
      return;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const bodyParams = Object.fromEntries(new URLSearchParams(raw));
      const authorization = req.headers.authorization;
      const params = { ...bodyParams };
      let basicClientId;
      let basicClientSecret;
      if (typeof authorization === "string" && authorization.startsWith("Basic ")) {
        const decoded = Buffer.from(authorization.slice("Basic ".length), "base64").toString(
          "utf8",
        );
        const separator = decoded.indexOf(":");
        if (separator > 0) {
          const decode = (value) => decodeURIComponent(value.replace(/\+/g, "%20"));
          params.client_id = decode(decoded.slice(0, separator));
          params.client_secret = decode(decoded.slice(separator + 1));
          basicClientId = params.client_id;
          basicClientSecret = params.client_secret;
        }
      }
      state.tokenRequests.push({
        ...bodyParams,
        authorization,
        ...(basicClientId !== undefined ? { basicClientId, basicClientSecret } : {}),
      });
      if (options.tokenDelayMs) await sleep(options.tokenDelayMs);
      if (options.tokenErrorEcho) {
        json(res, 400, { error: `invalid_grant ${options.tokenErrorEcho}` });
        return;
      }
      if (params.grant_type === "authorization_code") {
        if (params.code !== "auth-code") {
          json(res, 400, { error: "invalid_grant" });
          return;
        }
        if (!state.lastAuth) {
          json(res, 400, { error: "invalid_request" });
          return;
        }
        const challenge = crypto
          .createHash("sha256")
          .update(params.code_verifier ?? "")
          .digest("base64url");
        if (
          challenge !== state.lastAuth.code_challenge ||
          params.redirect_uri !== state.lastAuth.redirect_uri ||
          params.client_id !== state.lastAuth.client_id ||
          params.resource !== state.lastAuth.resource
        ) {
          json(res, 400, { error: "invalid_grant" });
          return;
        }
      } else if (params.grant_type === "refresh_token") {
        if (
          state.failRefresh ||
          params.refresh_token !== state.refreshToken ||
          params.resource !== `${base}/mcp`
        ) {
          json(res, 400, { error: "invalid_grant" });
          return;
        }
      } else {
        json(res, 400, { error: "unsupported_grant_type" });
        return;
      }
      state.tokenCounter += 1;
      state.accessToken = `access-${state.tokenCounter}`;
      state.refreshToken = `refresh-${state.tokenCounter}`;
      json(res, 200, {
        access_token: state.accessToken,
        token_type: "Bearer",
        expires_in: 3600,
        ...(options.omitRefreshOnRefresh && params.grant_type === "refresh_token"
          ? {}
          : { refresh_token: state.refreshToken }),
        scope: params.scope ?? "read-mcp",
      });
      return;
    }
    json(res, 404, { error: "not found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  return {
    url: `${base}/mcp`,
    base,
    state,
    async completeAuthorization(authUrl, overrides = {}) {
      const parsed = new URL(authUrl);
      const params = Object.fromEntries(parsed.searchParams);
      state.lastAuth = params;
      state.authRequests.push(params);
      const redirect = new URL(params.redirect_uri);
      redirect.searchParams.set("code", overrides.code ?? "auth-code");
      const stateValue = overrides.state ?? params.state;
      if (stateValue !== undefined) redirect.searchParams.set("state", stateValue);
      const issuerValue =
        overrides.iss !== undefined
          ? overrides.iss
          : overrides.omitIss
            ? null
            : (options.issuer ?? base);
      if (issuerValue !== null) redirect.searchParams.set("iss", issuerValue);
      await sleep(10);
      await fetch(redirect.toString());
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
};

test("OAuth URL policy requires https public hosts and allows loopback only in tests", () => {
  assert.equal(
    assertOAuthUrl("https://auth.example.test/meta", "url").toString(),
    "https://auth.example.test/meta",
  );
  assert.equal(
    assertOAuthUrl("http://127.0.0.1:9999/mcp", "url", { allowInsecureLoopback: true }).toString(),
    "http://127.0.0.1:9999/mcp",
  );
  const rejected = [
    "http://auth.example.test/meta",
    "https://localhost/meta",
    "https://sub.localhost/meta",
    "https://127.0.0.1/meta",
    `https://${ipv4(10, 0, 0, 5)}/meta`,
    `https://${ipv4(192, 168, 1, 2)}/meta`,
    `https://${ipv4(169, 254, 169, 254)}/latest`,
    `https://${ipv4(172, 16, 0, 1)}/meta`,
    "https://[::1]/meta",
    "https://[fe80::1]/meta",
    "https://[fe81::1]/meta",
    "https://[febf::1]/meta",
    "https://[fc00::1]/meta",
    "https://[fd00::1]/meta",
    `https://[::ffff:${ipv4(127, 0, 0, 1)}]/meta`,
    "https://[::ffff:7f00:1]/meta",
    "https://[::7f00:1]/meta",
    "https://[64:ff9b::7f00:1]/meta",
    ["https://", "user", ":", "pass", "@auth.example.test/meta"].join(""),
    "https://auth.example.test/meta#frag",
  ];
  for (const url of rejected) {
    assert.throws(
      () => assertOAuthUrl(url, "url"),
      (error) => error instanceof ValetError && error.code === "MCP_CONFIG",
      url,
    );
  }
});

test("OAuth discovery uses resource metadata header and rejects issuer mismatch", async () => {
  const fixture = await startOAuthFixture();
  try {
    const config = remoteConfig(fixture.url, {});
    const discovered = await discoverOAuth(config, { allowInsecureLoopback: true });
    assert.equal(discovered.issuer, fixture.base);
    assert.equal(discovered.resource, `${fixture.base}/mcp`);
    assert.equal(discovered.scope, "read-mcp");
    assert.equal(discovered.authorizationEndpoint, `${fixture.base}/authorize`);
    assert.equal(discovered.tokenEndpoint, `${fixture.base}/token`);
    assert.equal(discovered.registrationEndpoint, `${fixture.base}/register`);
  } finally {
    await fixture.close();
  }
  const mismatch = await startOAuthFixture({ issuer: "https://issuer.example.test" });
  try {
    await assert.rejects(
      () => discoverOAuth(remoteConfig(mismatch.url, {}), { allowInsecureLoopback: true }),
      (error) => error instanceof ValetError && /issuer does not match/.test(error.message),
    );
  } finally {
    await mismatch.close();
  }
});

test("OAuth discovery falls back to well-known protected resource metadata", async () => {
  const fixture = await startOAuthFixture({ omitHeader: true });
  try {
    const discovered = await discoverOAuth(remoteConfig(fixture.url, {}), {
      allowInsecureLoopback: true,
    });
    assert.equal(discovered.issuer, fixture.base);
    assert.equal(discovered.resource, `${fixture.base}/mcp`);
  } finally {
    await fixture.close();
  }
});

test("OAuth discovery falls back to well-known metadata on an unauthenticated 403", async () => {
  const fixture = await startOAuthFixture({ probeStatus: 403 });
  try {
    const discovered = await discoverOAuth(remoteConfig(fixture.url, {}), {
      allowInsecureLoopback: true,
    });
    assert.equal(discovered.issuer, fixture.base);
    assert.equal(discovered.resource, `${fixture.base}/mcp`);
    assert.equal(discovered.scope, "read-mcp write");
  } finally {
    await fixture.close();
  }
  const missing = await startOAuthFixture({ probeStatus: 403, omitResourceMetadata: true });
  try {
    await assert.rejects(
      () => discoverOAuth(remoteConfig(missing.url, {}), { allowInsecureLoopback: true }),
      (error) =>
        error instanceof ValetError && /HTTP 403 before authentication/.test(error.message),
    );
  } finally {
    await missing.close();
  }
});

test("client_secret_basic form-encodes credentials in the Authorization header", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture({ supportedMethods: ["client_secret_basic"] });
    try {
      const config = remoteConfig(fixture.url, {
        client_id: "client id:+&%",
        client_secret: "sec ret:+/=&%",
      });
      await oauthLogin("encoded-basic", config, {
        allowInsecureLoopback: true,
        openBrowser: (url) => void fixture.completeAuthorization(url),
      });
      const request = fixture.state.tokenRequests[0];
      assert.equal(
        request.authorization,
        `Basic ${Buffer.from("client+id%3A%2B%26%25:sec+ret%3A%2B%2F%3D%26%25").toString("base64")}`,
      );
      assert.equal(request.client_id, undefined);
      assert.equal(request.client_secret, undefined);
      assert.equal(request.basicClientId, "client id:+&%");
      assert.equal(request.basicClientSecret, "sec ret:+/=&%");
    } finally {
      await fixture.close();
    }
  });
});

test("oauth login registers dynamically, validates PKCE, stores private tokens, and reuses registration", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture();
    try {
      const config = remoteConfig(fixture.url, {});
      let browserCalls = 0;
      const result = await oauthLogin("demo", config, {
        allowInsecureLoopback: true,
        openBrowser: (url) => {
          browserCalls += 1;
          const parsed = new URL(url);
          assert.equal(parsed.searchParams.get("response_type"), "code");
          assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
          assert.equal(parsed.searchParams.get("resource"), `${fixture.base}/mcp`);
          assert.equal(parsed.searchParams.get("scope"), "read-mcp");
          assert.equal(parsed.searchParams.get("client_id"), "dyn-1");
          void fixture.completeAuthorization(url);
        },
      });
      assert.equal(browserCalls, 1);
      assert.equal(fixture.state.registrations.length, 1);
      assert.equal(fixture.state.registrations[0].application_type, "native");
      assert.equal(fixture.state.registrations[0].token_endpoint_auth_method, "none");
      assert.deepEqual(fixture.state.registrations[0].grant_types, [
        "authorization_code",
        "refresh_token",
      ]);
      assert.equal(fixture.state.tokenRequests.length, 1);
      assert.equal(
        fixture.state.tokenRequests[0].redirect_uri.startsWith("http://127.0.0.1:"),
        true,
      );
      assert.ok(fixture.state.tokenRequests[0].code_verifier.length >= 43);
      assert.equal(result.server, "demo");
      assert.equal(result.issuer, fixture.base);
      assert.equal(result.expiresAt > Date.now(), true);
      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes("access-2"), false);
      assert.equal(serialized.includes("refresh-2"), false);
      const stateFile = path.join(process.env.MCP_VALET_STATE_DIR, "oauth", "demo.json");
      assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(stateFile)).mode & 0o777, 0o700);
      const stored = loadOAuthState("demo", config);
      assert.equal(stored.client.clientId, "dyn-1");
      assert.equal(stored.tokens.accessToken, "access-2");
      assert.equal(stored.tokens.refreshToken, "refresh-2");
      assert.equal(fs.readFileSync(stateFile, "utf8").includes("access-2"), true);

      let secondUrl;
      await oauthLogin("demo", config, {
        allowInsecureLoopback: true,
        openBrowser: (url) => {
          secondUrl = url;
          void fixture.completeAuthorization(url);
        },
      });
      assert.equal(
        fixture.state.registrations.length,
        1,
        "second login reuses stored registration",
      );
      assert.equal(new URL(secondUrl).searchParams.get("client_id"), "dyn-1");
      assert.equal(oauthLogout("demo"), true);
      assert.equal(fs.existsSync(stateFile), false);
      assert.equal(oauthLogout("demo"), false);
    } finally {
      await fixture.close();
    }
  });
});

test("oauth login uses pre-registered client with env secret and omits secret from state", async () => {
  await withState(async () => {
    const previous = process.env.TEST_OAUTH_SECRET;
    process.env.TEST_OAUTH_SECRET = "super-secret-value";
    const fixture = await startOAuthFixture();
    try {
      const config = remoteConfig(fixture.url, {
        client_id: "pre-id",
        client_secret: "{env:TEST_OAUTH_SECRET}",
        scope: "read-mcp",
      });
      await oauthLogin("pre", config, {
        allowInsecureLoopback: true,
        openBrowser: (url) => void fixture.completeAuthorization(url),
      });
      assert.equal(fixture.state.registrations.length, 0);
      assert.equal(fixture.state.tokenRequests[0].client_id, "pre-id");
      assert.equal(fixture.state.tokenRequests[0].client_secret, "super-secret-value");
      const stateFile = path.join(process.env.MCP_VALET_STATE_DIR, "oauth", "pre.json");
      assert.equal(fs.readFileSync(stateFile, "utf8").includes("super-secret-value"), false);
    } finally {
      if (previous === undefined) delete process.env.TEST_OAUTH_SECRET;
      else process.env.TEST_OAUTH_SECRET = previous;
      await fixture.close();
    }
  });
});

test("oauth login completes a pre-registered non-loopback redirect by pasted response", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture();
    try {
      const redirectUri = "https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl";
      const config = remoteConfig(fixture.url, {
        client_id: "pre-id",
        client_secret: "secret",
        redirect_uri: redirectUri,
        callback_port: 19876,
        scope: "read-mcp",
      });
      let authUrl = "";
      await oauthLogin("pasted", config, {
        allowInsecureLoopback: true,
        openBrowser: (url) => {
          authUrl = url;
          const parsed = new URL(url);
          const params = Object.fromEntries(parsed.searchParams);
          fixture.state.lastAuth = params;
          fixture.state.authRequests.push(params);
        },
        readCallback: async () => {
          const state = new URL(authUrl).searchParams.get("state");
          return `${redirectUri}?code=auth-code&state=${state}&iss=${encodeURIComponent(fixture.base)}`;
        },
      });
      assert.equal(fixture.state.tokenRequests[0].redirect_uri, redirectUri);
      assert.equal(fixture.state.tokenRequests[0].client_id, "pre-id");
      assert.ok(fs.existsSync(path.join(process.env.MCP_VALET_STATE_DIR, "oauth", "pasted.json")));
      let mismatchAuthUrl = "";
      await assert.rejects(
        () =>
          oauthLogin("pasted-bad", config, {
            allowInsecureLoopback: true,
            openBrowser: (url) => {
              mismatchAuthUrl = url;
              const parsed = new URL(url);
              const params = Object.fromEntries(parsed.searchParams);
              fixture.state.lastAuth = params;
              fixture.state.authRequests.push(params);
            },
            readCallback: async () =>
              `${redirectUri}?code=auth-code&state=wrong-state&iss=${encodeURIComponent(fixture.base)}`,
          }),
        (error) => error instanceof ValetError && /state mismatch/.test(error.message),
      );
      assert.ok(mismatchAuthUrl);
      await assert.rejects(
        () =>
          oauthLogin("pasted-bad-path", config, {
            allowInsecureLoopback: true,
            readCallback: async () =>
              `https://developer.intuit.com/v2/OAuth2Playground/Wrong?code=auth-code&state=x&iss=${encodeURIComponent(fixture.base)}`,
          }),
        (error) => error instanceof ValetError && /does not match redirect_uri/.test(error.message),
      );
      await assert.rejects(
        () =>
          oauthLogin("pasted-raw", config, {
            allowInsecureLoopback: true,
            readCallback: async () => "auth-code",
          }),
        (error) => error instanceof ValetError && /paste the full redirect URL/.test(error.message),
      );
    } finally {
      await fixture.close();
    }
  });
});

test("oauth login rejects state mismatch, issuer mismatch, and missing iss without storing tokens", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture();
    try {
      const config = remoteConfig(fixture.url, {});
      await assert.rejects(
        () =>
          oauthLogin("badstate", config, {
            allowInsecureLoopback: true,
            openBrowser: (url) => void fixture.completeAuthorization(url, { state: "wrong-state" }),
          }),
        (error) => error instanceof ValetError && /state mismatch/.test(error.message),
      );
      assert.equal(
        fs.existsSync(path.join(process.env.MCP_VALET_STATE_DIR, "oauth", "badstate.json")),
        false,
      );
      await assert.rejects(
        () =>
          oauthLogin("badiss", config, {
            allowInsecureLoopback: true,
            openBrowser: (url) =>
              void fixture.completeAuthorization(url, { iss: "https://wrong.example.test" }),
          }),
        (error) => error instanceof ValetError && /issuer mismatch/.test(error.message),
      );
      await assert.rejects(
        () =>
          oauthLogin("missingiss", config, {
            allowInsecureLoopback: true,
            openBrowser: (url) => void fixture.completeAuthorization(url, { omitIss: true }),
          }),
        (error) => error instanceof ValetError && /missing required iss/.test(error.message),
      );
      assert.equal(
        fs.existsSync(path.join(process.env.MCP_VALET_STATE_DIR, "oauth", "badiss.json")),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(process.env.MCP_VALET_STATE_DIR, "oauth", "missingiss.json")),
        false,
      );
      assert.equal(fixture.state.tokenRequests.length, 0);
    } finally {
      await fixture.close();
    }
  });
});

test("oauth login reports missing registration and supports metadata override", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture({ noRegistration: true });
    try {
      const config = remoteConfig(fixture.url, {});
      await assert.rejects(
        () =>
          oauthLogin("noreg", config, {
            allowInsecureLoopback: true,
            openBrowser: () => {},
          }),
        (error) => error instanceof ValetError && /dynamic client registration/.test(error.message),
      );
      const overrideConfig = remoteConfig(fixture.url, {
        client_id: "pre-id",
        auth_server_metadata_url: `${fixture.base}/.well-known/oauth-authorization-server`,
      });
      let browserUrl;
      await oauthLogin("override", overrideConfig, {
        allowInsecureLoopback: true,
        openBrowser: (url) => {
          browserUrl = url;
          void fixture.completeAuthorization(url);
        },
      });
      assert.equal(new URL(browserUrl).searchParams.get("client_id"), "pre-id");
    } finally {
      await fixture.close();
    }
  });
});

test("HTTP upstream sends bearer tokens, refreshes once on 401, and persists rotated tokens", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture();
    try {
      const config = remoteConfig(fixture.url, {});
      const bindingHash = oauthBindingHash(config);
      saveOAuthState("api", {
        version: 1,
        bindingHash,
        issuer: fixture.base,
        resource: `${fixture.base}/mcp`,
        authorizationEndpoint: `${fixture.base}/authorize`,
        tokenEndpoint: `${fixture.base}/token`,
        client: {
          clientId: "dyn-1",
          redirectUri: "http://127.0.0.1:1/callback",
          tokenEndpointAuthMethod: "none",
        },
        tokens: {
          accessToken: "access-1",
          tokenType: "Bearer",
          refreshToken: "refresh-1",
          expiresAt: Date.now() + 3600_000,
        },
      });
      const upstream = new HttpUpstream(config, {
        auth: new OAuthClient("api", config, { allowInsecureLoopback: true }),
      });
      await upstream.initialize();
      const tools = await upstream.listTools();
      assert.equal(tools[0].name, "echo");
      assert.equal(fixture.state.mcpRequests.at(-1).auth, "Bearer access-1");

      fixture.state.accessToken = "rotated-elsewhere";
      await upstream.callTool("echo", {});
      const refreshedState = loadOAuthState("api", config);
      assert.equal(refreshedState.tokens.accessToken, "access-2");
      assert.equal(refreshedState.tokens.refreshToken, "refresh-2");
      assert.equal(fixture.state.tokenRequests.length, 1);
      assert.equal(fixture.state.tokenRequests[0].grant_type, "refresh_token");
      assert.equal(fixture.state.tokenRequests[0].refresh_token, "refresh-1");
      assert.equal(fixture.state.tokenRequests[0].resource, `${fixture.base}/mcp`);
      assert.equal(fixture.state.mcpRequests.at(-1).auth, "Bearer access-2");
    } finally {
      await fixture.close();
    }
  });
});

test("HTTP upstream refreshes an expired stored token before sending requests", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture();
    try {
      const config = remoteConfig(fixture.url, {});
      saveOAuthState("exp", {
        version: 1,
        bindingHash: oauthBindingHash(config),
        issuer: fixture.base,
        resource: `${fixture.base}/mcp`,
        authorizationEndpoint: `${fixture.base}/authorize`,
        tokenEndpoint: `${fixture.base}/token`,
        client: {
          clientId: "dyn-1",
          redirectUri: "http://127.0.0.1:1/callback",
          tokenEndpointAuthMethod: "none",
        },
        tokens: {
          accessToken: "access-1",
          tokenType: "Bearer",
          refreshToken: "refresh-1",
          expiresAt: Date.now() + 10_000,
        },
      });
      const upstream = new HttpUpstream(config, {
        auth: new OAuthClient("exp", config, { allowInsecureLoopback: true }),
      });
      await upstream.initialize();
      assert.equal(fixture.state.tokenRequests.length, 1);
      assert.equal(fixture.state.mcpRequests[0].auth, "Bearer access-2");
    } finally {
      await fixture.close();
    }
  });
});

test("HTTP upstream reports missing, stale, and failed-refresh auth explicitly", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture({ failRefresh: true });
    try {
      const missingConfig = remoteConfig(fixture.url, {});
      const missing = new HttpUpstream(missingConfig, {
        auth: new OAuthClient("missing", missingConfig),
      });
      await assert.rejects(
        () => missing.initialize(),
        (error) =>
          error instanceof ValetError &&
          error.code === "MCP_AUTH_REQUIRED" &&
          /mcp-valet auth missing/.test(error.message),
      );

      saveOAuthState("stale", {
        version: 1,
        bindingHash: "old-binding-hash",
        issuer: fixture.base,
        resource: `${fixture.base}/mcp`,
        authorizationEndpoint: `${fixture.base}/authorize`,
        tokenEndpoint: `${fixture.base}/token`,
        tokens: { accessToken: "access-1", tokenType: "Bearer", refreshToken: "refresh-1" },
      });
      const stale = new HttpUpstream(missingConfig, {
        auth: new OAuthClient("stale", missingConfig),
      });
      await assert.rejects(
        () => stale.initialize(),
        (error) => error instanceof ValetError && error.code === "MCP_AUTH_REQUIRED",
      );
      assert.equal(fixture.state.mcpRequests.length, 0, "stale token was not sent");

      const failedConfig = remoteConfig(fixture.url, {});
      saveOAuthState("failed", {
        version: 1,
        bindingHash: oauthBindingHash(failedConfig),
        issuer: fixture.base,
        resource: `${fixture.base}/mcp`,
        authorizationEndpoint: `${fixture.base}/authorize`,
        tokenEndpoint: `${fixture.base}/token`,
        client: {
          clientId: "dyn-1",
          redirectUri: "http://127.0.0.1:1/callback",
          tokenEndpointAuthMethod: "none",
        },
        tokens: {
          accessToken: "access-1",
          tokenType: "Bearer",
          refreshToken: "refresh-1",
          expiresAt: Date.now() - 1000,
        },
      });
      const failed = new HttpUpstream(failedConfig, {
        auth: new OAuthClient("failed", failedConfig, { allowInsecureLoopback: true }),
      });
      await assert.rejects(
        () => failed.initialize(),
        (error) =>
          error instanceof ValetError &&
          error.code === "MCP_AUTH_REQUIRED" &&
          /refresh failed/.test(error.message) &&
          !/access-1/.test(error.message),
      );
    } finally {
      await fixture.close();
    }
  });
});

test("createUpstream wires stored OAuth tokens by server name", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture();
    try {
      const config = remoteConfig(fixture.url, {});
      saveOAuthState("wired", {
        version: 1,
        bindingHash: oauthBindingHash(config),
        issuer: fixture.base,
        resource: `${fixture.base}/mcp`,
        authorizationEndpoint: `${fixture.base}/authorize`,
        tokenEndpoint: `${fixture.base}/token`,
        client: {
          clientId: "dyn-1",
          redirectUri: "http://127.0.0.1:1/callback",
          tokenEndpointAuthMethod: "none",
        },
        tokens: { accessToken: "access-1", tokenType: "Bearer" },
      });
      const upstream = createUpstream(config, { server: "wired" });
      await upstream.initialize();
      assert.equal(fixture.state.mcpRequests[0].auth, "Bearer access-1");
    } finally {
      await fixture.close();
    }
  });
});

test("OAuth DNS resolution rejects private results and accepts public results", async () => {
  await assert.rejects(
    () =>
      _internal.resolvePinnedAddress(new URL("https://oauth.example.test/meta"), {}, async () => [
        { address: ipv4(10, 0, 0, 5), family: 4 },
      ]),
    (error) => error instanceof ValetError && /private or loopback/.test(error.message),
  );
  await assert.rejects(
    () =>
      _internal.resolvePinnedAddress(new URL("https://oauth.example.test/meta"), {}, async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]),
    (error) => error instanceof ValetError && /private or loopback/.test(error.message),
  );
  const pinned = await _internal.resolvePinnedAddress(
    new URL("https://oauth.example.test/meta"),
    {},
    async () => [{ address: "93.184.216.34", family: 4 }],
  );
  assert.deepEqual(pinned, { address: "93.184.216.34", family: 4 });
});

test("configured metadata URL still enforces advertised issuer", async () => {
  const fixture = await startOAuthFixture({ issuer: "https://other.example.test" });
  try {
    const config = remoteConfig(fixture.url, {
      auth_server_metadata_url: `${fixture.base}/.well-known/oauth-authorization-server`,
    });
    await assert.rejects(
      () => discoverOAuth(config, { allowInsecureLoopback: true }),
      (error) => error instanceof ValetError && /issuer does not match/.test(error.message),
    );
  } finally {
    await fixture.close();
  }
});

test("oauth token endpoint errors never echo submitted secrets", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture({ tokenErrorEcho: "echo-leaked-secret" });
    try {
      const config = remoteConfig(fixture.url, {
        client_id: "pre-id",
        client_secret: "echo-leaked-secret",
      });
      await assert.rejects(
        () =>
          oauthLogin("echo", config, {
            allowInsecureLoopback: true,
            openBrowser: (url) => void fixture.completeAuthorization(url),
          }),
        (error) => {
          assert.ok(error instanceof ValetError);
          assert.equal(error.message.includes("echo-leaked-secret"), false);
          assert.match(error.message, /token endpoint HTTP 400/);
          return true;
        },
      );
      assert.equal(fixture.state.tokenRequests[0].client_secret, "echo-leaked-secret");
    } finally {
      await fixture.close();
    }
  });
});

test("refresh preserves the stored refresh token when the response omits a new one", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture({ omitRefreshOnRefresh: true });
    try {
      const config = remoteConfig(fixture.url, {});
      saveOAuthState("keep", {
        version: 1,
        bindingHash: oauthBindingHash(config),
        issuer: fixture.base,
        resource: `${fixture.base}/mcp`,
        authorizationEndpoint: `${fixture.base}/authorize`,
        tokenEndpoint: `${fixture.base}/token`,
        client: {
          clientId: "dyn-1",
          redirectUri: "http://127.0.0.1:1/callback",
          tokenEndpointAuthMethod: "none",
        },
        tokens: {
          accessToken: "access-1",
          tokenType: "Bearer",
          refreshToken: "refresh-1",
          expiresAt: Date.now() - 1000,
        },
      });
      const upstream = new HttpUpstream(config, {
        auth: new OAuthClient("keep", config, { allowInsecureLoopback: true }),
      });
      await upstream.initialize();
      const stored = loadOAuthState("keep", config);
      assert.equal(stored.tokens.accessToken, "access-2");
      assert.equal(stored.tokens.refreshToken, "refresh-1");
    } finally {
      await fixture.close();
    }
  });
});

test("oauth auth method metadata defaults deny unsupported methods and DCR uses client_secret_post", async () => {
  await withState(async () => {
    const empty = await startOAuthFixture({ supportedMethods: [] });
    try {
      await assert.rejects(
        () =>
          oauthLogin("none", remoteConfig(empty.url, {}), {
            allowInsecureLoopback: true,
            openBrowser: () => {},
          }),
        (error) =>
          error instanceof ValetError &&
          /does not support token endpoint auth method none/.test(error.message),
      );
      await assert.rejects(
        () =>
          oauthLogin(
            "secret",
            remoteConfig(empty.url, { client_id: "id", client_secret: "secret" }),
            { allowInsecureLoopback: true, openBrowser: () => {} },
          ),
        (error) =>
          error instanceof ValetError &&
          /does not support token endpoint auth method client_secret_post/.test(error.message),
      );
    } finally {
      await empty.close();
    }
    const omitted = await startOAuthFixture({ omitMethods: true });
    try {
      // Metadata with the field omitted behaves like the RFC 8414 client_secret_basic default.
      const config = remoteConfig(omitted.url, { client_id: "id", client_secret: "secret" });
      await oauthLogin("omitted", config, {
        allowInsecureLoopback: true,
        openBrowser: (url) => void omitted.completeAuthorization(url),
      });
      const basic = `Basic ${Buffer.from("id:secret").toString("base64")}`;
      assert.equal(omitted.state.tokenRequests[0].authorization, basic);
      assert.equal(omitted.state.tokenRequests[0].client_secret, undefined);
      const storedBasic = loadOAuthState("omitted", config);
      assert.equal(storedBasic.client.tokenEndpointAuthMethod, "client_secret_basic");
      saveOAuthState("omitted", {
        ...storedBasic,
        tokens: { ...storedBasic.tokens, expiresAt: Date.now() - 1000 },
      });
      const refreshed = await refreshOAuthTokens("omitted", config, {
        allowInsecureLoopback: true,
      });
      assert.equal(refreshed.accessToken, "access-3");
      assert.equal(omitted.state.tokenRequests[1].grant_type, "refresh_token");
      assert.equal(omitted.state.tokenRequests[1].authorization, basic);
      assert.equal(omitted.state.tokenRequests[1].client_secret, undefined);
    } finally {
      await omitted.close();
    }
    const basicOnly = await startOAuthFixture({ supportedMethods: ["client_secret_basic"] });
    try {
      const config = remoteConfig(basicOnly.url, {});
      await oauthLogin("dcr-basic", config, {
        allowInsecureLoopback: true,
        openBrowser: (url) => void basicOnly.completeAuthorization(url),
      });
      assert.equal(
        basicOnly.state.registrations[0].token_endpoint_auth_method,
        "client_secret_basic",
      );
      assert.equal(
        basicOnly.state.tokenRequests[0].authorization,
        `Basic ${Buffer.from("dyn-1:dcr-secret").toString("base64")}`,
      );
      assert.equal(basicOnly.state.tokenRequests[0].client_secret, undefined);
      assert.equal(basicOnly.state.tokenRequests[0].basicClientSecret, "dcr-secret");
      const storedBasic = loadOAuthState("dcr-basic", config);
      assert.equal(storedBasic.client.tokenEndpointAuthMethod, "client_secret_basic");
      assert.equal(storedBasic.client.clientSecret, "dcr-secret");
      saveOAuthState("dcr-basic", {
        ...storedBasic,
        tokens: { ...storedBasic.tokens, expiresAt: Date.now() - 1000 },
      });
      const refreshedBasic = await refreshOAuthTokens("dcr-basic", config, {
        allowInsecureLoopback: true,
      });
      assert.equal(refreshedBasic.accessToken, "access-3");
      assert.equal(basicOnly.state.tokenRequests[1].grant_type, "refresh_token");
      assert.equal(
        basicOnly.state.tokenRequests[1].authorization,
        `Basic ${Buffer.from("dyn-1:dcr-secret").toString("base64")}`,
      );
      assert.equal(basicOnly.state.tokenRequests[1].client_secret, undefined);
    } finally {
      await basicOnly.close();
    }
    const confidential = await startOAuthFixture({
      supportedMethods: ["client_secret_basic", "client_secret_post"],
    });
    try {
      const config = remoteConfig(confidential.url, {});
      await oauthLogin("dcr-secret", config, {
        allowInsecureLoopback: true,
        openBrowser: (url) => void confidential.completeAuthorization(url),
      });
      assert.equal(
        confidential.state.registrations[0].token_endpoint_auth_method,
        "client_secret_post",
      );
      assert.equal(confidential.state.tokenRequests[0].client_secret, "dcr-secret");
      const stored = loadOAuthState("dcr-secret", config);
      assert.equal(stored.client.tokenEndpointAuthMethod, "client_secret_post");
      assert.equal(stored.client.clientSecret, "dcr-secret");
    } finally {
      await confidential.close();
    }
  });
});

test("Windows browser opener avoids cmd.exe and rejects whitespace or quotes", () => {
  const url = "https://auth.example.test/authorize?client_id=x&redirect_uri=http%3A%2F%2F127.0.0.1";
  assert.deepEqual(_internal.browserCommand(url, "win32"), {
    bin: "rundll32.exe",
    args: ["url.dll,FileProtocolHandler", url],
  });
  assert.equal(_internal.browserCommand('https://auth.example.test/a"b', "win32"), null);
  assert.equal(_internal.browserCommand("https://auth.example.test/a b", "win32"), null);
  assert.equal(_internal.browserCommand("https://auth.example.test/a\nb", "win32"), null);
  assert.deepEqual(_internal.browserCommand(url, "darwin"), { bin: "open", args: [url] });
  assert.deepEqual(_internal.browserCommand(url, "linux"), { bin: "xdg-open", args: [url] });
});

test("CLI auth --json --no-browser writes the authorization URL to stderr and completes", async () => {
  await withState(async (root) => {
    const configFile = path.join(root, "config.jsonc");
    fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      configFile,
      JSON.stringify({ servers: { demo: { url: "https://mcp.example.test/oauth", oauth: {} } } }),
      { mode: 0o600 },
    );
    const originalOut = process.stdout.write.bind(process.stdout);
    const originalErr = process.stderr.write.bind(process.stderr);
    let stdout = "";
    let stderr = "";
    process.stdout.write = (chunk) => {
      stdout += String(chunk);
      return true;
    };
    process.stderr.write = (chunk) => {
      stderr += String(chunk);
      return true;
    };
    try {
      await cliMain(["auth", "demo", "--json", "--no-browser"], {
        authLogin: async (server, _config, options) => {
          options?.log?.(
            "open this URL to authorize mcp-valet for demo:\nhttps://auth.example.test/x",
          );
          return {
            server,
            issuer: "https://auth.example.test",
            resource: "https://mcp.example.test/oauth",
          };
        },
      });
    } finally {
      process.stdout.write = originalOut;
      process.stderr.write = originalErr;
    }
    assert.match(stderr, /open this URL to authorize mcp-valet for demo/);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.server, "demo");
  });
});

test("rotated tokens are reported to the secret callback", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture();
    try {
      const config = remoteConfig(fixture.url, {});
      saveOAuthState("rotate", {
        version: 1,
        bindingHash: oauthBindingHash(config),
        issuer: fixture.base,
        resource: `${fixture.base}/mcp`,
        authorizationEndpoint: `${fixture.base}/authorize`,
        tokenEndpoint: `${fixture.base}/token`,
        client: {
          clientId: "dyn-1",
          redirectUri: "http://127.0.0.1:1/callback",
          tokenEndpointAuthMethod: "none",
        },
        tokens: {
          accessToken: "access-1",
          tokenType: "Bearer",
          refreshToken: "refresh-1",
          expiresAt: Date.now() - 1000,
        },
      });
      const secrets = [];
      const upstream = new HttpUpstream(config, {
        auth: new OAuthClient("rotate", config, {
          allowInsecureLoopback: true,
          onSecret: (value) => secrets.push(value),
        }),
      });
      await upstream.initialize();
      assert.ok(secrets.includes("access-2"));
      assert.ok(secrets.includes("refresh-2"));
    } finally {
      await fixture.close();
    }
  });
});

test("aborting one refresh waiter does not cancel the shared refresh for another", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture({ tokenDelayMs: 150 });
    try {
      const config = remoteConfig(fixture.url, {});
      saveOAuthState("shared", {
        version: 1,
        bindingHash: oauthBindingHash(config),
        issuer: fixture.base,
        resource: `${fixture.base}/mcp`,
        authorizationEndpoint: `${fixture.base}/authorize`,
        tokenEndpoint: `${fixture.base}/token`,
        client: {
          clientId: "dyn-1",
          redirectUri: "http://127.0.0.1:1/callback",
          tokenEndpointAuthMethod: "none",
        },
        tokens: {
          accessToken: "access-1",
          tokenType: "Bearer",
          refreshToken: "refresh-1",
          expiresAt: Date.now() - 1000,
        },
      });
      const client = new OAuthClient("shared", config, { allowInsecureLoopback: true });
      const first = new AbortController();
      const second = new AbortController();
      const firstWait = client.getBearerToken(false, first.signal);
      const secondWait = client.getBearerToken(false, second.signal);
      setTimeout(() => first.abort(), 30).unref();
      await assert.rejects(
        () => firstWait,
        (error) => error instanceof ValetError && error.code === "MCP_TIMEOUT",
      );
      const token = await secondWait;
      assert.equal(token, "access-2");
      assert.equal(fixture.state.tokenRequests.length, 1);
      assert.equal(second.signal.aborted, false);
    } finally {
      await fixture.close();
    }
  });
});

test("OAuth refresh honors the caller abort signal", async () => {
  await withState(async () => {
    const fixture = await startOAuthFixture({ tokenDelayMs: 2000 });
    try {
      const config = remoteConfig(fixture.url, {});
      saveOAuthState("abort", {
        version: 1,
        bindingHash: oauthBindingHash(config),
        issuer: fixture.base,
        resource: `${fixture.base}/mcp`,
        authorizationEndpoint: `${fixture.base}/authorize`,
        tokenEndpoint: `${fixture.base}/token`,
        client: {
          clientId: "dyn-1",
          redirectUri: "http://127.0.0.1:1/callback",
          tokenEndpointAuthMethod: "none",
        },
        tokens: {
          accessToken: "access-1",
          tokenType: "Bearer",
          refreshToken: "refresh-1",
          expiresAt: Date.now() - 1000,
        },
      });
      const upstream = new HttpUpstream(config, {
        auth: new OAuthClient("abort", config, { allowInsecureLoopback: true }),
      });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50).unref();
      const started = Date.now();
      await assert.rejects(
        () => upstream.initialize({ signal: controller.signal }),
        (error) => {
          assert.ok(error instanceof ValetError);
          assert.equal(error.code, "MCP_TIMEOUT");
          return true;
        },
      );
      assert.ok(Date.now() - started < 1000, "refresh did not wait for slow token endpoint");
    } finally {
      await fixture.close();
    }
  });
});

test("OAuth request enforces total deadline and connects through localhost lookup", async () => {
  const slow = http.createServer((_req, res) => {
    res.on("error", () => {});
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"slow":');
    const timer = setTimeout(() => {
      try {
        res.end("true}");
      } catch {
        /* client aborted */
      }
    }, 1000);
    timer.unref?.();
  });
  await new Promise((resolve) => slow.listen(0, "127.0.0.1", resolve));
  const slowPort = slow.address().port;
  try {
    const started = Date.now();
    await assert.rejects(
      () =>
        _internal.safeRequest(
          `http://127.0.0.1:${slowPort}/slow`,
          { method: "GET", headers: {} },
          { allowInsecureLoopback: true },
          { timeoutMs: 80 },
        ),
      (error) => {
        assert.ok(error instanceof ValetError);
        assert.equal(error.code, "MCP_TIMEOUT");
        return true;
      },
    );
    assert.ok(Date.now() - started < 1000, "slow-drip response exceeded total deadline");
  } finally {
    slow.closeAllConnections?.();
    await new Promise((resolve) => slow.close(() => resolve()));
  }
  const fixture = await startOAuthFixture();
  try {
    const localhostUrl = fixture.url.replace("127.0.0.1", "localhost");
    const discovered = await discoverOAuth(remoteConfig(localhostUrl, {}), {
      allowInsecureLoopback: true,
    });
    assert.equal(discovered.issuer, fixture.base);
  } finally {
    await fixture.close();
  }
});

test("ambiguous token POST is not replayed to another address; connection refusal falls back", async () => {
  const consumed = [];
  const first = http.createServer(async (req, res) => {
    res.on("error", () => {});
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    consumed.push(Buffer.concat(chunks).toString("utf8"));
    req.socket.destroy();
  });
  const second = http.createServer((_req, res) => {
    res.on("error", () => {});
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  const port = await new Promise((resolve) => {
    first.listen(0, "127.0.0.1", () => resolve(first.address().port));
  });
  await new Promise((resolve) => second.listen(port, "::1", resolve));
  try {
    const url = `http://localhost:${port}/token`;
    await assert.rejects(
      () =>
        _internal.safeRequest(
          url,
          {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: "grant_type=refresh_token&refresh_token=one-time",
          },
          { allowInsecureLoopback: true },
          {
            timeoutMs: 2000,
            addressesOverride: [
              { address: "127.0.0.1", family: 4 },
              { address: "::1", family: 6 },
            ],
          },
        ),
      (error) => error instanceof ValetError && error.code === "MCP_AUTH",
    );
    assert.equal(consumed.length, 1);
    assert.match(consumed[0], /one-time/);
  } finally {
    first.closeAllConnections?.();
    second.closeAllConnections?.();
    await Promise.all([
      new Promise((resolve) => first.close(() => resolve())),
      new Promise((resolve) => second.close(() => resolve())),
    ]);
  }
  const fallback = http.createServer((_req, res) => {
    res.on("error", () => {});
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  const closedPort = await new Promise((resolve) => {
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const chosen = probe.address().port;
      probe.close(() => resolve(chosen));
    });
  });
  await new Promise((resolve) => fallback.listen(closedPort, "::1", resolve));
  try {
    const response = await _internal.safeRequest(
      `http://localhost:${closedPort}/token`,
      { method: "POST", headers: {}, body: "ping" },
      { allowInsecureLoopback: true },
      {
        timeoutMs: 2000,
        addressesOverride: [
          { address: "127.0.0.1", family: 4 },
          { address: "::1", family: 6 },
        ],
      },
    );
    assert.equal(response.status, 200);
    assert.match(response.text, /"ok":true/);
  } finally {
    fallback.closeAllConnections?.();
    await new Promise((resolve) => fallback.close(() => resolve()));
  }
});

test("daemon auth errors do not park and daemon redacts echoed bearer tokens", async () => {
  const fixture = await startOAuthFixture({ echoTokenOnCall: true });
  const root = tempRoot();
  const env = envForRoot(root);
  let daemon;
  let shim;
  try {
    const servers = { demo: { url: fixture.url, oauth: {} } };
    writeConfig(root, servers);
    const serverConfig = parseConfig(JSON.stringify({ servers })).servers.demo;
    const stateDir = path.join(env.MCP_VALET_STATE_DIR, "oauth");
    fs.mkdirSync(env.MCP_VALET_STATE_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(env.MCP_VALET_STATE_DIR, 0o700);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(stateDir, 0o700);
    const stateFile = path.join(stateDir, "demo.json");
    const writeState = (accessToken) => {
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          bindingHash: oauthBindingHash(serverConfig),
          issuer: fixture.base,
          resource: `${fixture.base}/mcp`,
          authorizationEndpoint: `${fixture.base}/authorize`,
          tokenEndpoint: `${fixture.base}/token`,
          client: {
            clientId: "dyn-1",
            redirectUri: "http://127.0.0.1:1/callback",
            tokenEndpointAuthMethod: "none",
          },
          tokens: { accessToken, tokenType: "Bearer" },
        }),
        { mode: 0o600 },
      );
    };
    daemon = startDaemonProcess(env);
    await daemon.waitForReady();
    shim = spawnShim(env, ["demo"]);
    await shim.initialize();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(
        () => shim.call("echo", {}),
        (error) => {
          const msg = String(error.message);
          assert.match(msg, /requires OAuth authentication/);
          return true;
        },
      );
    }
    let status = await daemonRequest(env, { op: "status" });
    assert.equal(status.servers.demo.parkedUntil, null);
    assert.equal(status.servers.demo.failures, 0);
    writeState("access-1");
    await assert.rejects(
      () => shim.call("echo", {}),
      (error) => {
        const msg = String(error.message);
        assert.equal(msg.includes("access-1"), false);
        assert.match(msg, /\[redacted\]/);
        return true;
      },
    );
    status = await daemonRequest(env, { op: "status" });
    assert.equal(JSON.stringify(status).includes("access-1"), false);
    const log = fs.readFileSync(path.join(env.MCP_VALET_STATE_DIR, "daemon.log"), "utf8");
    assert.equal(log.includes("access-1"), false);
  } finally {
    if (shim) await shim.close();
    if (daemon) {
      try {
        await daemonRequest(env, { op: "shutdown" }, 1500);
      } catch {
        /* ignore */
      }
      await sleep(100);
      if (daemon.child.exitCode === null) daemon.child.kill("SIGKILL");
    }
    await fixture.close();
    cleanupRoot(root);
  }
});

test("doctor checks OAuth state permissions and CLI auth/logout validate servers", async () => {
  await withState(async (root) => {
    const fixture = await startOAuthFixture();
    try {
      const configFile = path.join(root, "config.jsonc");
      fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        configFile,
        JSON.stringify({
          servers: {
            demo: {
              url: fixture.url,
              oauth: {},
            },
            local: { command: [process.execPath, "-e", "0"] },
          },
        }),
        { mode: 0o600 },
      );
      const stateDir = path.join(root, "state");
      const oauthDir = path.join(stateDir, "oauth");
      fs.mkdirSync(oauthDir, { recursive: true, mode: 0o700 });
      const stateFile = path.join(oauthDir, "demo.json");
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          bindingHash: "x",
          issuer: "https://issuer.example.test",
          resource: "https://issuer.example.test/mcp",
          authorizationEndpoint: "https://issuer.example.test/authorize",
          tokenEndpoint: "https://issuer.example.test/token",
        }),
        { mode: 0o644 },
      );
      const checks = localDoctorChecks();
      const stateCheck = checks.find((check) => check.name === "oauth-state:demo");
      assert.equal(stateCheck.ok, false);
      assert.match(stateCheck.message, /644/);
      fs.chmodSync(stateFile, 0o600);
      const okCheck = localDoctorChecks().find((check) => check.name === "oauth-state:demo");
      assert.equal(okCheck.ok, true);

      const runCli = (args) =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, [CLI, ...args], {
            env: {
              ...process.env,
              MCP_VALET_CONFIG: configFile,
              MCP_VALET_STATE_DIR: stateDir,
            },
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk) => {
            stdout += chunk;
          });
          child.stderr.on("data", (chunk) => {
            stderr += chunk;
          });
          child.on("close", (code) => resolve({ code, stdout, stderr }));
        });

      const invalid = await runCli(["auth", "local"]);
      assert.notEqual(invalid.code, 0);
      assert.match(invalid.stderr, /has no oauth config/);
      const unknown = await runCli(["auth", "missing"]);
      assert.notEqual(unknown.code, 0);
      assert.match(unknown.stderr, /unknown server/);
      const logout = await runCli(["logout", "demo", "--json"]);
      assert.equal(logout.code, 0);
      assert.equal(JSON.parse(logout.stdout).removed, true);
      assert.equal(fs.existsSync(stateFile), false);
      const logoutAgain = await runCli(["logout", "demo"]);
      assert.equal(logoutAgain.code, 0);
      assert.match(logoutAgain.stdout, /no stored oauth state/);
      assert.equal(readJson(configFile).servers.demo.oauth !== undefined, true);
    } finally {
      await fixture.close();
    }
  });
});
