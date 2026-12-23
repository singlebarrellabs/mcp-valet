import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ConfigError, errorMessage } from "./errors.ts";
import { parseJsonc } from "./jsonc.ts";
import { configPath } from "./paths.ts";

export type CommonServerConfig = {
  enabled: boolean;
  idleTimeoutMs: number;
  timeoutMs: number;
  initTimeoutMs: number;
  maxConcurrent: number;
  maxQueued: number;
  parkAfterFailures: number;
  parkedRetryMs: number;
  maxLifetimeMs: number;
  maxRetries: number;
  retryBackoffMs: number;
  sanitizeResults: boolean;
  toolInclude?: string[];
  toolExclude?: string[];
};

export type LocalServerConfig = CommonServerConfig & {
  type: "local";
  command: string[];
  cwd: string;
  env: Record<string, string>;
};

export type OAuthConfig = {
  client_id?: string;
  client_secret?: string;
  scope?: string;
  callback_port?: number;
  redirect_uri?: string;
  auth_server_metadata_url?: string;
};

export type RemoteServerConfig = CommonServerConfig & {
  type: "remote";
  url: string;
  headers: Record<string, string>;
  transport: "http" | "sse";
  oauth?: OAuthConfig;
};

export type ServerConfig = LocalServerConfig | RemoteServerConfig;
export type ValetConfig = { servers: Record<string, ServerConfig> };

export type ToolDef = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: unknown;
  [key: string]: unknown;
};

export const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export const isValidServerName = (name: string): boolean =>
  SERVER_NAME_PATTERN.test(name) && !name.includes("__");

const COMMON_DEFAULTS = {
  enabled: true,
  idleTimeoutMs: 300_000,
  timeoutMs: 300_000,
  initTimeoutMs: 60_000,
  maxConcurrent: 4,
  maxQueued: 16,
  parkAfterFailures: 3,
  parkedRetryMs: 300_000,
  maxLifetimeMs: 0,
  maxRetries: 1,
  retryBackoffMs: 200,
  sanitizeResults: true,
} as const;

const COMMON_KEYS = new Set([...Object.keys(COMMON_DEFAULTS), "toolInclude", "toolExclude"]);
const LOCAL_KEYS = new Set([...COMMON_KEYS, "type", "command", "cwd", "env", "environment"]);
const REMOTE_KEYS = new Set([...COMMON_KEYS, "type", "url", "headers", "transport", "oauth"]);
const OAUTH_KEYS = new Set([
  "client_id",
  "client_secret",
  "scope",
  "callback_port",
  "redirect_uri",
  "auth_server_metadata_url",
]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

export const isLoopbackRedirectUri = (value: string): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "http:" &&
    LOOPBACK_HOSTS.has(parsed.hostname) &&
    !parsed.username &&
    !parsed.password &&
    !parsed.hash
  );
};

export const hasAuthorizationHeader = (headers: Record<string, string>): boolean =>
  Object.keys(headers).some((key) => key.toLowerCase() === "authorization");

const normalizeOAuth = (server: string, value: unknown): OAuthConfig => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`server ${server}: oauth must be an object`);
  }
  const raw = value as Record<string, unknown>;
  assertKnownKeys(server, raw, OAUTH_KEYS);
  const out: OAuthConfig = {};
  const stringField = (field: keyof OAuthConfig, requiredNonEmpty: boolean): void => {
    const entry = raw[field];
    if (entry === undefined) return;
    if (typeof entry !== "string" || (requiredNonEmpty && entry.trim() === "")) {
      throw new ConfigError(`server ${server}: oauth.${field} must be a non-empty string`);
    }
    (out as Record<string, unknown>)[field] = entry;
  };
  stringField("client_id", true);
  stringField("client_secret", true);
  stringField("scope", false);
  stringField("redirect_uri", true);
  stringField("auth_server_metadata_url", true);
  if (raw.callback_port !== undefined) {
    if (
      typeof raw.callback_port !== "number" ||
      !Number.isInteger(raw.callback_port) ||
      raw.callback_port < 1 ||
      raw.callback_port > 65535
    ) {
      throw new ConfigError(`server ${server}: oauth.callback_port must be an integer 1-65535`);
    }
    out.callback_port = raw.callback_port;
  }
  if (out.redirect_uri !== undefined && !isLoopbackRedirectUri(out.redirect_uri)) {
    let parsed: URL;
    try {
      parsed = new URL(out.redirect_uri);
    } catch {
      throw new ConfigError(`server ${server}: oauth.redirect_uri is invalid`);
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) {
      throw new ConfigError(
        `server ${server}: oauth.redirect_uri must be a loopback http:// URL or an https:// URL`,
      );
    }
    if (out.client_id === undefined) {
      throw new ConfigError(
        `server ${server}: non-loopback oauth.redirect_uri requires oauth.client_id`,
      );
    }
  }
  if (out.auth_server_metadata_url !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(out.auth_server_metadata_url);
    } catch {
      throw new ConfigError(`server ${server}: oauth.auth_server_metadata_url is invalid`);
    }
    if (parsed.protocol !== "https:") {
      throw new ConfigError(
        `server ${server}: oauth.auth_server_metadata_url must be an https:// URL`,
      );
    }
  }
  return out;
};

const assertKnownKeys = (
  server: string,
  raw: Record<string, unknown>,
  allowed: Set<string>,
): void => {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new ConfigError(`server ${server}: unknown field ${key}`);
  }
};

const integerField = (
  server: string,
  field: string,
  value: unknown,
  fallback: number,
  min: number,
  max?: number,
): number => {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < min ||
    (max !== undefined && value > max)
  ) {
    const range = max === undefined ? `>= ${min}` : `between ${min} and ${max}`;
    throw new ConfigError(`server ${server}: ${field} must be an integer ${range}`);
  }
  return value;
};

const stringMap = (server: string, field: string, value: unknown): Record<string, string> => {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`server ${server}: ${field} must be an object of strings`);
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      throw new ConfigError(`server ${server}: ${field}.${key} must be a string`);
    }
    out[key] = entry;
  }
  return out;
};

const boolField = (server: string, field: string, value: unknown, fallback: boolean): boolean => {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new ConfigError(`server ${server}: ${field} must be a boolean`);
  }
  return value;
};

const stringListField = (server: string, field: string, value: unknown): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError(`server ${server}: ${field} must be a non-empty array of strings`);
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !entry) {
      throw new ConfigError(`server ${server}: ${field} entries must be non-empty strings`);
    }
    out.push(entry);
  }
  return out;
};

const globToRegExp = (pattern: string): RegExp => {
  let source = "^";
  for (const char of pattern) {
    if (char === "*") source += ".*";
    else if (char === "?") source += ".";
    else source += char.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  }
  return new RegExp(`${source}$`, "su");
};

export const toolAllowed = (
  name: string,
  config: Pick<CommonServerConfig, "toolInclude" | "toolExclude">,
): boolean => {
  const include = config.toolInclude;
  const exclude = config.toolExclude;
  if (include !== undefined) {
    const matches = include.some((pattern) => globToRegExp(pattern).test(name));
    if (matches) return true;
  }
  if (exclude?.some((pattern) => globToRegExp(pattern).test(name))) {
    return false;
  }
  return include === undefined;
};

export const filterTools = (tools: ToolDef[], config: ServerConfig): ToolDef[] => {
  if (config.toolInclude === undefined && config.toolExclude === undefined) return tools;
  return tools.filter((tool) => toolAllowed(tool.name, config));
};

const isShimCommand = (command: string[]): boolean => {
  if (command.length < 2) return false;
  return path.basename(command[0]) === "mcp-valet" && command[1] === "shim";
};

const normalizeCommon = (server: string, raw: Record<string, unknown>): CommonServerConfig => {
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new ConfigError(`server ${server}: enabled must be a boolean`);
  }
  const toolInclude = stringListField(server, "toolInclude", raw.toolInclude);
  const toolExclude = stringListField(server, "toolExclude", raw.toolExclude);
  return {
    enabled: raw.enabled === undefined ? COMMON_DEFAULTS.enabled : raw.enabled,
    idleTimeoutMs: integerField(
      server,
      "idleTimeoutMs",
      raw.idleTimeoutMs,
      COMMON_DEFAULTS.idleTimeoutMs,
      0,
    ),
    timeoutMs: integerField(server, "timeoutMs", raw.timeoutMs, COMMON_DEFAULTS.timeoutMs, 0),
    initTimeoutMs: integerField(
      server,
      "initTimeoutMs",
      raw.initTimeoutMs,
      COMMON_DEFAULTS.initTimeoutMs,
      1,
    ),
    maxConcurrent: integerField(
      server,
      "maxConcurrent",
      raw.maxConcurrent,
      COMMON_DEFAULTS.maxConcurrent,
      1,
    ),
    maxQueued: integerField(server, "maxQueued", raw.maxQueued, COMMON_DEFAULTS.maxQueued, 0),
    parkAfterFailures: integerField(
      server,
      "parkAfterFailures",
      raw.parkAfterFailures,
      COMMON_DEFAULTS.parkAfterFailures,
      0,
    ),
    parkedRetryMs: integerField(
      server,
      "parkedRetryMs",
      raw.parkedRetryMs,
      COMMON_DEFAULTS.parkedRetryMs,
      0,
    ),
    maxLifetimeMs: integerField(
      server,
      "maxLifetimeMs",
      raw.maxLifetimeMs,
      COMMON_DEFAULTS.maxLifetimeMs,
      0,
      2_147_483_647,
    ),
    maxRetries: integerField(server, "maxRetries", raw.maxRetries, COMMON_DEFAULTS.maxRetries, 0),
    retryBackoffMs: integerField(
      server,
      "retryBackoffMs",
      raw.retryBackoffMs,
      COMMON_DEFAULTS.retryBackoffMs,
      0,
      2_147_483_647,
    ),
    sanitizeResults: boolField(
      server,
      "sanitizeResults",
      raw.sanitizeResults,
      COMMON_DEFAULTS.sanitizeResults,
    ),
    ...(toolInclude === undefined ? {} : { toolInclude }),
    ...(toolExclude === undefined ? {} : { toolExclude }),
  };
};

const normalizeServer = (server: string, rawValue: unknown): ServerConfig => {
  if (!isValidServerName(server)) {
    throw new ConfigError(
      `server ${server}: name must match ${SERVER_NAME_PATTERN.source} and must not contain __`,
    );
  }
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
    throw new ConfigError(`server ${server}: config must be an object`);
  }
  const raw = rawValue as Record<string, unknown>;
  const rawType = raw.type;
  if (rawType !== undefined && rawType !== "local" && rawType !== "remote") {
    throw new ConfigError(`server ${server}: type must be local or remote`);
  }
  const hasCommand = raw.command !== undefined;
  const hasUrl = raw.url !== undefined;
  if (hasCommand && hasUrl)
    throw new ConfigError(`server ${server}: cannot set both command and url`);
  const type = rawType ?? (hasUrl ? "remote" : "local");
  if (type === "remote") {
    assertKnownKeys(server, raw, REMOTE_KEYS);
    if (typeof raw.url !== "string" || !raw.url.trim()) {
      throw new ConfigError(`server ${server}: remote config needs url`);
    }
    let parsed: URL;
    try {
      parsed = new URL(raw.url);
    } catch {
      throw new ConfigError(`server ${server}: url is invalid`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ConfigError(`server ${server}: url must be http or https`);
    }
    if (raw.transport !== undefined && raw.transport !== "http" && raw.transport !== "sse") {
      throw new ConfigError(`server ${server}: transport must be http or sse`);
    }
    const headers = stringMap(server, "headers", raw.headers);
    const oauth = raw.oauth === undefined ? undefined : normalizeOAuth(server, raw.oauth);
    if (oauth && hasAuthorizationHeader(headers)) {
      throw new ConfigError(
        `server ${server}: oauth cannot be combined with an Authorization header`,
      );
    }
    return {
      type: "remote",
      ...normalizeCommon(server, raw),
      url: raw.url,
      headers,
      transport: (raw.transport as "http" | "sse" | undefined) ?? "http",
      ...(oauth === undefined ? {} : { oauth }),
    };
  }
  assertKnownKeys(server, raw, LOCAL_KEYS);
  if (raw.env !== undefined && raw.environment !== undefined) {
    throw new ConfigError(`server ${server}: set only one of env or environment`);
  }
  if (!Array.isArray(raw.command) || raw.command.length === 0) {
    throw new ConfigError(`server ${server}: local config needs non-empty command array`);
  }
  if (!raw.command.every((part) => typeof part === "string" && part.length > 0)) {
    throw new ConfigError(`server ${server}: command entries must be non-empty strings`);
  }
  const command = raw.command as string[];
  if (isShimCommand(command)) {
    throw new ConfigError(`server ${server}: command cannot resolve to mcp-valet shim`);
  }
  if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || !raw.cwd)) {
    throw new ConfigError(`server ${server}: cwd must be a non-empty string`);
  }
  return {
    type: "local",
    ...normalizeCommon(server, raw),
    command,
    cwd: (raw.cwd as string | undefined) ?? "",
    env: stringMap(server, "env", raw.env ?? raw.environment),
  };
};

export const parseConfig = (text: string): ValetConfig => {
  let raw: unknown;
  try {
    raw = parseJsonc(text, "config JSON");
  } catch (error) {
    throw new ConfigError(errorMessage(error));
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("config must be an object");
  }
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (key !== "servers") throw new ConfigError(`config: unknown top-level field ${key}`);
  }
  const serversRaw = (raw as Record<string, unknown>).servers;
  if (serversRaw === undefined) return { servers: {} };
  if (!serversRaw || typeof serversRaw !== "object" || Array.isArray(serversRaw)) {
    throw new ConfigError("config.servers must be an object");
  }
  const servers: Record<string, ServerConfig> = {};
  for (const [name, value] of Object.entries(serversRaw)) {
    servers[name] = normalizeServer(name, value);
  }
  return { servers };
};

export const loadConfig = (file = configPath()): ValetConfig => {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { servers: {} };
    throw new ConfigError(
      `cannot read config: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseConfig(text);
};

export const canonicalServerObject = (config: ServerConfig): Record<string, unknown> => {
  const common = {
    enabled: config.enabled,
    idleTimeoutMs: config.idleTimeoutMs,
    timeoutMs: config.timeoutMs,
    initTimeoutMs: config.initTimeoutMs,
    maxConcurrent: config.maxConcurrent,
    maxQueued: config.maxQueued,
    parkAfterFailures: config.parkAfterFailures,
    parkedRetryMs: config.parkedRetryMs,
    maxLifetimeMs: config.maxLifetimeMs,
    maxRetries: config.maxRetries,
    retryBackoffMs: config.retryBackoffMs,
    sanitizeResults: config.sanitizeResults,
    ...(config.toolInclude === undefined ? {} : { toolInclude: config.toolInclude }),
    ...(config.toolExclude === undefined ? {} : { toolExclude: config.toolExclude }),
  };
  if (config.type === "remote") {
    const headers = Object.fromEntries(
      Object.entries(config.headers).sort(([a], [b]) => a.localeCompare(b)),
    );
    const out: Record<string, unknown> = {
      type: "remote",
      url: config.url,
      headers,
      transport: config.transport,
      ...common,
    };
    if (config.oauth !== undefined) {
      const oauth: Record<string, unknown> = {};
      if (config.oauth.client_id !== undefined) oauth.client_id = config.oauth.client_id;
      if (config.oauth.client_secret !== undefined)
        oauth.client_secret = config.oauth.client_secret;
      if (config.oauth.scope !== undefined) oauth.scope = config.oauth.scope;
      if (config.oauth.callback_port !== undefined)
        oauth.callback_port = config.oauth.callback_port;
      if (config.oauth.redirect_uri !== undefined) oauth.redirect_uri = config.oauth.redirect_uri;
      if (config.oauth.auth_server_metadata_url !== undefined)
        oauth.auth_server_metadata_url = config.oauth.auth_server_metadata_url;
      out.oauth = oauth;
    }
    return out;
  }
  const env = Object.fromEntries(Object.entries(config.env).sort(([a], [b]) => a.localeCompare(b)));
  return { type: "local", command: config.command, cwd: config.cwd, env, ...common };
};

export const serverHash = (config: ServerConfig): string =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalServerObject(config)))
    .digest("hex");

export const expandEnvValue = (value: string, env: NodeJS.ProcessEnv = process.env): string => {
  return value.replace(/\{env:([^}]+)\}/g, (_match, name: string) => {
    const found = env[name];
    if (found === undefined) throw new ConfigError(`missing environment variable ${name}`);
    return found;
  });
};

export const expandedEnv = (
  config: LocalServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.env)) out[key] = expandEnvValue(value, env);
  return out;
};

export const expandedHeaders = (
  config: RemoteServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.headers)) out[key] = expandEnvValue(value, env);
  return out;
};

export type ExpandedOAuthConfig = {
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  callbackPort?: number;
  redirectUri?: string;
  authServerMetadataUrl?: string;
};

export const expandedOAuth = (
  config: RemoteServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): ExpandedOAuthConfig | undefined => {
  if (!config.oauth) return undefined;
  const out: ExpandedOAuthConfig = {};
  if (config.oauth.client_id !== undefined) {
    out.clientId = expandEnvValue(config.oauth.client_id, env);
  }
  if (config.oauth.client_secret !== undefined) {
    out.clientSecret = expandEnvValue(config.oauth.client_secret, env);
  }
  if (config.oauth.scope !== undefined) out.scope = config.oauth.scope;
  if (config.oauth.callback_port !== undefined) out.callbackPort = config.oauth.callback_port;
  if (config.oauth.redirect_uri !== undefined) out.redirectUri = config.oauth.redirect_uri;
  if (config.oauth.auth_server_metadata_url !== undefined) {
    out.authServerMetadataUrl = config.oauth.auth_server_metadata_url;
  }
  return out;
};

export const oauthBindingHash = (config: RemoteServerConfig): string | null => {
  if (!config.oauth) return null;
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ url: config.url, oauth: canonicalServerObject(config).oauth }))
    .digest("hex");
};

export const resolveCwd = (
  config: LocalServerConfig,
  canonicalConfigPath = configPath(),
): string => {
  if (!config.cwd) return path.dirname(canonicalConfigPath);
  return path.resolve(path.dirname(canonicalConfigPath), config.cwd);
};

export const resolveCommand = (
  config: LocalServerConfig,
  canonicalConfigPath = configPath(),
): string[] => {
  if (config.command.length === 0) return [];
  const [bin, ...args] = config.command;
  if (bin.includes("/") || bin.includes("\\")) {
    const cwd = resolveCwd(config, canonicalConfigPath);
    return [path.resolve(cwd, bin), ...args];
  }
  return [...config.command];
};
