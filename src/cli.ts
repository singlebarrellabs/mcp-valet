#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { loadCatalog, saveCatalog } from "./catalog.ts";
import {
  isValidServerName,
  loadConfig,
  type RemoteServerConfig,
  SERVER_NAME_PATTERN,
} from "./config.ts";
import { runDaemon } from "./daemon.ts";
import { PROTOCOL_VERSION, pingDaemon } from "./daemon-control.ts";
import { DaemonClient } from "./daemon-ipc.ts";
import { errorMessage, ValetError } from "./errors.ts";
import { localDoctorChecks, offlineStatus } from "./inspect.ts";
import { oauthLogin, oauthLogout } from "./oauth.ts";
import {
  adoptClient,
  type ClientName,
  FIRST_WAVE_CLIENTS,
  type OperationReport,
  syncClients,
} from "./onboarding.ts";
import { socketPath } from "./paths.ts";
import { runShim } from "./shim.ts";
import { VERSION } from "./version.ts";

const USAGE = `mcp-valet ${VERSION}

Usage:
  mcp-valet daemon
  mcp-valet shim [server]
  mcp-valet status [--json]
  mcp-valet doctor [--json]
  mcp-valet refresh [server]
  mcp-valet stop [server]
  mcp-valet shutdown
  mcp-valet adopt --client <name> [--dry-run] [--json]
  mcp-valet sync [--dry-run] [--json]
  mcp-valet auth <server> [--no-browser] [--json]
  mcp-valet logout <server> [--json]
  mcp-valet --help
  mcp-valet --version

Commands:
  daemon                     Run the mcp-valet daemon in the foreground.
  shim [server]              Run the stdio MCP shim (gateway or scoped to one server).
  status                     Show daemon and per-server runtime state.
  doctor                     Check configuration, permissions, socket, cache, and onboarding state.
  refresh [server]           Invalidate cached tool catalogs.
  stop [server]              Stop running upstream entries without deleting config.
  shutdown                   Stop all entries and shut down the daemon.
  adopt --client <name>      Adopt existing client MCP entries behind scoped shims.
                             Clients: ${FIRST_WAVE_CLIENTS.join(", ")}.
  sync                       Import newly added client MCP entries.
  auth <server>              Authorize an OAuth remote server and store its tokens.
  logout <server>            Remove stored OAuth tokens for a server.

Options:
  --dry-run                  Report adopt/sync changes without writing files.
  --json                     Emit machine-readable JSON.
  --client <name>            Client adapter to adopt (required for adopt).
  --no-browser               Print the OAuth URL without opening a browser.
  --help                     Show this help.
  --version                  Show the version.

Environment:
  MCP_VALET_CONFIG           Canonical config path (default ~/.config/mcp-valet/config.jsonc).
  MCP_VALET_STATE_DIR        Private state directory (default ~/.local/state/mcp-valet).
  MCP_VALET_SOCKET           Daemon socket path (default <stateDir>/valet-v1.sock).
`;

const printOut = (text: string): void => {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
};

const jsonOut = (value: unknown): void => {
  printOut(JSON.stringify(value, null, 2));
};

const fail = (error: unknown): never => {
  if (error instanceof ValetError) {
    process.stderr.write(`mcp-valet: ${error.code}: ${error.message}\n`);
  } else {
    process.stderr.write(`mcp-valet: ${errorMessage(error)}\n`);
  }
  process.exit(1);
};

const reportLines = (report: OperationReport): string => {
  const lines: string[] = [];
  lines.push(
    `mcp-valet ${report.mode}${report.dryRun ? " (dry run)" : ""}${report.client ? ` [${report.client}]` : ""}`,
  );
  for (const server of report.servers) {
    lines.push(
      `  server ${server.name || "(unnamed)"} [${server.client}] ${server.action}${server.reason ? `: ${server.reason}` : ""} (${server.file})`,
    );
  }
  for (const file of report.files) {
    lines.push(`  rewrite ${file.file}: ${file.changes.join(", ")}`);
  }
  if (report.conflicts.length > 0) {
    lines.push(
      `  conflicts: ${report.conflicts.map((conflict) => `${conflict.name} (${conflict.file})`).join(", ")}`,
    );
  }
  for (const warning of report.warnings) lines.push(`  warning: ${warning}`);
  if (report.recoveredJournal) lines.push("  recovered an interrupted onboarding transaction");
  if (report.backups.length > 0) {
    lines.push(`  backups: ${report.backups.length}`);
    for (const backup of report.backups) lines.push(`    ${backup}`);
  }
  if (report.wrote) lines.push("  wrote changes");
  else if (report.dryRun) lines.push("  no files written (dry run)");
  else lines.push("  no files written");
  return lines.join("\n");
};

const parseFlags = (
  args: string[],
  allowed: {
    json?: boolean;
    dryRun?: boolean;
    client?: boolean;
    noBrowser?: boolean;
    positionalMax?: number;
  },
): {
  positionals: string[];
  json: boolean;
  dryRun: boolean;
  noBrowser: boolean;
  client?: string;
} => {
  const positionals: string[] = [];
  let json = false;
  let dryRun = false;
  let noBrowser = false;
  let client: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") {
      if (!allowed.json)
        throw new ValetError("MCP_BAD_REQUEST", "--json is not supported for this command");
      json = true;
    } else if (arg === "--dry-run") {
      if (!allowed.dryRun)
        throw new ValetError("MCP_BAD_REQUEST", "--dry-run is not supported for this command");
      dryRun = true;
    } else if (arg === "--no-browser") {
      if (!allowed.noBrowser)
        throw new ValetError("MCP_BAD_REQUEST", "--no-browser is not supported for this command");
      noBrowser = true;
    } else if (arg === "--client") {
      if (!allowed.client)
        throw new ValetError("MCP_BAD_REQUEST", "--client is not supported for this command");
      const value = args[i + 1];
      if (!value || value.startsWith("--"))
        throw new ValetError("MCP_BAD_REQUEST", "--client requires a value");
      client = value;
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new ValetError("MCP_BAD_REQUEST", `unknown option: ${arg}`);
    } else {
      positionals.push(arg);
      if (allowed.positionalMax !== undefined && positionals.length > allowed.positionalMax) {
        throw new ValetError("MCP_BAD_REQUEST", `unexpected argument: ${arg}`);
      }
    }
  }
  return { positionals, json, dryRun, noBrowser, client };
};

const withLiveDaemon = async <T>(
  liveFn: (client: DaemonClient) => Promise<T>,
  offlineFn: () => Promise<T> | T,
): Promise<T> => {
  const target = socketPath();
  const ping = await pingDaemon(target, 500);
  if (ping?.protocol === PROTOCOL_VERSION) {
    const client = new DaemonClient(target);
    try {
      await client.connect();
      const confirm = (await client.request("ping")) as { protocol?: number };
      if (confirm?.protocol !== PROTOCOL_VERSION) {
        return await offlineFn();
      }
      return await liveFn(client);
    } catch {
      return await offlineFn();
    } finally {
      client.close();
    }
  }
  return await offlineFn();
};

const cmdStatus = async (args: string[]): Promise<void> => {
  const flags = parseFlags(args, { json: true, positionalMax: 0 });
  const status = await withLiveDaemon(
    async (client) => client.request("status"),
    () => offlineStatus(),
  );
  if (flags.json) {
    jsonOut(status);
    return;
  }
  const data = status as {
    daemon: {
      pid: number | null;
      socket: string;
      protocol: number;
      version: string | null;
      running?: boolean;
      config: string;
      stateDir: string;
    };
    servers: Record<string, Record<string, unknown>>;
    gatewayIssues: Array<{ server: string; tool?: string; name?: string; reason: string }>;
  };
  const lines: string[] = [];
  lines.push(
    `daemon: ${data.daemon.running === false ? "not running" : "running"} pid=${data.daemon.pid ?? "-"} version=${data.daemon.version ?? "-"} protocol=${data.daemon.protocol} socket=${data.daemon.socket}`,
  );
  const names = Object.keys(data.servers).sort();
  if (names.length === 0) lines.push("servers: none");
  for (const name of names) {
    const server = data.servers[name];
    lines.push(
      `server ${name}: enabled=${String(server.enabled)} type=${String(server.type)} cachedTools=${String(server.cachedTools)} catalogFresh=${String(server.catalogFresh)} loaded=${String(server.loaded)} initialized=${String(server.initialized)} inFlight=${String(server.inFlight)} failures=${String(server.failures)} parkedUntil=${server.parkedUntil ?? "-"}${server.lastError ? ` lastError=${String(server.lastError)}` : ""}`,
    );
  }
  for (const issue of data.gatewayIssues) {
    lines.push(
      `gateway issue: server=${issue.server}${issue.tool ? ` tool=${issue.tool}` : ""}${issue.name ? ` name=${issue.name}` : ""} reason=${issue.reason}`,
    );
  }
  printOut(lines.join("\n"));
};

const cmdDoctor = async (args: string[]): Promise<void> => {
  const flags = parseFlags(args, { json: true, positionalMax: 0 });
  const result = await withLiveDaemon(
    async (client) => client.request("doctor"),
    async () => {
      const checks = localDoctorChecks();
      const ping = await pingDaemon(socketPath(), 300);
      checks.push({
        name: "daemon-reachable",
        ok: Boolean(ping),
        message: ping ? `pid=${ping.pid}` : "daemon not running",
      });
      checks.push({
        name: "protocol-match",
        ok: !ping || ping.protocol === PROTOCOL_VERSION,
        message: ping ? `daemon=${ping.protocol} client=${PROTOCOL_VERSION}` : "no daemon",
      });
      return { ok: checks.every((check) => check.ok), checks, status: offlineStatus() };
    },
  );
  if (flags.json) {
    jsonOut(result);
  } else {
    const data = result as {
      ok: boolean;
      checks: Array<{ name: string; ok: boolean; message?: string }>;
    };
    const lines = data.checks.map(
      (check) =>
        `${check.ok ? "ok" : "FAIL"} ${check.name}${check.message ? `: ${check.message}` : ""}`,
    );
    lines.push(data.ok ? "doctor: ok" : "doctor: problems found");
    printOut(lines.join("\n"));
  }
  if (!(result as { ok: boolean }).ok) {
    process.exitCode = 1;
  }
};

const cmdRefresh = async (args: string[]): Promise<void> => {
  const flags = parseFlags(args, { positionalMax: 1 });
  const server = flags.positionals[0];
  if (server !== undefined && !isValidServerName(server)) {
    throw new ValetError(
      "MCP_CONFIG",
      `server name must match ${SERVER_NAME_PATTERN.source} and must not contain __`,
    );
  }
  await withLiveDaemon(
    async (client) =>
      (await client.request("refresh", server ? { server } : {})) as { ok: boolean },
    () => {
      const catalog = loadCatalog();
      if (server) delete catalog.servers[server];
      else catalog.servers = {};
      saveCatalog(catalog);
      return { ok: true };
    },
  );
  printOut(server ? `refreshed ${server}` : "refreshed all servers");
};

const cmdStop = async (args: string[]): Promise<void> => {
  const flags = parseFlags(args, { positionalMax: 1 });
  const server = flags.positionals[0];
  if (server !== undefined && !isValidServerName(server)) {
    throw new ValetError(
      "MCP_CONFIG",
      `server name must match ${SERVER_NAME_PATTERN.source} and must not contain __`,
    );
  }
  const result = await withLiveDaemon(
    async (client) =>
      (await client.request("stop", server ? { server } : {})) as { stopped: number },
    () => ({ stopped: 0 }),
  );
  const noun = result.stopped === 1 ? "entry" : "entries";
  printOut(
    server
      ? `stopped ${result.stopped} ${noun} for ${server}`
      : `stopped ${result.stopped} ${noun}`,
  );
};

const cmdShutdown = async (args: string[]): Promise<void> => {
  parseFlags(args, { positionalMax: 0 });
  const target = socketPath();
  const ping = await pingDaemon(target, 500);
  if (!ping) {
    printOut("daemon not running");
    return;
  }
  if (ping.protocol !== PROTOCOL_VERSION) {
    throw new ValetError(
      "MCP_DAEMON_INCOMPATIBLE",
      `daemon protocol ${ping.protocol} does not match client protocol ${PROTOCOL_VERSION}; use a current shim to hand off`,
    );
  }
  const client = new DaemonClient(target);
  try {
    await client.connect();
    await client.request("shutdown");
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (await pingDaemon(target, 200))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    client.close();
  }
  printOut("daemon shut down");
};

const cmdAdopt = async (args: string[]): Promise<void> => {
  const flags = parseFlags(args, { json: true, dryRun: true, client: true, positionalMax: 0 });
  const client = flags.client;
  if (!client) throw new ValetError("MCP_BAD_REQUEST", "adopt requires --client <name>");
  if (!FIRST_WAVE_CLIENTS.includes(client as ClientName)) {
    throw new ValetError(
      "MCP_BAD_REQUEST",
      `unsupported client: ${client} (expected one of ${FIRST_WAVE_CLIENTS.join(", ")})`,
    );
  }
  const report = adoptClient(client as ClientName, { dryRun: flags.dryRun });
  if (flags.json) jsonOut(report);
  else printOut(reportLines(report));
};

const cmdSync = async (args: string[]): Promise<void> => {
  const flags = parseFlags(args, { json: true, dryRun: true, positionalMax: 0 });
  const report = syncClients({ dryRun: flags.dryRun });
  if (flags.json) jsonOut(report);
  else printOut(reportLines(report));
};

const requireRemoteOAuthServer = (server: string): RemoteServerConfig => {
  const config = loadConfig();
  const serverConfig = config.servers[server];
  if (!serverConfig) {
    throw new ValetError("MCP_CONFIG", `unknown server: ${server}`);
  }
  if (serverConfig.type !== "remote" || !serverConfig.oauth) {
    throw new ValetError("MCP_CONFIG", `server ${server} has no oauth config`);
  }
  return serverConfig;
};

const cmdAuth = async (
  args: string[],
  authLogin: typeof oauthLogin = oauthLogin,
): Promise<void> => {
  const flags = parseFlags(args, { json: true, noBrowser: true, positionalMax: 1 });
  const server = flags.positionals[0];
  if (server === undefined) throw new ValetError("MCP_BAD_REQUEST", "auth requires a server");
  if (!isValidServerName(server)) {
    throw new ValetError(
      "MCP_CONFIG",
      `server name must match ${SERVER_NAME_PATTERN.source} and must not contain __`,
    );
  }
  const serverConfig = requireRemoteOAuthServer(server);
  const result = await authLogin(server, serverConfig, {
    noBrowser: flags.noBrowser,
    log: (line) => {
      if (flags.json) process.stderr.write(`${line}\n`);
      else printOut(line);
    },
  });
  if (flags.json) {
    jsonOut({ ok: true, ...result });
    return;
  }
  printOut(`authenticated ${server}`);
};

const cmdLogout = async (args: string[]): Promise<void> => {
  const flags = parseFlags(args, { json: true, positionalMax: 1 });
  const server = flags.positionals[0];
  if (server === undefined) throw new ValetError("MCP_BAD_REQUEST", "logout requires a server");
  if (!isValidServerName(server)) {
    throw new ValetError(
      "MCP_CONFIG",
      `server name must match ${SERVER_NAME_PATTERN.source} and must not contain __`,
    );
  }
  const removed = oauthLogout(server);
  if (flags.json) jsonOut({ ok: true, server, removed });
  else printOut(removed ? `logged out ${server}` : `no stored oauth state for ${server}`);
};

export const main = async (
  argv: string[],
  overrides: { authLogin?: typeof oauthLogin } = {},
): Promise<void> => {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    printOut(USAGE);
    return;
  }
  if (command === "--version" || command === "-v") {
    printOut(VERSION);
    return;
  }
  if (command === "daemon") {
    parseFlags(rest, { positionalMax: 0 });
    await runDaemon();
    return;
  }
  if (command === "shim") {
    const flags = parseFlags(rest, { positionalMax: 1 });
    const server = flags.positionals[0];
    if (server !== undefined && !isValidServerName(server)) {
      throw new ValetError(
        "MCP_CONFIG",
        `server name must match ${SERVER_NAME_PATTERN.source} and must not contain __`,
      );
    }
    await runShim(server);
    return;
  }
  if (command === "status") return cmdStatus(rest);
  if (command === "doctor") return cmdDoctor(rest);
  if (command === "refresh") return cmdRefresh(rest);
  if (command === "stop") return cmdStop(rest);
  if (command === "shutdown") return cmdShutdown(rest);
  if (command === "adopt") return cmdAdopt(rest);
  if (command === "sync") return cmdSync(rest);
  if (command === "auth") return cmdAuth(rest, overrides.authLogin);
  if (command === "logout") return cmdLogout(rest);
  throw new ValetError(
    "MCP_BAD_REQUEST",
    `unknown command: ${command}\nRun mcp-valet --help for usage.`,
  );
};

const isEntrypoint = (): boolean => {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return invoked === fileURLToPath(import.meta.url);
  }
};

if (isEntrypoint()) {
  main(process.argv.slice(2)).catch((error) => {
    fail(error);
  });
}

export const _internal = { localDoctorChecks, offlineStatus };
