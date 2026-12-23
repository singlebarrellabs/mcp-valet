import { spawn } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import readline from "node:readline";
import {
  type ExpandedOAuthConfig,
  expandedOAuth,
  isLoopbackRedirectUri,
  isValidServerName,
  oauthBindingHash,
  type RemoteServerConfig,
} from "./config.ts";
import { errorMessage, ValetError } from "./errors.ts";
import { writeFileAtomicPrivate } from "./fs-utils.ts";
import { ensurePrivateDir, oauthDir, oauthStatePath } from "./paths.ts";
import { VERSION } from "./version.ts";

const MAX_METADATA_BYTES = 256 * 1024;
const REFRESH_SKEW_MS = 60_000;
const HTTP_TIMEOUT_MS = 15_000;
const LOGIN_TIMEOUT_MS = 300_000;

type TokenEndpointAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export type OAuthClientRegistration = {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
};

export type OAuthTokens = {
  accessToken: string;
  tokenType: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
};

export type OAuthState = {
  version: 1;
  bindingHash: string;
  issuer: string;
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  client?: OAuthClientRegistration;
  tokens?: OAuthTokens;
};

type ProtectedResourceMetadata = {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
};

type AuthorizationServerMetadata = {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
};

export type OAuthDiscovered = {
  issuer: string;
  resource: string;
  scope?: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  authorizationResponseIssSupported: boolean;
  tokenEndpointAuthMethods?: string[];
};

type UrlPolicyOptions = { allowInsecureLoopback?: boolean };
type RequestContext = UrlPolicyOptions & { signal?: AbortSignal };

type CallbackResult = {
  code?: string;
  error?: string;
  state?: string;
  iss?: string;
};

type ResolvedAddress = { address: string; family: number };

type SafeResponse = { status: number; headers: Headers; text: string };

const ipv4 = (...octets: number[]): string => octets.join(".");

const PRIVATE_NETWORKS = new net.BlockList();
for (const [network, prefix] of [
  [ipv4(0, 0, 0, 0), 8],
  [ipv4(10, 0, 0, 0), 8],
  [ipv4(100, 64, 0, 0), 10],
  [ipv4(127, 0, 0, 0), 8],
  [ipv4(169, 254, 0, 0), 16],
  [ipv4(172, 16, 0, 0), 12],
  [ipv4(192, 168, 0, 0), 16],
] as const) {
  PRIVATE_NETWORKS.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 96],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  PRIVATE_NETWORKS.addSubnet(network, prefix, "ipv6");
}

const parseIpv6 = (input: string): number[] | null => {
  let address = input.toLowerCase();
  const zone = address.indexOf("%");
  if (zone >= 0) address = address.slice(0, zone);
  if (address.includes(".")) {
    const cut = address.lastIndexOf(":");
    if (cut < 0) return null;
    const octets = address
      .slice(cut + 1)
      .split(".")
      .map(Number);
    if (
      octets.length !== 4 ||
      octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
    ) {
      return null;
    }
    const high = (octets[0] << 8) | octets[1];
    const low = (octets[2] << 8) | octets[3];
    address = `${address.slice(0, cut)}:${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 && missing < 1) return null;
  const parts = [...head, ...Array<string>(Math.max(0, missing)).fill("0"), ...tail];
  if (parts.length !== 8) return null;
  const hextets: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
};

const isPublicIpv6 = (address: string): boolean => {
  const hextets = parseIpv6(address);
  if (!hextets) return false;
  if (
    hextets.slice(0, 5).every((part) => part === 0) &&
    (hextets[5] === 0 || hextets[5] === 0xffff)
  ) {
    return false;
  }
  if (hextets[0] === 0x64 && hextets[1] === 0xff9b) return false;
  if ((hextets[0] & 0xfe00) === 0xfc00) return false;
  if ((hextets[0] & 0xffc0) === 0xfe80) return false;
  if ((hextets[0] & 0xff00) === 0xff00) return false;
  return true;
};

const isPublicAddress = (address: string, family: number): boolean => {
  if (family === 4) return !PRIVATE_NETWORKS.check(address, "ipv4");
  if (family === 6) return isPublicIpv6(address);
  return false;
};

export const assertOAuthUrl = (
  value: string,
  label: string,
  options: UrlPolicyOptions = {},
): URL => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ValetError("MCP_CONFIG", `${label} is not a valid URL`);
  }
  if (parsed.username || parsed.password) {
    throw new ValetError("MCP_CONFIG", `${label} must not include credentials`);
  }
  if (parsed.hash) {
    throw new ValetError("MCP_CONFIG", `${label} must not include a fragment`);
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "http:" && options.allowInsecureLoopback) {
    if (host === "127.0.0.1" || host === "localhost") return parsed;
  }
  if (parsed.protocol !== "https:") {
    throw new ValetError("MCP_CONFIG", `${label} must use https://`);
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new ValetError("MCP_CONFIG", `${label} must not use a loopback host`);
  }
  const bareHost = host.replace(/^\[|\]$/g, "");
  const ipVersion = net.isIP(bareHost);
  if (ipVersion === 4 && !isPublicAddress(bareHost, 4)) {
    throw new ValetError("MCP_CONFIG", `${label} must not use a private or loopback address`);
  }
  if (ipVersion === 6 && !isPublicAddress(bareHost, 6)) {
    throw new ValetError("MCP_CONFIG", `${label} must not use a private or loopback address`);
  }
  return parsed;
};

type LookupAll = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

const resolvePinnedAddresses = async (
  parsed: URL,
  options: UrlPolicyOptions,
  lookupImpl: LookupAll,
): Promise<ResolvedAddress[]> => {
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (options.allowInsecureLoopback && (bareHost === "localhost" || bareHost === "127.0.0.1")) {
    return [{ address: "127.0.0.1", family: 4 }];
  }
  const family = net.isIP(bareHost);
  if (family === 4 || family === 6) {
    if (!isPublicAddress(bareHost, family)) {
      throw new ValetError("MCP_CONFIG", "OAuth request host must be public");
    }
    return [{ address: bareHost, family }];
  }
  const results = await lookupImpl(bareHost, { all: true, verbatim: true });
  const list = Array.isArray(results) ? results : [];
  if (list.length === 0) {
    throw new ValetError("MCP_AUTH", "OAuth request host did not resolve");
  }
  for (const entry of list) {
    if (!isPublicAddress(entry.address, entry.family)) {
      throw new ValetError(
        "MCP_CONFIG",
        "OAuth request host resolves to a private or loopback address",
      );
    }
  }
  return list.map((entry) => ({ address: entry.address, family: entry.family }));
};

const resolvePinnedAddress = async (
  parsed: URL,
  options: UrlPolicyOptions,
  lookupImpl: LookupAll,
): Promise<ResolvedAddress> => (await resolvePinnedAddresses(parsed, options, lookupImpl))[0];

type SafeRequestOptions = {
  timeoutMs?: number;
  lookupImpl?: LookupAll;
  signal?: AbortSignal;
  addressesOverride?: ResolvedAddress[];
};
type SafeRequestInit = { method: string; headers: Record<string, string>; body?: string };

const CONNECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_FAIL",
  "EAI_NONAME",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
]);

const deadlineError = (): ValetError => new ValetError("MCP_TIMEOUT", "OAuth request timed out");
const abortError = (): ValetError => new ValetError("MCP_TIMEOUT", "OAuth request aborted");

const raceDeadline = async <T>(
  promise: Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<T> => {
  if (signal?.aborted) throw abortError();
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw deadlineError();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(deadlineError()), remaining);
        timer.unref?.();
        if (signal) {
          onAbort = () => reject(abortError());
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
};

const requestOnce = (
  parsed: URL,
  init: SafeRequestInit,
  pinned: ResolvedAddress,
  headers: Record<string, string>,
  body: Buffer | undefined,
  deadline: number,
  signal?: AbortSignal,
): Promise<SafeResponse> =>
  new Promise<SafeResponse>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let req: http.ClientRequest | null = null;
    let onAbort: (() => void) | null = null;
    let responseStarted = false;
    let requestFlushed = false;
    const finish = (error: Error | null, value?: SafeResponse): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(value as SafeResponse);
    };
    const remaining = deadline - Date.now();
    if (remaining <= 0 || signal?.aborted) {
      finish(signal?.aborted ? abortError() : deadlineError());
      return;
    }
    timer = setTimeout(() => {
      req?.destroy();
      finish(deadlineError());
    }, remaining);
    timer.unref?.();
    if (signal) {
      onAbort = () => {
        req?.destroy();
        finish(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const transport = parsed.protocol === "https:" ? https : http;
    req = transport.request(
      parsed,
      {
        method: init.method,
        headers,
        lookup: (_host, _lookupOptions, callback) => {
          callback(null, pinned.address, pinned.family);
        },
        timeout: remaining,
        autoSelectFamily: false,
      } as https.RequestOptions & { autoSelectFamily: boolean },
      (res) => {
        responseStarted = true;
        const status = res.statusCode ?? 0;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === "string") responseHeaders.set(key, value);
        }
        const length = Number(res.headers["content-length"] ?? 0);
        if (length > MAX_METADATA_BYTES) {
          res.destroy();
          finish(new ValetError("MCP_TRANSPORT", "OAuth response exceeds size limit"));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_METADATA_BYTES) {
            res.destroy();
            finish(new ValetError("MCP_TRANSPORT", "OAuth response exceeds size limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finish(null, {
            status,
            headers: responseHeaders,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (error) =>
          finish(new ValetError("MCP_TRANSPORT", `OAuth response failed: ${error.message}`)),
        );
      },
    );
    req.on("finish", () => {
      requestFlushed = true;
    });
    req.on("timeout", () => {
      req?.destroy();
      finish(deadlineError());
    });
    req.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable =
        !responseStarted &&
        !requestFlushed &&
        typeof code === "string" &&
        CONNECT_ERROR_CODES.has(code);
      finish(
        new ValetError("MCP_AUTH", `OAuth request failed: ${error.message}`, {
          retryable,
        }),
      );
    });
    if (body) req.write(body);
    req.end();
  });

const safeRequest = async (
  url: string,
  init: SafeRequestInit,
  options: UrlPolicyOptions,
  requestOptions: SafeRequestOptions = {},
): Promise<SafeResponse> => {
  const parsed = assertOAuthUrl(url, "OAuth request URL", options);
  const deadline = Date.now() + (requestOptions.timeoutMs ?? HTTP_TIMEOUT_MS);
  const lookupImpl = requestOptions.lookupImpl ?? (dns.promises.lookup as unknown as LookupAll);
  const addresses =
    requestOptions.addressesOverride ??
    (await raceDeadline(
      resolvePinnedAddresses(parsed, options, lookupImpl),
      deadline,
      requestOptions.signal,
    ));
  const body = init.body === undefined ? undefined : Buffer.from(init.body);
  const headers: Record<string, string> = {
    ...init.headers,
    ...(body ? { "content-length": String(body.byteLength) } : {}),
  };
  let lastError: Error | null = null;
  for (const pinned of addresses) {
    if (deadline - Date.now() <= 0) break;
    try {
      return await requestOnce(
        parsed,
        init,
        pinned,
        headers,
        body,
        deadline,
        requestOptions.signal,
      );
    } catch (error) {
      if (
        error instanceof ValetError &&
        error.code === "MCP_AUTH" &&
        (error.data as { retryable?: boolean } | undefined)?.retryable === true
      ) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  if (lastError) throw lastError;
  throw deadlineError();
};

const requestJson = async (
  url: string,
  init: SafeRequestInit,
  options: RequestContext,
): Promise<{ status: number; headers: Headers; json?: unknown; text: string }> => {
  const response = await safeRequest(url, init, options, { signal: options.signal });
  let json: unknown;
  if (response.text.trim()) {
    try {
      json = JSON.parse(response.text);
    } catch {
      /* leave undefined */
    }
  }
  return { status: response.status, headers: response.headers, json, text: response.text };
};

const parseWwwAuthenticate = (
  header: string | null,
): { resourceMetadata?: string; scope?: string } => {
  if (!header) return {};
  const resourceMatch = header.match(/resource_metadata\s*=\s*"([^"]+)"/i);
  const quotedScope = header.match(/scope\s*=\s*"([^"]*)"/i);
  const bareScope = quotedScope ? null : header.match(/scope\s*=\s*([^\s,]+)/i);
  const scope = quotedScope?.[1] ?? bareScope?.[1];
  return {
    resourceMetadata: resourceMatch?.[1],
    scope: scope?.trim() || undefined,
  };
};

const wellKnownProtectedResourceUrls = (rawUrl: string): string[] => {
  const parsed = new URL(rawUrl);
  const path = parsed.pathname;
  const urls: string[] = [];
  if (path && path !== "/") {
    urls.push(`${parsed.origin}/.well-known/oauth-protected-resource${path}`);
  }
  urls.push(`${parsed.origin}/.well-known/oauth-protected-resource`);
  return urls;
};

const authorizationServerMetadataUrls = (issuer: string): string[] => {
  const parsed = new URL(issuer);
  const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/$/, "");
  if (!path) {
    return [
      `${parsed.origin}/.well-known/oauth-authorization-server`,
      `${parsed.origin}/.well-known/openid-configuration`,
    ];
  }
  return [
    `${parsed.origin}/.well-known/oauth-authorization-server${path}`,
    `${parsed.origin}/.well-known/openid-configuration${path}`,
    `${parsed.origin}${path}/.well-known/openid-configuration`,
  ];
};

const fetchProtectedResourceMetadata = async (
  urls: string[],
  options: UrlPolicyOptions,
): Promise<ProtectedResourceMetadata> => {
  let lastError: unknown;
  for (const candidate of urls) {
    assertOAuthUrl(candidate, "protected resource metadata URL", options);
    try {
      const result = await requestJson(
        candidate,
        { method: "GET", headers: { accept: "application/json" } },
        options,
      );
      if (result.status !== 200 || !result.json || typeof result.json !== "object") {
        lastError = new ValetError("MCP_AUTH", `protected resource metadata HTTP ${result.status}`);
        continue;
      }
      const metadata = result.json as ProtectedResourceMetadata;
      if (
        !Array.isArray(metadata.authorization_servers) ||
        metadata.authorization_servers.length === 0 ||
        !metadata.authorization_servers.every((entry) => typeof entry === "string")
      ) {
        throw new ValetError(
          "MCP_AUTH",
          "protected resource metadata has no authorization servers",
        );
      }
      return metadata;
    } catch (error) {
      if (error instanceof ValetError && error.code === "MCP_CONFIG") throw error;
      if (error instanceof ValetError && error.message.includes("no authorization servers")) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError instanceof ValetError
    ? lastError
    : new ValetError(
        "MCP_AUTH",
        `protected resource metadata unavailable: ${errorMessage(lastError ?? "not found")}`,
      );
};

const validateAuthorizationServerMetadata = (
  metadata: AuthorizationServerMetadata,
  expectedIssuer: string,
  options: UrlPolicyOptions,
): OAuthDiscovered => {
  if (typeof metadata.issuer !== "string" || !metadata.issuer.trim()) {
    throw new ValetError("MCP_AUTH", "authorization server metadata has no issuer");
  }
  assertOAuthUrl(metadata.issuer, "authorization server issuer", options);
  if (metadata.issuer !== expectedIssuer) {
    throw new ValetError(
      "MCP_AUTH",
      "authorization server metadata issuer does not match discovery URL",
    );
  }
  if (typeof metadata.authorization_endpoint !== "string") {
    throw new ValetError("MCP_AUTH", "authorization server metadata has no authorization endpoint");
  }
  if (typeof metadata.token_endpoint !== "string") {
    throw new ValetError("MCP_AUTH", "authorization server metadata has no token endpoint");
  }
  const authorizationEndpoint = assertOAuthUrl(
    metadata.authorization_endpoint,
    "authorization endpoint",
    options,
  ).toString();
  const tokenEndpoint = assertOAuthUrl(
    metadata.token_endpoint,
    "token endpoint",
    options,
  ).toString();
  let registrationEndpoint: string | undefined;
  if (metadata.registration_endpoint !== undefined) {
    if (typeof metadata.registration_endpoint !== "string") {
      throw new ValetError("MCP_AUTH", "authorization server registration endpoint is invalid");
    }
    registrationEndpoint = assertOAuthUrl(
      metadata.registration_endpoint,
      "registration endpoint",
      options,
    ).toString();
  }
  if (
    Array.isArray(metadata.code_challenge_methods_supported) &&
    !metadata.code_challenge_methods_supported.includes("S256")
  ) {
    throw new ValetError("MCP_AUTH", "authorization server does not support PKCE S256");
  }
  return {
    issuer: metadata.issuer,
    resource: "",
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    authorizationResponseIssSupported:
      metadata.authorization_response_iss_parameter_supported === true,
    tokenEndpointAuthMethods: Array.isArray(metadata.token_endpoint_auth_methods_supported)
      ? metadata.token_endpoint_auth_methods_supported.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : undefined,
  };
};

export const discoverOAuth = async (
  config: RemoteServerConfig,
  options: UrlPolicyOptions = {},
): Promise<OAuthDiscovered> => {
  const oauth = expandedOAuth(config);
  if (!oauth) throw new ValetError("MCP_CONFIG", "remote server has no oauth config");
  assertOAuthUrl(config.url, "remote server URL", options);
  const probe = await requestJson(
    config.url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "mcp-valet", version: VERSION },
        },
      }),
    },
    options,
  );
  if (probe.status !== 401 && probe.status !== 403) {
    throw new ValetError(
      "MCP_AUTH",
      probe.status === 200
        ? "remote server did not require OAuth authentication"
        : `remote server returned HTTP ${probe.status} before authentication`,
    );
  }
  const challenge =
    probe.status === 401 ? parseWwwAuthenticate(probe.headers.get("www-authenticate")) : {};
  const prmUrls = challenge.resourceMetadata
    ? [challenge.resourceMetadata]
    : wellKnownProtectedResourceUrls(config.url);
  let prm: ProtectedResourceMetadata;
  try {
    prm = await fetchProtectedResourceMetadata(prmUrls, options);
  } catch (error) {
    if (probe.status === 403) {
      throw new ValetError("MCP_AUTH", "remote server returned HTTP 403 before authentication");
    }
    throw error;
  }
  const authServer = prm.authorization_servers?.[0];
  if (!authServer) throw new ValetError("MCP_AUTH", "no authorization server advertised");
  assertOAuthUrl(authServer, "authorization server", options);

  let metadata: AuthorizationServerMetadata;
  if (oauth.authServerMetadataUrl) {
    const metadataUrl = assertOAuthUrl(
      oauth.authServerMetadataUrl,
      "authorization server metadata URL",
      options,
    );
    const result = await requestJson(
      metadataUrl.toString(),
      { method: "GET", headers: { accept: "application/json" } },
      options,
    );
    if (result.status !== 200 || !result.json || typeof result.json !== "object") {
      throw new ValetError("MCP_AUTH", `authorization server metadata HTTP ${result.status}`);
    }
    metadata = result.json as AuthorizationServerMetadata;
  } else {
    let found: AuthorizationServerMetadata | null = null;
    let lastError: unknown = null;
    for (const candidate of authorizationServerMetadataUrls(authServer)) {
      assertOAuthUrl(candidate, "authorization server metadata URL", options);
      try {
        const result = await requestJson(
          candidate,
          { method: "GET", headers: { accept: "application/json" } },
          options,
        );
        if (result.status !== 200 || !result.json || typeof result.json !== "object") {
          lastError = new ValetError(
            "MCP_AUTH",
            `authorization server metadata HTTP ${result.status}`,
          );
          continue;
        }
        const parsed = result.json as AuthorizationServerMetadata;
        if (parsed.issuer !== authServer) {
          throw new ValetError(
            "MCP_AUTH",
            "authorization server metadata issuer does not match discovery URL",
          );
        }
        found = parsed;
        break;
      } catch (error) {
        if (
          error instanceof ValetError &&
          error.code === "MCP_AUTH" &&
          error.message.includes("issuer does not match")
        ) {
          throw error;
        }
        lastError = error;
      }
    }
    if (!found) {
      throw lastError instanceof ValetError
        ? lastError
        : new ValetError(
            "MCP_AUTH",
            `authorization server metadata unavailable: ${errorMessage(lastError ?? "not found")}`,
          );
    }
    metadata = found;
  }
  const discovery = validateAuthorizationServerMetadata(metadata, authServer, options);
  const resource =
    typeof prm.resource === "string" && prm.resource.trim()
      ? prm.resource
      : (() => {
          const parsed = new URL(config.url);
          parsed.hash = "";
          return parsed.toString();
        })();
  discovery.resource = resource;
  const scopes = Array.isArray(prm.scopes_supported)
    ? prm.scopes_supported.filter((entry): entry is string => typeof entry === "string")
    : [];
  discovery.scope =
    oauth.scope?.trim() || challenge.scope || (scopes.length > 0 ? scopes.join(" ") : undefined);
  return discovery;
};

const parseStateFile = (path: string): OAuthState | null => {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ValetError("MCP_AUTH_STATE", `cannot read oauth state: ${errorMessage(error)}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new ValetError("MCP_AUTH_STATE", "oauth state file is not private");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path, "utf8"));
  } catch {
    throw new ValetError("MCP_AUTH_STATE", "oauth state file is malformed");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValetError("MCP_AUTH_STATE", "oauth state file is malformed");
  }
  const state = parsed as Partial<OAuthState>;
  if (
    state.version !== 1 ||
    typeof state.bindingHash !== "string" ||
    typeof state.issuer !== "string" ||
    typeof state.resource !== "string" ||
    typeof state.authorizationEndpoint !== "string" ||
    typeof state.tokenEndpoint !== "string"
  ) {
    throw new ValetError("MCP_AUTH_STATE", "oauth state file is malformed");
  }
  if (state.tokens !== undefined) {
    if (
      !state.tokens ||
      typeof state.tokens !== "object" ||
      typeof state.tokens.accessToken !== "string" ||
      typeof state.tokens.tokenType !== "string"
    ) {
      throw new ValetError("MCP_AUTH_STATE", "oauth state tokens are malformed");
    }
  }
  if (state.client !== undefined) {
    if (
      !state.client ||
      typeof state.client !== "object" ||
      typeof state.client.clientId !== "string" ||
      typeof state.client.redirectUri !== "string"
    ) {
      throw new ValetError("MCP_AUTH_STATE", "oauth state client is malformed");
    }
    const method = state.client.tokenEndpointAuthMethod;
    if (method !== "none" && method !== "client_secret_post" && method !== "client_secret_basic") {
      throw new ValetError("MCP_AUTH_STATE", "oauth state client is malformed");
    }
  }
  return state as OAuthState;
};

export const saveOAuthState = (server: string, state: OAuthState): void => {
  if (!isValidServerName(server)) throw new ValetError("MCP_CONFIG", "invalid server name");
  ensurePrivateDir(oauthDir());
  writeFileAtomicPrivate(oauthStatePath(server), `${JSON.stringify(state, null, 2)}\n`);
};

const boundState = (server: string, config: RemoteServerConfig): OAuthState | null => {
  const binding = oauthBindingHash(config);
  if (!binding) return null;
  const state = parseStateFile(oauthStatePath(server));
  if (!state) return null;
  if (state.bindingHash !== binding) return null;
  return state;
};

export const loadOAuthState = (server: string, config: RemoteServerConfig): OAuthState | null =>
  boundState(server, config);

const authRequired = (server: string): ValetError =>
  new ValetError(
    "MCP_AUTH_REQUIRED",
    `server ${server} requires OAuth authentication; run mcp-valet auth ${server}`,
  );

const SAFE_OAUTH_ERRORS = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "unsupported_response_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
  "invalid_token",
  "insufficient_scope",
  "login_required",
  "consent_required",
  "interaction_required",
]);

const safeOAuthErrorCode = (value: unknown): string | undefined =>
  typeof value === "string" && SAFE_OAUTH_ERRORS.has(value) ? value : undefined;

type TokenClientAuth = {
  method: TokenEndpointAuthMethod;
  clientId: string;
  clientSecret?: string;
};

const formEncode = (value: string): string =>
  new URLSearchParams([["value", value]]).toString().slice("value=".length);

const tokenRequest = async (
  tokenEndpoint: string,
  params: Record<string, string>,
  client: TokenClientAuth,
  options: RequestContext,
): Promise<OAuthTokens> => {
  const body = { ...params };
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (client.method === "client_secret_basic") {
    if (!client.clientSecret) {
      throw new ValetError("MCP_AUTH", "client_secret_basic requires a client secret");
    }
    headers.authorization = `Basic ${Buffer.from(
      `${formEncode(client.clientId)}:${formEncode(client.clientSecret)}`,
    ).toString("base64")}`;
  } else {
    body.client_id = client.clientId;
    if (client.method === "client_secret_post") {
      if (!client.clientSecret) {
        throw new ValetError("MCP_AUTH", "client_secret_post requires a client secret");
      }
      body.client_secret = client.clientSecret;
    }
  }
  const result = await requestJson(
    tokenEndpoint,
    {
      method: "POST",
      headers,
      body: new URLSearchParams(body).toString(),
    },
    options,
  );
  if (result.status < 200 || result.status >= 300) {
    const errorCode =
      result.json && typeof result.json === "object"
        ? safeOAuthErrorCode((result.json as { error?: unknown }).error)
        : undefined;
    throw new ValetError(
      "MCP_AUTH",
      `token endpoint HTTP ${result.status}${errorCode ? `: ${errorCode}` : ""}`,
    );
  }
  if (!result.json || typeof result.json !== "object") {
    throw new ValetError("MCP_AUTH", "token endpoint returned invalid JSON");
  }
  const token = result.json as Record<string, unknown>;
  if (typeof token.access_token !== "string" || !token.access_token) {
    throw new ValetError("MCP_AUTH", "token endpoint response has no access token");
  }
  if (typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer") {
    throw new ValetError("MCP_AUTH", "token endpoint returned a non-bearer token");
  }
  const expiresAt =
    typeof token.expires_in === "number" && Number.isFinite(token.expires_in)
      ? Date.now() + token.expires_in * 1000
      : undefined;
  return {
    accessToken: token.access_token,
    tokenType: "Bearer",
    ...(typeof token.refresh_token === "string" && token.refresh_token
      ? { refreshToken: token.refresh_token }
      : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(typeof token.scope === "string" ? { scope: token.scope } : {}),
  };
};

export const refreshOAuthTokens = async (
  server: string,
  config: RemoteServerConfig,
  options: RequestContext = {},
): Promise<OAuthTokens> => {
  const state = boundState(server, config);
  if (!state?.tokens?.refreshToken) throw authRequired(server);
  const oauth = expandedOAuth(config);
  if (!oauth) throw authRequired(server);
  const clientId = state.client?.clientId ?? oauth.clientId;
  if (!clientId) throw authRequired(server);
  const clientSecret = state.client?.clientSecret ?? oauth.clientSecret;
  const method =
    state.client?.tokenEndpointAuthMethod ?? (clientSecret ? "client_secret_post" : "none");
  const params: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: state.tokens.refreshToken,
    resource: state.resource,
  };
  const scope = state.tokens.scope ?? oauth.scope;
  if (scope) params.scope = scope;
  let refreshed: OAuthTokens;
  try {
    refreshed = await tokenRequest(
      state.tokenEndpoint,
      params,
      { method, clientId, ...(clientSecret ? { clientSecret } : {}) },
      options,
    );
  } catch (error) {
    if (error instanceof ValetError && error.code === "MCP_TIMEOUT") throw error;
    throw new ValetError(
      "MCP_AUTH_REQUIRED",
      `server ${server} OAuth refresh failed (${errorMessage(error)}); run mcp-valet auth ${server}`,
    );
  }
  const nextTokens: OAuthTokens = {
    ...refreshed,
    ...(refreshed.refreshToken === undefined && state.tokens.refreshToken
      ? { refreshToken: state.tokens.refreshToken }
      : {}),
    ...(refreshed.scope === undefined && scope ? { scope } : {}),
  };
  saveOAuthState(server, { ...state, tokens: nextTokens });
  return nextTokens;
};

export interface BearerTokenSource {
  getBearerToken(forceRefresh?: boolean, signal?: AbortSignal): Promise<string>;
}

export class OAuthClient implements BearerTokenSource {
  private readonly server: string;
  private readonly config: RemoteServerConfig;
  private readonly policy: RequestContext;
  private readonly onSecret?: (value: string) => void;
  private refreshing: {
    promise: Promise<string>;
    controller: AbortController;
    waiters: number;
  } | null = null;

  constructor(
    server: string,
    config: RemoteServerConfig,
    options: UrlPolicyOptions & { onSecret?: (value: string) => void } = {},
  ) {
    this.server = server;
    this.config = config;
    this.policy = options;
    this.onSecret = options.onSecret;
  }

  private reportTokens(tokens: OAuthTokens): void {
    this.onSecret?.(tokens.accessToken);
    if (tokens.refreshToken) this.onSecret?.(tokens.refreshToken);
  }

  private reportState(state: OAuthState): void {
    if (state.client?.clientSecret) this.onSecret?.(state.client.clientSecret);
    if (state.tokens) this.reportTokens(state.tokens);
  }

  async getBearerToken(forceRefresh = false, signal?: AbortSignal): Promise<string> {
    const state = boundState(this.server, this.config);
    if (!state?.tokens) throw authRequired(this.server);
    this.reportState(state);
    const { tokens } = state;
    const expiring =
      tokens.expiresAt !== undefined && tokens.expiresAt - REFRESH_SKEW_MS <= Date.now();
    if (forceRefresh || expiring) return await this.refresh(signal);
    return tokens.accessToken;
  }

  private refresh(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return Promise.reject(abortError());
    let entry = this.refreshing;
    if (!entry) {
      const controller = new AbortController();
      const promise = refreshOAuthTokens(this.server, this.config, {
        ...this.policy,
        signal: controller.signal,
      })
        .then((tokens) => {
          this.reportTokens(tokens);
          return tokens.accessToken;
        })
        .finally(() => {
          if (this.refreshing?.promise === promise) this.refreshing = null;
        });
      entry = { promise, controller, waiters: 0 };
      this.refreshing = entry;
    }
    const current = entry;
    current.waiters += 1;
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const release = (): void => {
        if (settled) return;
        settled = true;
        current.waiters -= 1;
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        release();
        reject(abortError());
        if (current.waiters === 0) {
          if (this.refreshing === current) this.refreshing = null;
          current.controller.abort();
        }
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      current.promise.then(
        (value) => {
          if (settled) return;
          release();
          resolve(value);
        },
        (error) => {
          if (settled) return;
          release();
          reject(error);
        },
      );
    });
  }
}

export const oauthLogout = (server: string): boolean => {
  if (!isValidServerName(server)) throw new ValetError("MCP_CONFIG", "invalid server name");
  try {
    fs.unlinkSync(oauthStatePath(server));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

export type OAuthLoginOptions = UrlPolicyOptions & {
  openBrowser?: (url: string) => void;
  noBrowser?: boolean;
  timeoutMs?: number;
  log?: (line: string) => void;
  readCallback?: (prompt: string) => Promise<string>;
};

export type OAuthLoginResult = {
  server: string;
  issuer: string;
  resource: string;
  scope?: string;
  expiresAt?: number;
};

export const browserCommand = (
  url: string,
  platform: NodeJS.Platform = process.platform,
): { bin: string; args: string[] } | null => {
  if (/[\r\n\0]/.test(url)) return null;
  if (platform === "darwin") return { bin: "open", args: [url] };
  if (platform === "win32") {
    if (/["\s]/.test(url)) return null;
    return { bin: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] };
  }
  return { bin: "xdg-open", args: [url] };
};

const openSystemBrowser = (url: string): void => {
  const command = browserCommand(url);
  if (!command) return;
  try {
    const child = spawn(command.bin, command.args, {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* the URL was printed; the user can open it manually */
  }
};

const listenCallback = (
  port: number,
  pathname: string,
): Promise<{
  server: http.Server;
  port: number;
  callback: Promise<CallbackResult>;
}> =>
  new Promise((resolve, reject) => {
    let resolveCallback!: (value: CallbackResult) => void;
    let settled = false;
    const callback = new Promise<CallbackResult>((res) => {
      resolveCallback = res;
    });
    const source = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method !== "GET" || url.pathname !== pathname) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found\n");
        return;
      }
      const result: CallbackResult = {
        ...(url.searchParams.get("code")
          ? { code: url.searchParams.get("code") ?? undefined }
          : {}),
        ...(url.searchParams.get("error")
          ? { error: url.searchParams.get("error") ?? undefined }
          : {}),
        ...(url.searchParams.get("state")
          ? { state: url.searchParams.get("state") ?? undefined }
          : {}),
        ...(url.searchParams.get("iss") ? { iss: url.searchParams.get("iss") ?? undefined } : {}),
      };
      res.writeHead(result.error || !result.code ? 400 : 200, {
        "content-type": "text/plain",
      });
      res.end(
        result.error || !result.code
          ? "mcp-valet: authorization failed\n"
          : "mcp-valet: authorization complete; you can close this tab.\n",
      );
      if (!settled) {
        settled = true;
        resolveCallback(result);
      }
    });
    source.on("error", (error) => reject(error));
    source.listen(port, "127.0.0.1", () => {
      const address = source.address();
      if (!address || typeof address === "string") {
        source.close();
        reject(new ValetError("MCP_AUTH", "could not bind OAuth callback listener"));
        return;
      }
      resolve({ server: source, port: address.port, callback });
    });
  });

const checkAuthMethod = (discovery: OAuthDiscovered, method: TokenEndpointAuthMethod): void => {
  const supported = discovery.tokenEndpointAuthMethods ?? ["client_secret_basic"];
  if (!supported.includes(method)) {
    throw new ValetError(
      "MCP_AUTH",
      `authorization server does not support token endpoint auth method ${method}`,
    );
  }
};

const chooseSecretAuthMethod = (discovery: OAuthDiscovered): TokenEndpointAuthMethod => {
  const supported = discovery.tokenEndpointAuthMethods ?? ["client_secret_basic"];
  if (supported.includes("client_secret_post")) return "client_secret_post";
  if (supported.includes("client_secret_basic")) return "client_secret_basic";
  throw new ValetError(
    "MCP_AUTH",
    "authorization server does not support token endpoint auth method client_secret_post or client_secret_basic",
  );
};

const sameSecret = (left: string | undefined, right: string): boolean => {
  if (!left) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const queryCallback = (params: URLSearchParams): CallbackResult => {
  const out: CallbackResult = {};
  const code = params.get("code");
  const error = params.get("error");
  const state = params.get("state");
  const iss = params.get("iss");
  if (code !== null) {
    if (!code || code.length > 4096) throw new ValetError("MCP_AUTH", "invalid authorization code");
    out.code = code;
  }
  if (error !== null) out.error = error.slice(0, 200);
  if (state !== null) out.state = state;
  if (iss !== null) out.iss = iss;
  if (!out.code && !out.error) {
    throw new ValetError("MCP_AUTH", "authorization response has no code");
  }
  return out;
};

const parsePastedCallback = (raw: string, redirectUri: string): CallbackResult => {
  const text = raw.trim();
  if (!text) throw new ValetError("MCP_AUTH", "empty authorization response");
  let out: CallbackResult;
  if (text.startsWith("http://") || text.startsWith("https://")) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new ValetError("MCP_AUTH", "invalid authorization response URL");
    }
    const expected = new URL(redirectUri);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
      throw new ValetError("MCP_AUTH", "authorization response URL does not match redirect_uri");
    }
    out = queryCallback(url.searchParams);
  } else if (/(?:^|&)(?:code|error)=/.test(text.replace(/^\?/, ""))) {
    out = queryCallback(new URLSearchParams(text.replace(/^\?/, "")));
  } else {
    throw new ValetError("MCP_AUTH", "paste the full redirect URL including code and state");
  }
  if (!out.state) throw new ValetError("MCP_AUTH", "authorization response missing state");
  return out;
};

const readPastedCallback = (
  prompt: string,
  readCallback: ((prompt: string) => Promise<string>) | undefined,
  signal: AbortSignal,
): Promise<string> => {
  if (readCallback) return readCallback(prompt);
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("MCP operation aborted"));
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rl.close();
      reject(new Error("MCP operation aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    rl.once("line", (line) => {
      if (settled) return;
      settled = true;
      cleanup();
      rl.close();
      resolve(line);
    });
    rl.once("close", () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ValetError("MCP_AUTH", "authorization response input closed"));
    });
  });
};

export const oauthLogin = async (
  server: string,
  config: RemoteServerConfig,
  options: OAuthLoginOptions = {},
): Promise<OAuthLoginResult> => {
  if (!isValidServerName(server)) throw new ValetError("MCP_CONFIG", "invalid server name");
  if (!config.oauth) throw new ValetError("MCP_CONFIG", `server ${server} has no oauth config`);
  const oauth: ExpandedOAuthConfig | undefined = expandedOAuth(config);
  if (!oauth) throw new ValetError("MCP_CONFIG", `server ${server} has no oauth config`);
  const log = options.log ?? (() => {});
  const discovery = await discoverOAuth(config, options);
  const bindingHash = oauthBindingHash(config);
  if (!bindingHash) throw new ValetError("MCP_CONFIG", `server ${server} has no oauth config`);
  const existing = boundState(server, config);
  const loopbackRedirect =
    oauth.redirectUri === undefined || isLoopbackRedirectUri(oauth.redirectUri);
  if (
    loopbackRedirect &&
    oauth.redirectUri &&
    oauth.callbackPort !== undefined &&
    new URL(oauth.redirectUri).port !== String(oauth.callbackPort)
  ) {
    throw new ValetError(
      "MCP_CONFIG",
      "oauth.callback_port does not match oauth.redirect_uri port",
    );
  }

  let preferredPort = 0;
  let preferredPath = "/callback";
  if (loopbackRedirect) {
    if (oauth.redirectUri) {
      const parsed = new URL(oauth.redirectUri);
      preferredPort = Number(parsed.port || 80);
      preferredPath = parsed.pathname || "/";
    } else if (oauth.callbackPort !== undefined) {
      preferredPort = oauth.callbackPort;
    } else if (existing?.client?.redirectUri) {
      try {
        const parsed = new URL(existing.client.redirectUri);
        preferredPort = Number(parsed.port || 80);
        preferredPath = parsed.pathname || "/";
      } catch {
        preferredPort = 0;
      }
    }
  }

  let listener: Awaited<ReturnType<typeof listenCallback>> | null = null;
  if (loopbackRedirect) {
    try {
      listener = await listenCallback(preferredPort, preferredPath);
    } catch (error) {
      if (oauth.redirectUri || oauth.callbackPort !== undefined) throw error;
      listener = await listenCallback(0, preferredPath);
    }
  }
  const redirectUri = oauth.redirectUri ?? `http://127.0.0.1:${listener?.port}${preferredPath}`;

  try {
    let stateBase = existing?.issuer === discovery.issuer ? existing : undefined;
    if (existing && !stateBase) {
      if (oauth.clientId) {
        throw new ValetError(
          "MCP_AUTH",
          "oauth authorization server changed; pre-registered client_id cannot be reused",
        );
      }
    }
    let client: OAuthClientRegistration;
    if (oauth.clientId) {
      const method = oauth.clientSecret ? chooseSecretAuthMethod(discovery) : "none";
      checkAuthMethod(discovery, method);
      client = {
        clientId: oauth.clientId,
        ...(oauth.clientSecret ? { clientSecret: oauth.clientSecret } : {}),
        redirectUri,
        tokenEndpointAuthMethod: method,
      };
    } else if (stateBase?.client && stateBase.client.redirectUri === redirectUri) {
      client = stateBase.client;
    } else {
      if (!discovery.registrationEndpoint) {
        throw new ValetError(
          "MCP_AUTH",
          "authorization server supports neither a configured client_id nor dynamic client registration (Client ID Metadata Documents are not supported yet)",
        );
      }
      const supportedMethods = discovery.tokenEndpointAuthMethods ?? ["client_secret_basic"];
      const dcrMethod: TokenEndpointAuthMethod = supportedMethods.includes("none")
        ? "none"
        : supportedMethods.includes("client_secret_post")
          ? "client_secret_post"
          : supportedMethods.includes("client_secret_basic")
            ? "client_secret_basic"
            : "none";
      checkAuthMethod(discovery, dcrMethod);
      const registration = await requestJson(
        discovery.registrationEndpoint,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            client_name: "mcp-valet",
            application_type: "native",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: dcrMethod,
          }),
        },
        options,
      );
      if (registration.status < 200 || registration.status >= 300) {
        throw new ValetError("MCP_AUTH", `dynamic client registration HTTP ${registration.status}`);
      }
      if (!registration.json || typeof registration.json !== "object") {
        throw new ValetError("MCP_AUTH", "dynamic client registration returned invalid JSON");
      }
      const registered = registration.json as Record<string, unknown>;
      if (typeof registered.client_id !== "string" || !registered.client_id) {
        throw new ValetError("MCP_AUTH", "dynamic client registration returned no client_id");
      }
      if (
        Array.isArray(registered.redirect_uris) &&
        !registered.redirect_uris.includes(redirectUri)
      ) {
        throw new ValetError(
          "MCP_AUTH",
          "dynamic client registration did not accept the redirect URI",
        );
      }
      if (
        (dcrMethod === "client_secret_post" || dcrMethod === "client_secret_basic") &&
        (typeof registered.client_secret !== "string" || !registered.client_secret)
      ) {
        throw new ValetError(
          "MCP_AUTH",
          `dynamic client registration returned no client_secret for ${dcrMethod}`,
        );
      }
      client = {
        clientId: registered.client_id,
        ...(typeof registered.client_secret === "string" && registered.client_secret
          ? { clientSecret: registered.client_secret }
          : {}),
        redirectUri,
        tokenEndpointAuthMethod: dcrMethod,
      };
      stateBase = undefined;
    }

    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const stateValue = crypto.randomBytes(24).toString("base64url");
    const authUrl = new URL(discovery.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", stateValue);
    authUrl.searchParams.set("resource", discovery.resource);
    if (discovery.scope) authUrl.searchParams.set("scope", discovery.scope);
    log(`open this URL to authorize mcp-valet for ${server}:\n${authUrl.toString()}`);
    if (!options.noBrowser) (options.openBrowser ?? openSystemBrowser)(authUrl.toString());

    const timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const abort = new AbortController();
    let callback: CallbackResult;
    try {
      const refusal = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new ValetError("MCP_TIMEOUT", "OAuth login timed out"));
        }, timeoutMs);
        timer.unref?.();
      });
      if (listener) {
        callback = await Promise.race([listener.callback, refusal]);
      } else {
        log("paste the full redirect URL including code and state:");
        const pasted = await Promise.race([
          readPastedCallback(
            "paste the full redirect URL including code and state:",
            options.readCallback,
            abort.signal,
          ),
          refusal,
        ]);
        callback = parsePastedCallback(pasted, redirectUri);
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (callback.iss !== undefined && callback.iss !== discovery.issuer) {
      throw new ValetError("MCP_AUTH", "authorization response issuer mismatch");
    }
    if (callback.iss === undefined && discovery.authorizationResponseIssSupported) {
      throw new ValetError("MCP_AUTH", "authorization response is missing required iss parameter");
    }
    if (!sameSecret(callback.state, stateValue)) {
      throw new ValetError("MCP_AUTH", "authorization response state mismatch");
    }
    if (callback.error) {
      const code = safeOAuthErrorCode(callback.error);
      throw new ValetError("MCP_AUTH", `authorization failed${code ? `: ${code}` : ""}`);
    }
    if (!callback.code) {
      throw new ValetError("MCP_AUTH", "authorization callback missing code");
    }
    const params: Record<string, string> = {
      grant_type: "authorization_code",
      code: callback.code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: discovery.resource,
    };
    if (discovery.scope) params.scope = discovery.scope;
    const tokens = await tokenRequest(
      discovery.tokenEndpoint,
      params,
      {
        method: client.tokenEndpointAuthMethod,
        clientId: client.clientId,
        ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
      },
      options,
    );
    const merged: OAuthTokens = {
      ...tokens,
      ...(tokens.scope === undefined && discovery.scope ? { scope: discovery.scope } : {}),
      ...(tokens.refreshToken === undefined && stateBase?.tokens?.refreshToken
        ? { refreshToken: stateBase.tokens.refreshToken }
        : {}),
    };
    const storedClient: OAuthClientRegistration = oauth.clientId
      ? {
          clientId: client.clientId,
          redirectUri: client.redirectUri,
          tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
        }
      : client;
    const state: OAuthState = {
      version: 1,
      bindingHash,
      issuer: discovery.issuer,
      resource: discovery.resource,
      authorizationEndpoint: discovery.authorizationEndpoint,
      tokenEndpoint: discovery.tokenEndpoint,
      ...(discovery.registrationEndpoint
        ? { registrationEndpoint: discovery.registrationEndpoint }
        : {}),
      client: storedClient,
      tokens: merged,
    };
    saveOAuthState(server, state);
    return {
      server,
      issuer: discovery.issuer,
      resource: discovery.resource,
      ...(merged.scope ? { scope: merged.scope } : {}),
      ...(merged.expiresAt !== undefined ? { expiresAt: merged.expiresAt } : {}),
    };
  } finally {
    listener?.server.close();
  }
};

export const _internal = {
  parseWwwAuthenticate,
  wellKnownProtectedResourceUrls,
  authorizationServerMetadataUrls,
  tokenRequest,
  browserCommand,
  resolvePinnedAddress,
  resolvePinnedAddresses,
  safeRequest,
  safeOAuthErrorCode,
};
