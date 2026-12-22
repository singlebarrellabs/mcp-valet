import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  canonicalServerObject,
  isValidServerName,
  loadConfig,
  parseConfig,
  type ServerConfig,
  serverHash,
} from "./config.ts";
import {
  acquireExclusiveLock,
  type LockHandle,
  readJson,
  recordedLockOwnerAlive,
  removeFileIfExists,
} from "./daemon-control.ts";
import { ConfigError, errorMessage, ValetError } from "./errors.ts";
import {
  ensureDirExists,
  writeFileAtomicPrivate,
  writeFileAtomicTarget,
  writePrivateExclusive,
} from "./fs-utils.ts";
import { parseJsonc } from "./jsonc.ts";
import {
  backupsDir,
  configPath,
  ensurePrivateDir,
  journalPath,
  onboardingLockPath,
} from "./paths.ts";
import { getProcessInfo, isPidAlive, processMatches } from "./process-info.ts";

export type ClientName = "opencode" | "claude-code" | "cursor" | "vscode";
export const FIRST_WAVE_CLIENTS: ClientName[] = ["opencode", "claude-code", "cursor", "vscode"];

type CandidateStatus =
  "adopt" | "stub" | "invalid-name" | "invalid-shim" | "unsupported" | "malformed";

type Candidate = {
  client: ClientName;
  file: string;
  key: string;
  raw: Record<string, unknown>;
  status: CandidateStatus;
  reason?: string;
  canonical?: ServerConfig;
  warnings: string[];
};

export type ReportServer = {
  name: string;
  client: ClientName;
  file: string;
  action:
    | "add"
    | "already-adopted"
    | "unchanged"
    | "conflict"
    | "invalid-name"
    | "invalid-shim"
    | "unsupported"
    | "malformed";
  reason?: string;
};

export type PlanFile = {
  client: ClientName;
  file: string;
  entriesPath: string[];
  originalText: string;
  originalRoot: Record<string, unknown>;
  nextRoot: Record<string, unknown>;
  modified: boolean;
  rewrites: string[];
};

export type PlannedTarget = {
  logicalPath: string;
  path: string;
  existed: boolean;
  originalContent: string;
  newContent: string;
  backup?: string;
  temp?: string;
  phase: "pending" | "renamed";
};

export type OperationReport = {
  mode: "adopt" | "sync";
  dryRun: boolean;
  client?: ClientName;
  servers: ReportServer[];
  files: Array<{ file: string; client: ClientName; changes: string[] }>;
  conflicts: ReportServer[];
  warnings: string[];
  wrote: boolean;
  backups: string[];
  recoveredJournal?: boolean;
};

type Plan = {
  mode: "adopt" | "sync";
  client?: ClientName;
  servers: ReportServer[];
  files: PlanFile[];
  conflicts: ReportServer[];
  warnings: string[];
  canonicalExisting: Record<string, ServerConfig>;
  canonicalAdditions: Record<string, ServerConfig>;
  canonicalModified: boolean;
  recoveredJournal?: boolean;
};

type JournalTarget = {
  logicalPath: string;
  path: string;
  backup?: string;
  temp?: string;
  existed: boolean;
  phase: "pending" | "renamed";
  newHash: string;
  originalHash: string | null;
};

type Journal = {
  id: string;
  state: "in-progress";
  owner: { pid: number; startedAt: string; command: string };
  targets: JournalTarget[];
};

type Options = {
  cwd?: string;
  home?: string;
  canonicalConfig?: string;
};

const homeDir = (options: Options): string => options.home ?? os.homedir();
const projectDir = (options: Options): string => options.cwd ?? process.cwd();
const canonicalPath = (options: Options): string => options.canonicalConfig ?? configPath();

const adapterEntryPath = (client: ClientName): string[] => {
  if (client === "opencode") return ["mcp", "servers"];
  if (client === "vscode") return ["servers"];
  return ["mcpServers"];
};

const readEntryContainer = (
  root: Record<string, unknown>,
  entryPath: string[],
): Record<string, unknown> | null => {
  let current: unknown = root;
  for (const part of entryPath) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return null;
    current = (current as Record<string, unknown>)[part];
  }
  if (current === undefined) return null;
  if (!current || typeof current !== "object" || Array.isArray(current)) {
    throw new ConfigError(`${entryPath.join(".")} must be an object`);
  }
  return current as Record<string, unknown>;
};

const opencodeEntryPath = (root: Record<string, unknown>): string[] => {
  const mcp = root.mcp;
  if (mcp === undefined) return ["mcp", "servers"];
  if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) {
    throw new ConfigError("mcp must be an object");
  }
  const record = mcp as Record<string, unknown>;
  if (record.servers !== undefined) return ["mcp", "servers"];
  const legacyKeys = Object.keys(record).filter((key) => key !== "timeout");
  return legacyKeys.length > 0 ? ["mcp"] : ["mcp", "servers"];
};

const adapterFiles = (client: ClientName, options: Options): string[] => {
  const home = homeDir(options);
  const cwd = projectDir(options);
  if (client === "opencode") {
    const files = [
      path.join(cwd, "opencode.json"),
      path.join(cwd, "opencode.jsonc"),
      path.join(home, ".config", "opencode", "opencode.json"),
      path.join(home, ".config", "opencode", "opencode.jsonc"),
    ];
    if (process.env.OPENCODE_CONFIG) files.push(process.env.OPENCODE_CONFIG);
    return [...new Set(files)];
  }
  if (client === "claude-code") {
    return [path.join(cwd, ".mcp.json"), path.join(home, ".claude.json")];
  }
  if (client === "cursor") {
    return [path.join(cwd, ".cursor", "mcp.json"), path.join(home, ".cursor", "mcp.json")];
  }
  return [path.join(cwd, ".vscode", "mcp.json")];
};

const translatePlaceholders = (value: string, warnings: string[]): string => {
  let out = value.replace(
    /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g,
    (_match, name: string) => `{env:${name}}`,
  );
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => `{env:${name}}`);
  const remaining = out.match(/\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*/);
  if (remaining) warnings.push(`unsupported placeholder syntax left unexpanded: ${remaining[0]}`);
  return out;
};

const entryCommand = (client: ClientName, raw: Record<string, unknown>): string[] | null => {
  if (client === "opencode") {
    if (Array.isArray(raw.command) && raw.command.every((part) => typeof part === "string")) {
      return raw.command as string[];
    }
    if (typeof raw.command === "string") {
      const args = Array.isArray(raw.args) ? raw.args.map(String) : [];
      return [raw.command, ...args];
    }
    return null;
  }
  const command = raw.command;
  const args = Array.isArray(raw.args) ? raw.args.map(String) : [];
  if (typeof command === "string") return [command, ...args];
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    return command as string[];
  }
  return null;
};

const isDisabled = (raw: Record<string, unknown>): boolean =>
  raw.enabled === false || raw.disabled === true;

const OPENCODE_OAUTH_FIELDS: Record<string, string> = {
  client_id: "client_id",
  clientId: "client_id",
  client_secret: "client_secret",
  clientSecret: "client_secret",
  scope: "scope",
  callback_port: "callback_port",
  callbackPort: "callback_port",
  redirect_uri: "redirect_uri",
  redirectUri: "redirect_uri",
  auth_server_metadata_url: "auth_server_metadata_url",
  authServerMetadataUrl: "auth_server_metadata_url",
};

const mapOpenCodeOAuth = (
  raw: Record<string, unknown>,
  warnings: string[],
): Record<string, unknown> | null | string => {
  if (raw.oauth === undefined) return {};
  if (raw.oauth === false) return null;
  if (!raw.oauth || typeof raw.oauth !== "object" || Array.isArray(raw.oauth)) {
    return "oauth must be an object or false";
  }
  const source = raw.oauth as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    const field = OPENCODE_OAUTH_FIELDS[key];
    if (!field) {
      warnings.push(`ignored unsupported OpenCode oauth field: ${key}`);
      continue;
    }
    if (field in out) {
      return `oauth field ${field} is set more than once`;
    }
    if ((field === "client_id" || field === "client_secret") && typeof value === "string") {
      out[field] = translatePlaceholders(value, warnings);
    } else {
      out[field] = value;
    }
  }
  return out;
};

const remoteRequiresUnsupportedOAuth = (
  client: ClientName,
  raw: Record<string, unknown>,
): boolean => {
  if (client === "opencode") return false;
  return raw.oauth !== undefined && raw.oauth !== false && raw.oauth !== null;
};

const rewriteEntry = (
  client: ClientName,
  key: string,
  raw: Record<string, unknown>,
): Record<string, unknown> => {
  let next: Record<string, unknown>;
  if (client === "opencode") {
    next = { type: "local", command: ["mcp-valet", "shim", key] };
  } else if (client === "vscode") {
    next = { type: "stdio", command: "mcp-valet", args: ["shim", key] };
  } else {
    next = { command: "mcp-valet", args: ["shim", key] };
  }
  if (raw.enabled !== undefined) next.enabled = raw.enabled;
  if (raw.disabled !== undefined) next.disabled = raw.disabled;
  return next;
};

const mapCandidate = (
  client: ClientName,
  file: string,
  key: string,
  raw: Record<string, unknown>,
): Candidate => {
  const warnings: string[] = [];
  if (!isValidServerName(key)) {
    return {
      client,
      file,
      key,
      raw,
      status: "invalid-name",
      reason: "entry key is not a valid canonical server name",
      warnings,
    };
  }
  const command = entryCommand(client, raw);
  if (
    command &&
    command.length >= 2 &&
    path.basename(command[0]) === "mcp-valet" &&
    command[1] === "shim"
  ) {
    if (command[0] === "mcp-valet" && command.length === 3 && command[2] === key) {
      return { client, file, key, raw, status: "stub", warnings };
    }
    return {
      client,
      file,
      key,
      raw,
      status: "invalid-shim",
      reason: `invalid shim reference: ${JSON.stringify(command)}`,
      warnings,
    };
  }
  const sourceDir = path.dirname(file);
  const enabled = !isDisabled(raw);
  try {
    let canonicalRaw: Record<string, unknown>;
    if (
      raw.url !== undefined ||
      raw.type === "http" ||
      raw.type === "sse" ||
      raw.type === "remote"
    ) {
      if (raw.type === "sse" || raw.transport === "sse") {
        return {
          client,
          file,
          key,
          raw,
          status: "unsupported",
          reason: "legacy SSE transport is unsupported",
          warnings,
        };
      }
      if (remoteRequiresUnsupportedOAuth(client, raw)) {
        return {
          client,
          file,
          key,
          raw,
          status: "unsupported",
          reason: `OAuth remote entries are unsupported for ${client}`,
          warnings,
        };
      }
      let mappedOAuth: Record<string, unknown> | undefined;
      if (client === "opencode") {
        const mapped = mapOpenCodeOAuth(raw, warnings);
        if (typeof mapped === "string") {
          return {
            client,
            file,
            key,
            raw,
            status: "malformed",
            reason: mapped,
            warnings,
          };
        }
        mappedOAuth = mapped ?? undefined;
      }
      if (typeof raw.url !== "string" || !raw.url.trim()) {
        return {
          client,
          file,
          key,
          raw,
          status: "malformed",
          reason: "remote entry has no url",
          warnings,
        };
      }
      const rawHeaders =
        raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)
          ? (raw.headers as Record<string, unknown>)
          : {};
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(rawHeaders)) {
        if (typeof value === "string") {
          headers[name] = translatePlaceholders(value, warnings);
        }
      }
      canonicalRaw = {
        type: "remote",
        url: raw.url,
        headers,
        transport: "http",
        enabled,
        ...(mappedOAuth === undefined ? {} : { oauth: mappedOAuth }),
      };
    } else {
      if (!command || command.length === 0) {
        return {
          client,
          file,
          key,
          raw,
          status: "malformed",
          reason: "entry has no command or url",
          warnings,
        };
      }
      const first = command[0];
      const resolvedCommand =
        first.includes("/") || first.includes("\\")
          ? [path.resolve(sourceDir, first), ...command.slice(1)]
          : [...command];
      const rawEnv =
        raw.environment !== undefined ? raw.environment : client === "opencode" ? raw.env : raw.env;
      const env: Record<string, string> = {};
      if (rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
        for (const [name, value] of Object.entries(rawEnv as Record<string, unknown>)) {
          if (typeof value === "string") env[name] = translatePlaceholders(value, warnings);
        }
      }
      const cwd = path.resolve(sourceDir, typeof raw.cwd === "string" && raw.cwd ? raw.cwd : ".");
      canonicalRaw = {
        type: "local",
        command: resolvedCommand,
        cwd,
        env,
        enabled,
      };
    }
    const canonical = parseConfig(JSON.stringify({ servers: { [key]: canonicalRaw } })).servers[
      key
    ];
    return { client, file, key, raw, status: "adopt", canonical, warnings };
  } catch (error) {
    return {
      client,
      file,
      key,
      raw,
      status: "malformed",
      reason: errorMessage(error),
      warnings,
    };
  }
};

const readClientFile = (
  client: ClientName,
  file: string,
): {
  root: Record<string, unknown>;
  entries: Record<string, unknown> | null;
  entryPath: string[];
} => {
  const text = fs.readFileSync(file, "utf8");
  const parsed = parseJsonc(text, "client config");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError("client config must be an object");
  }
  const root = parsed as Record<string, unknown>;
  const entryPath = client === "opencode" ? opencodeEntryPath(root) : adapterEntryPath(client);
  const entriesRaw = readEntryContainer(root, entryPath);
  return { root, entries: entriesRaw ?? {}, entryPath };
};

const scanClient = (
  client: ClientName,
  options: Options,
  report: { servers: ReportServer[]; warnings: string[] },
): {
  files: Array<{
    client: ClientName;
    file: string;
    entryPath: string[];
    originalText: string;
    root: Record<string, unknown>;
    entries: Record<string, unknown> | null;
  }>;
  candidates: Candidate[];
} => {
  const files: Array<{
    client: ClientName;
    file: string;
    entryPath: string[];
    originalText: string;
    root: Record<string, unknown>;
    entries: Record<string, unknown> | null;
  }> = [];
  const candidates: Candidate[] = [];
  for (const file of adapterFiles(client, options)) {
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new ValetError(
        "MCP_CONFIG",
        `cannot inspect client config ${file}: ${errorMessage(error)}`,
      );
    }
    if (lstat.isSymbolicLink()) {
      let real: string;
      let target: fs.Stats;
      try {
        real = fs.realpathSync(file);
        target = fs.statSync(real);
      } catch (error) {
        throw new ValetError(
          "MCP_CONFIG",
          `unresolvable symlink config target ${file}: ${errorMessage(error)}`,
        );
      }
      if (!target.isFile()) {
        throw new ValetError("MCP_CONFIG", `symlink target is not a regular file: ${file}`);
      }
      void real;
    } else if (!lstat.isFile()) {
      throw new ValetError("MCP_CONFIG", `config target is not a regular file: ${file}`);
    }
    try {
      const loaded = readClientFile(client, file);
      files.push({
        client,
        file,
        entryPath: loaded.entryPath,
        originalText: fs.readFileSync(file, "utf8"),
        root: loaded.root,
        entries: loaded.entries,
      });
      const legacyOpenCode = client === "opencode" && loaded.entryPath.length === 1;
      for (const [key, rawValue] of Object.entries(loaded.entries ?? {})) {
        if (legacyOpenCode && key === "timeout") continue;
        if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
          report.servers.push({
            name: key,
            client,
            file,
            action: "malformed",
            reason: "entry is not an object",
          });
          continue;
        }
        const candidate = mapCandidate(client, file, key, rawValue as Record<string, unknown>);
        candidates.push(candidate);
        report.warnings.push(...candidate.warnings.map((warning) => `${file} ${key}: ${warning}`));
      }
    } catch (error) {
      report.servers.push({
        name: "",
        client,
        file,
        action: "malformed",
        reason: errorMessage(error),
      });
      report.warnings.push(`${file}: ${errorMessage(error)}`);
    }
  }
  return { files, candidates };
};

const buildPlan = (
  mode: "adopt" | "sync",
  client: ClientName | undefined,
  options: Options,
  recoveredJournal: boolean,
): Plan => {
  const servers: ReportServer[] = [];
  const warnings: string[] = [];
  const clients = client ? [client] : FIRST_WAVE_CLIENTS;
  const scannedFiles: Array<{
    client: ClientName;
    file: string;
    entryPath: string[];
    originalText: string;
    root: Record<string, unknown>;
    entries: Record<string, unknown> | null;
  }> = [];
  const candidates: Candidate[] = [];
  for (const name of clients) {
    const scanned = scanClient(name, options, { servers, warnings });
    scannedFiles.push(...scanned.files);
    candidates.push(...scanned.candidates);
  }
  const canonicalFile = canonicalPath(options);
  const canonicalExisting = loadConfig(canonicalFile).servers;
  const canonicalAdditions: Record<string, ServerConfig> = {};
  const conflicts: ReportServer[] = [];
  const rewritesByFile = new Map<string, Set<string>>();

  const existingOrPlanned = (name: string): ServerConfig | undefined =>
    canonicalAdditions[name] ?? canonicalExisting[name];

  for (const candidate of candidates) {
    const base: ReportServer = {
      name: candidate.key,
      client: candidate.client,
      file: candidate.file,
      action: "unchanged",
    };
    if (candidate.status === "stub") {
      servers.push({
        ...base,
        action: "already-adopted",
        reason: "already rewritten to scoped shim",
      });
      continue;
    }
    if (candidate.status === "invalid-name") {
      servers.push({ ...base, action: "invalid-name", reason: candidate.reason });
      continue;
    }
    if (candidate.status === "invalid-shim") {
      servers.push({ ...base, action: "invalid-shim", reason: candidate.reason });
      continue;
    }
    if (candidate.status === "unsupported") {
      servers.push({ ...base, action: "unsupported", reason: candidate.reason });
      continue;
    }
    if (candidate.status === "malformed" || !candidate.canonical) {
      servers.push({ ...base, action: "malformed", reason: candidate.reason });
      continue;
    }
    const canonical = candidate.canonical;
    const existing = existingOrPlanned(candidate.key);
    if (existing && serverHash(existing) !== serverHash(canonical)) {
      const conflict = {
        ...base,
        action: "conflict" as const,
        reason: "same server name exists in canonical config with different settings",
      };
      servers.push(conflict);
      conflicts.push(conflict);
      continue;
    }
    if (!existing) {
      canonicalAdditions[candidate.key] = canonical;
      servers.push({ ...base, action: "add" });
    } else {
      servers.push({
        ...base,
        action: "unchanged",
        reason: "definition already exists identically",
      });
    }
    const set = rewritesByFile.get(candidate.file) ?? new Set<string>();
    set.add(candidate.key);
    rewritesByFile.set(candidate.file, set);
  }

  const files: PlanFile[] = [];
  for (const scanned of scannedFiles) {
    const rewriteKeys = rewritesByFile.get(scanned.file) ?? new Set<string>();
    const nextRoot = JSON.parse(JSON.stringify(scanned.root)) as Record<string, unknown>;
    const entries = readEntryContainer(nextRoot, scanned.entryPath);
    if (rewriteKeys.size > 0 && entries) {
      for (const key of rewriteKeys) {
        const raw = entries[key];
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          entries[key] = rewriteEntry(scanned.client, key, raw as Record<string, unknown>);
        }
      }
    }
    files.push({
      client: scanned.client,
      file: scanned.file,
      entriesPath: scanned.entryPath,
      originalText: scanned.originalText,
      originalRoot: scanned.root,
      nextRoot,
      modified: rewriteKeys.size > 0,
      rewrites: [...rewriteKeys],
    });
  }
  return {
    mode,
    client,
    servers,
    files,
    conflicts,
    warnings,
    canonicalExisting,
    canonicalAdditions,
    canonicalModified: Object.keys(canonicalAdditions).length > 0,
    recoveredJournal,
  };
};

const reportFromPlan = (
  plan: Plan,
  dryRun: boolean,
  wrote: boolean,
  backups: string[],
): OperationReport => ({
  mode: plan.mode,
  dryRun,
  client: plan.client,
  servers: plan.servers,
  files: plan.files
    .filter((file) => file.modified)
    .map((file) => ({ file: file.file, client: file.client, changes: file.rewrites })),
  conflicts: plan.conflicts,
  warnings: plan.warnings,
  wrote,
  backups,
  recoveredJournal: plan.recoveredJournal,
});

export const planAdopt = (
  client: ClientName,
  options: Options = {},
  recoveredJournal = false,
): OperationReport =>
  reportFromPlan(buildPlan("adopt", client, options, recoveredJournal), true, false, []);

export const planSync = (options: Options = {}, recoveredJournal = false): OperationReport =>
  reportFromPlan(buildPlan("sync", undefined, options, recoveredJournal), true, false, []);

const backupPrefix = (targetPath: string): string => {
  const base = path.basename(targetPath).replace(/[^A-Za-z0-9._-]/g, "_");
  const hash = crypto.createHash("sha256").update(targetPath).digest("hex").slice(0, 8);
  return `${base}.${hash}`;
};

const backupSortKey = (file: string): [number, number, string] => {
  const parts = file.split(".");
  const counter = Number(parts[parts.length - 2]);
  const stamp = Number(parts[parts.length - 3]);
  return [Number.isFinite(stamp) ? stamp : 0, Number.isFinite(counter) ? counter : 0, file];
};

const pruneBackups = (targetPath: string): void => {
  const dir = backupsDir();
  if (!fs.existsSync(dir)) return;
  const base = backupPrefix(targetPath);
  const files = fs
    .readdirSync(dir)
    .filter((file) => file.startsWith(`${base}.`) && file.endsWith(".bak"))
    .sort((a, b) => {
      const [aStamp, aCounter, aName] = backupSortKey(a);
      const [bStamp, bCounter, bName] = backupSortKey(b);
      if (aStamp !== bStamp) return aStamp - bStamp;
      if (aCounter !== bCounter) return aCounter - bCounter;
      return aName.localeCompare(bName);
    });
  for (const file of files.slice(0, Math.max(0, files.length - 10))) {
    try {
      fs.unlinkSync(path.join(dir, file));
    } catch {
      /* best effort */
    }
  }
};

const createBackup = (targetPath: string, originalContent: string): string => {
  const dir = backupsDir();
  ensurePrivateDir(dir);
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "");
  const base = backupPrefix(targetPath);
  for (let counter = 0; counter < 10000; counter += 1) {
    const file = path.join(dir, `${base}.${stamp}.${counter}.bak`);
    if (fs.existsSync(file)) continue;
    try {
      writePrivateExclusive(file, originalContent);
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error("could not allocate backup filename");
};

type ResolvedTarget = { logicalPath: string; path: string; existed: boolean };

const resolveTarget = (logicalPath: string): ResolvedTarget => {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(logicalPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { logicalPath, path: logicalPath, existed: false };
    }
    throw new ValetError(
      "MCP_CONFIG",
      `cannot inspect config target ${logicalPath}: ${errorMessage(error)}`,
    );
  }
  if (lstat.isSymbolicLink()) {
    let real: string;
    let stat: fs.Stats;
    try {
      real = fs.realpathSync(logicalPath);
      stat = fs.statSync(real);
    } catch (error) {
      throw new ValetError(
        "MCP_CONFIG",
        `unresolvable symlink config target ${logicalPath}: ${errorMessage(error)}`,
      );
    }
    if (!stat.isFile()) {
      throw new ValetError("MCP_CONFIG", `symlink target is not a regular file: ${logicalPath}`);
    }
    if (stat.nlink > 1) {
      throw new ValetError("MCP_CONFIG", `hardlinked config target rejected: ${real}`);
    }
    return { logicalPath, path: real, existed: true };
  }
  if (!lstat.isFile()) {
    throw new ValetError("MCP_CONFIG", `config target is not a regular file: ${logicalPath}`);
  }
  if (lstat.nlink > 1) {
    throw new ValetError("MCP_CONFIG", `hardlinked config target rejected: ${logicalPath}`);
  }
  return { logicalPath, path: logicalPath, existed: true };
};

const acquireOnboardingLock = (): LockHandle => {
  const lock = acquireExclusiveLock(onboardingLockPath(), () => {
    throw new ValetError("MCP_ONBOARDING_BUSY", "another onboarding transaction is running");
  });
  if (!lock)
    throw new ValetError("MCP_ONBOARDING_BUSY", "another onboarding transaction is running");
  return lock;
};

const journalOwner = () => ({
  pid: process.pid,
  startedAt: getProcessInfo(process.pid)?.startTime ?? "",
  command: getProcessInfo(process.pid)?.command ?? "",
});

const writeJournal = (journal: Journal): void => {
  writeFileAtomicPrivate(journalPath(), JSON.stringify(journal, null, 2));
};

const contentHash = (value: string | null): string | null =>
  value === null ? null : crypto.createHash("sha256").update(value).digest("hex");

const hashString = (value: string): string =>
  crypto.createHash("sha256").update(value).digest("hex");

const readContentIfExists = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

const manualRecoveryError = (journal: Journal): ValetError => {
  const details = journal.targets
    .map((item) => `${item.path} backup=${item.backup ?? "none"} temp=${item.temp ?? "none"}`)
    .join("; ");
  return new ValetError(
    "MCP_ONBOARDING_INTERRUPTED",
    `onboarding journal cannot be rolled forward automatically; manual recovery: ${details}`,
  );
};

const recoverJournal = (): boolean => {
  if (!fs.existsSync(journalPath())) return false;
  const journal = readJson<Journal>(journalPath());
  if (journal?.state !== "in-progress" || !Array.isArray(journal.targets)) {
    throw new ValetError(
      "MCP_ONBOARDING_INTERRUPTED",
      "invalid onboarding journal; manual recovery required",
    );
  }
  if (
    journal.targets.some(
      (target) => typeof target.newHash !== "string" || target.originalHash === undefined,
    )
  ) {
    throw manualRecoveryError(journal);
  }
  if (journal.owner?.pid && journal.owner.pid !== process.pid && isPidAlive(journal.owner.pid)) {
    if (!journal.owner.startedAt || !journal.owner.command) {
      throw new ValetError(
        "MCP_ONBOARDING_BUSY",
        "journal owner is alive and its identity cannot be verified",
      );
    }
    const live = processMatches({
      pid: journal.owner.pid,
      command: journal.owner.command,
      startedAt: journal.owner.startedAt,
    });
    if (live) throw new ValetError("MCP_ONBOARDING_BUSY", "journal owner is still alive");
  }

  let applied = 0;
  const pending: JournalTarget[] = [];
  let journalChanged = false;
  for (const target of journal.targets) {
    const current = readContentIfExists(target.path);
    const currentHash = contentHash(current);
    const matchesNew = currentHash === target.newHash;
    const matchesOriginal = target.existed ? currentHash === target.originalHash : current === null;
    if (target.phase === "renamed") {
      if (!matchesNew) throw manualRecoveryError(journal);
      applied += 1;
      if (target.temp) removeFileIfExists(target.temp);
      continue;
    }
    if (matchesNew) {
      applied += 1;
      target.phase = "renamed";
      journalChanged = true;
      if (target.temp) removeFileIfExists(target.temp);
      continue;
    }
    if (!matchesOriginal) throw manualRecoveryError(journal);
    pending.push(target);
  }
  if (applied === 0) {
    for (const target of journal.targets) {
      if (target.temp) removeFileIfExists(target.temp);
    }
    removeFileIfExists(journalPath());
    return true;
  }
  if (journalChanged) writeJournal(journal);
  for (const target of pending) {
    if (!target.temp || !fs.existsSync(target.temp)) throw manualRecoveryError(journal);
    if (contentHash(readContentIfExists(target.temp)) !== target.newHash) {
      throw manualRecoveryError(journal);
    }
    ensureDirExists(path.dirname(target.path));
    fs.renameSync(target.temp, target.path);
    fs.chmodSync(target.path, 0o600);
    target.phase = "renamed";
    writeJournal(journal);
  }
  removeFileIfExists(journalPath());
  return true;
};

const rollbackTargets = (journal: Journal): void => {
  const failures: string[] = [];
  for (const target of [...journal.targets].reverse()) {
    try {
      if (target.phase === "renamed") {
        if (target.existed && target.backup) {
          const content = fs.readFileSync(target.backup);
          writeFileAtomicTarget(target.path, content);
        } else {
          removeFileIfExists(target.path);
        }
      }
      if (target.temp) removeFileIfExists(target.temp);
    } catch (error) {
      failures.push(`${target.path}: ${errorMessage(error)}`);
    }
  }
  if (failures.length > 0) {
    throw new ValetError(
      "MCP_ONBOARDING_INTERRUPTED",
      `rollback incomplete; backups retained: ${failures.join("; ")}`,
    );
  }
  removeFileIfExists(journalPath());
};

const commitPlan = (
  plan: Plan,
  lock: LockHandle,
  options: Options = {},
): { backups: string[]; recoveredJournal: boolean } => {
  void lock;
  if (plan.conflicts.length > 0) {
    throw new ValetError(
      "MCP_CONFLICT",
      `server conflicts: ${plan.conflicts.map((conflict) => `${conflict.name} (${conflict.file})`).join(", ")}`,
    );
  }
  const recoveredJournal = recoverJournal();
  const canonicalFile = canonicalPath(options);
  const targets: PlannedTarget[] = [];
  if (plan.canonicalModified) {
    const allServers: Record<string, unknown> = {};
    for (const [name, config] of Object.entries(plan.canonicalExisting)) {
      allServers[name] = canonicalServerObject(config);
    }
    for (const [name, config] of Object.entries(plan.canonicalAdditions)) {
      allServers[name] = canonicalServerObject(config);
    }
    const resolved = resolveTarget(canonicalFile);
    const newContent = JSON.stringify({ servers: allServers }, null, 2) + "\n";
    targets.push({
      logicalPath: canonicalFile,
      path: resolved.path,
      existed: resolved.existed,
      originalContent: resolved.existed ? fs.readFileSync(resolved.path, "utf8") : "",
      newContent,
      phase: "pending",
    });
  }
  for (const file of plan.files
    .filter((item) => item.modified)
    .sort((a, b) => a.file.localeCompare(b.file))) {
    const resolved = resolveTarget(file.file);
    targets.push({
      logicalPath: file.file,
      path: resolved.path,
      existed: resolved.existed,
      originalContent: resolved.existed ? fs.readFileSync(resolved.path, "utf8") : "",
      newContent: JSON.stringify(file.nextRoot, null, 2) + "\n",
      phase: "pending",
    });
  }
  if (targets.length === 0) return { backups: [], recoveredJournal };

  const backups: string[] = [];
  try {
    for (const target of targets) {
      if (target.existed) {
        target.backup = createBackup(target.path, target.originalContent);
        backups.push(target.backup);
      }
      const dir = path.dirname(target.path);
      ensureDirExists(dir);
      target.temp = path.join(
        dir,
        `.${path.basename(target.path)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.valet-tmp`,
      );
    }
  } catch (error) {
    for (const backup of backups) removeFileIfExists(backup);
    throw error;
  }
  const journal: Journal = {
    id: crypto.randomUUID(),
    state: "in-progress",
    owner: journalOwner(),
    targets: targets.map((target) => ({
      logicalPath: target.logicalPath,
      path: target.path,
      backup: target.backup,
      temp: target.temp,
      existed: target.existed,
      phase: "pending",
      newHash: hashString(target.newContent),
      originalHash: target.existed ? hashString(target.originalContent) : null,
    })),
  };
  writeJournal(journal);
  if (process.env.MCP_VALET_TEST_CRASH_AFTER_JOURNAL === "1") process.exit(86);
  try {
    for (const target of targets) {
      if (!target.temp) throw new Error("missing temp path");
      writePrivateExclusive(target.temp, target.newContent);
      fs.chmodSync(target.temp, 0o600);
    }
    const crashAfter = Number(process.env.MCP_VALET_TEST_CRASH_AFTER_RENAME ?? 0);
    const failAfter = Number(process.env.MCP_VALET_TEST_FAIL_AFTER_RENAME ?? 0);
    let renamed = 0;
    for (const target of targets) {
      if (!target.temp) throw new Error("missing temp path");
      fs.renameSync(target.temp, target.path);
      fs.chmodSync(target.path, 0o600);
      renamed += 1;
      if (crashAfter > 0 && renamed === crashAfter) process.exit(86);
      target.phase = "renamed";
      const jtarget = journal.targets.find((item) => item.path === target.path);
      if (!jtarget) throw new Error("missing journal target");
      jtarget.phase = "renamed";
      writeJournal(journal);
      if (failAfter > 0 && renamed === failAfter) throw new Error("injected write failure");
    }
    removeFileIfExists(journalPath());
    for (const target of targets) pruneBackups(target.path);
    return { backups, recoveredJournal };
  } catch (error) {
    rollbackTargets(journal);
    throw error;
  }
};

const runOperation = (
  mode: "adopt" | "sync",
  client: ClientName | undefined,
  options: Options,
  dryRun: boolean,
): OperationReport => {
  if (dryRun) {
    if (mode === "adopt") {
      if (!client) throw new ValetError("MCP_BAD_REQUEST", "adopt requires a client");
      return planAdopt(client, options);
    }
    return planSync(options);
  }
  const lock = acquireOnboardingLock();
  try {
    const plan = buildPlan(mode, client, options, false);
    if (plan.conflicts.length > 0) {
      throw new ValetError(
        "MCP_CONFLICT",
        `server conflicts: ${plan.conflicts.map((conflict) => `${conflict.name} (${conflict.file})`).join(", ")}`,
      );
    }
    const recoveredBefore = fs.existsSync(journalPath());
    recoverJournal();
    const freshPlan = buildPlan(mode, client, options, recoveredBefore);
    if (freshPlan.conflicts.length > 0) {
      throw new ValetError(
        "MCP_CONFLICT",
        `server conflicts: ${freshPlan.conflicts.map((conflict) => `${conflict.name} (${conflict.file})`).join(", ")}`,
      );
    }
    const { backups } = commitPlan(freshPlan, lock, options);
    const wrote = freshPlan.canonicalModified || freshPlan.files.some((file) => file.modified);
    return reportFromPlan(freshPlan, false, wrote, backups);
  } finally {
    lock.release();
  }
};

export const adoptClient = (
  client: ClientName,
  options: Options & { dryRun?: boolean } = {},
): OperationReport => runOperation("adopt", client, options, options.dryRun === true);

export const syncClients = (options: Options & { dryRun?: boolean } = {}): OperationReport => {
  return runOperation("sync", undefined, options, options.dryRun === true);
};

export type OnboardingDoctorCheck = { name: string; ok: boolean; message?: string };

export const onboardingDoctorChecks = (options: Options = {}): OnboardingDoctorCheck[] => {
  const checks: OnboardingDoctorCheck[] = [];
  const lockFile = onboardingLockPath();
  if (fs.existsSync(lockFile)) {
    const owner = readJson<{ pid?: number; startedAt?: string; command?: string }>(lockFile);
    const live = recordedLockOwnerAlive(owner);
    checks.push({
      name: "onboarding-lock",
      ok: !live,
      message: live ? `live onboarding lock pid=${owner?.pid}` : "stale onboarding lock",
    });
  } else {
    checks.push({ name: "onboarding-lock", ok: true, message: "none" });
  }
  checks.push({
    name: "write-journal",
    ok: !fs.existsSync(journalPath()),
    message: fs.existsSync(journalPath()) ? "interrupted onboarding journal present" : "none",
  });
  for (const client of FIRST_WAVE_CLIENTS) {
    for (const file of adapterFiles(client, options)) {
      if (!fs.existsSync(file)) continue;
      try {
        const stat = fs.lstatSync(file);
        const target = stat.isSymbolicLink() ? fs.statSync(fs.realpathSync(file)) : stat;
        checks.push({
          name: `client-file:${file}`,
          ok: target.isFile() && target.nlink <= 1,
          message: !target.isFile()
            ? "not a regular file"
            : target.nlink > 1
              ? `hardlinked (nlink=${target.nlink})`
              : "ok",
        });
      } catch (error) {
        checks.push({ name: `client-file:${file}`, ok: false, message: errorMessage(error) });
      }
    }
  }
  const bdir = backupsDir();
  if (fs.existsSync(bdir)) {
    checks.push({
      name: "backups",
      ok: true,
      message: `${fs.readdirSync(bdir).filter((file) => file.endsWith(".bak")).length} backup files`,
    });
  } else {
    checks.push({ name: "backups", ok: true, message: "none" });
  }
  return checks;
};

export const onboardingClientNames = FIRST_WAVE_CLIENTS;
export const _internal = { buildPlan, recoverJournal, resolveTarget };
