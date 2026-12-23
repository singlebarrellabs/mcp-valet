import fs from "node:fs";
import net from "node:net";
import {
  type Catalog,
  type CatalogEntry,
  emptyCatalog,
  loadCatalog,
  saveCatalog,
} from "./catalog.ts";
import {
  expandEnvValue,
  filterTools,
  loadConfig,
  SERVER_NAME_PATTERN,
  type ServerConfig,
  serverHash,
  type ToolDef,
  toolAllowed,
  type ValetConfig,
} from "./config.ts";
import {
  acquireExclusiveLock,
  cleanupOrphanedUpstreams,
  type LockHandle,
  ownStartTime,
  PROTOCOL_VERSION,
  readMetadata,
  runtimeAdd,
  runtimeClear,
  runtimeRemove,
  writeMetadata,
} from "./daemon-control.ts";
import type { DaemonNotification, DaemonRequest, DaemonResponse } from "./daemon-ipc.ts";
import { ConfigError, errorMessage, SecretRedactor, ValetError } from "./errors.ts";
import { assertPrivateMode, writeFileAtomicPrivate } from "./fs-utils.ts";
import { localDoctorChecks } from "./inspect.ts";
import {
  catalogPath,
  configPath,
  daemonLockPath,
  ensurePrivateDir,
  logPath,
  metadataPath,
  pidPath,
  socketPath,
  stateDir,
} from "./paths.ts";
import { getProcessInfo, isPidAlive } from "./process-info.ts";
import { sanitizeToolResult } from "./sanitize.ts";
import { Semaphore } from "./semaphore.ts";
import { createUpstream, type UpstreamClient } from "./upstream.ts";
import { VERSION } from "./version.ts";

const GATEWAY_TOOL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

type InitAttempt = {
  callDependents: number;
  promise: Promise<void>;
};

type Entry = {
  key: string;
  server: string;
  hash: string;
  config: ServerConfig;
  client: UpstreamClient;
  semaphore: Semaphore;
  initialized: boolean;
  initAttempt: InitAttempt | null;
  inFlight: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lifetimeTimer: ReturnType<typeof setTimeout> | null;
  lifetimeAt: number | null;
  retired: boolean;
  lastError?: string;
};

type FailureState = {
  failures: number;
  parkedUntil: number;
};

type CallContext = {
  server: string;
  socket: net.Socket | null;
  elicitation: boolean;
};

type ClientRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  socket: net.Socket | null;
  context?: CallContext;
};

type GatewayIssue = {
  server: string;
  tool?: string;
  name?: string;
  reason: string;
};

type GatewayBuild = {
  tools: ToolDef[];
  issues: GatewayIssue[];
};

const parseCounters = (config: ServerConfig) => ({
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
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class ValetDaemon {
  private readonly entries = new Map<string, Entry>();
  private readonly failures = new Map<string, FailureState>();
  private readonly lastErrors = new Map<string, string>();
  private readonly connections = new Set<net.Socket>();
  private readonly callContexts: CallContext[] = [];
  private readonly clientRequests = new Map<number, ClientRequest>();
  private nextClientRequestId = 1;
  private readonly redactor = new SecretRedactor();
  private catalog: Catalog = loadCatalog();
  private server: net.Server | null = null;
  private lock: LockHandle | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private shuttingDown = false;

  private log(message: string): void {
    try {
      ensurePrivateDir(stateDir());
      fs.appendFileSync(
        logPath(),
        `${new Date().toISOString()} ${this.redactor.redact(message)}\n`,
        {
          mode: 0o600,
        },
      );
      fs.chmodSync(logPath(), 0o600);
    } catch {
      /* logging must not fail the daemon */
    }
  }

  private redactError(error: unknown): ValetError {
    let wrapped: ValetError;
    if (error instanceof ValetError) {
      wrapped = new ValetError(error.code, this.redactor.redact(error.message), error.data);
      if ((error as ValetError & { retryable?: boolean }).retryable === true) {
        (wrapped as ValetError & { retryable?: boolean }).retryable = true;
      }
      return wrapped;
    }
    const message = this.redactor.redact(errorMessage(error));
    wrapped = new ValetError("MCP_INTERNAL", message);
    if ((error as { retryable?: boolean })?.retryable === true) {
      (wrapped as ValetError & { retryable?: boolean }).retryable = true;
    }
    return wrapped;
  }

  private loadCurrentConfig(): ValetConfig {
    return loadConfig();
  }

  private serverConfig(config: ValetConfig, name: string): ServerConfig {
    if (!name) throw new ValetError("MCP_BAD_REQUEST", "missing server name");
    const server = config.servers[name];
    if (!server) throw new ValetError("MCP_UNKNOWN_SERVER", `unknown MCP server: ${name}`);
    return server;
  }

  private failureKey(server: string, hash: string): string {
    return `${server}\u0000${hash}`;
  }

  private addSecrets(config: ServerConfig): void {
    const maps =
      config.type === "local"
        ? [config.env]
        : [
            config.headers,
            config.oauth
              ? Object.fromEntries(
                  Object.entries(config.oauth).filter(
                    (entry): entry is [string, string] => typeof entry[1] === "string",
                  ),
                )
              : {},
          ];
    for (const map of maps) {
      for (const value of Object.values(map)) {
        for (const match of value.matchAll(/\{env:([^}]+)\}/g)) {
          const secret = process.env[match[1]];
          if (secret) this.redactor.add(secret);
        }
        try {
          this.redactor.add(expandEnvValue(value));
        } catch {
          /* missing env is reported at operation time */
        }
      }
    }
  }

  private getEntry(server: string, config: ServerConfig, hash: string): Entry {
    const key = this.failureKey(server, hash);
    const existing = this.entries.get(key);
    if (existing && !existing.retired && existing.client.alive) {
      existing.semaphore.updateLimits(config.maxConcurrent, config.maxQueued);
      return existing;
    }
    if (existing) {
      existing.client.close();
      this.entries.delete(key);
    }
    this.addSecrets(config);
    let entry!: Entry;
    let client: UpstreamClient;
    try {
      client = createUpstream(config, {
        server,
        onSecret: (value) => this.redactor.add(value),
        canonicalConfigPath: configPath(),
        onToolsChanged: () => this.onToolsChanged(server, hash),
        onExit: () => {
          if (entry?.client.pid) runtimeRemove(server, key, entry.client.pid);
        },
        onServerRequest: (method, _id, params) => this.forwardServerRequest(server, method, params),
      });
    } catch (error) {
      throw this.redactError(error);
    }
    entry = {
      key,
      server,
      hash,
      config,
      client,
      semaphore: new Semaphore(config.maxConcurrent, config.maxQueued),
      initialized: false,
      initAttempt: null,
      inFlight: 0,
      idleTimer: null,
      lifetimeTimer: null,
      lifetimeAt: null,
      retired: false,
    };
    this.entries.set(key, entry);
    this.resetIdle(entry);
    this.armLifetime(entry);
    this.log(`started ${server}`);
    if (config.type === "local" && client.pid) void this.trackRuntime(entry, client.pid);
    return entry;
  }

  private async trackRuntime(entry: Entry, pid: number): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (entry.retired) return;
      const info = getProcessInfo(pid);
      if (info) {
        try {
          runtimeAdd({
            server: entry.server,
            key: entry.key,
            pid,
            pgid: info.pgid,
            command: info.command,
            startedAt: info.startTime,
          });
        } catch {
          /* runtime metadata is best-effort */
        }
        return;
      }
      await sleep(20);
    }
  }

  private retireEntry(entry: Entry): void {
    entry.retired = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.lifetimeTimer) {
      clearTimeout(entry.lifetimeTimer);
      entry.lifetimeTimer = null;
    }
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    if (entry.client.pid) runtimeRemove(entry.server, entry.key, entry.client.pid);
  }

  private armLifetime(entry: Entry): void {
    if (entry.lifetimeTimer) {
      clearTimeout(entry.lifetimeTimer);
      entry.lifetimeTimer = null;
    }
    const lifetimeMs = parseCounters(entry.config).maxLifetimeMs;
    if (lifetimeMs <= 0 || entry.retired) {
      entry.lifetimeAt = null;
      return;
    }
    entry.lifetimeAt = Date.now() + lifetimeMs;
    entry.lifetimeTimer = setTimeout(() => {
      entry.lifetimeTimer = null;
      this.expireLifetime(entry);
    }, lifetimeMs);
    entry.lifetimeTimer.unref?.();
  }

  private expireLifetime(entry: Entry): void {
    if (entry.retired) return;
    if (entry.inFlight > 0 || entry.initAttempt) {
      entry.lifetimeTimer = setTimeout(() => {
        entry.lifetimeTimer = null;
        this.expireLifetime(entry);
      }, 1000);
      entry.lifetimeTimer.unref?.();
      return;
    }
    void (async () => {
      try {
        if (entry.client.terminate) await entry.client.terminate();
        else entry.client.close();
      } finally {
        this.retireEntry(entry);
        this.log(`lifetime stop ${entry.server}`);
      }
    })();
  }

  private scheduleExpiredLifetime(entry: Entry): void {
    if (entry.retired || entry.lifetimeAt === null) return;
    if (Date.now() < entry.lifetimeAt) return;
    if (entry.inFlight > 0 || entry.initAttempt) return;
    const timer = setTimeout(() => this.expireLifetime(entry), 0);
    timer.unref?.();
  }

  private resetIdle(entry: Entry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    const idleMs = parseCounters(entry.config).idleTimeoutMs;
    if (idleMs <= 0 || entry.retired) {
      entry.idleTimer = null;
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.retired) return;
      if (entry.inFlight > 0 || entry.initAttempt) {
        this.resetIdle(entry);
        return;
      }
      void (async () => {
        try {
          if (entry.client.terminate) await entry.client.terminate();
          else entry.client.close();
        } finally {
          this.retireEntry(entry);
          this.log(`idle stop ${entry.server}`);
        }
      })();
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  private recordFailure(server: string, config: ServerConfig, hash: string, error: unknown): void {
    const code = (error as { code?: string })?.code;
    if (code === "MCP_AUTH_REQUIRED" || code === "MCP_AUTH_STATE" || code === "MCP_AUTH") {
      this.log(`failure ${server}: ${errorMessage(error)}`);
      return;
    }
    const key = this.failureKey(server, hash);
    const state = this.failures.get(key) ?? { failures: 0, parkedUntil: 0 };
    state.failures += 1;
    const parkAfter = parseCounters(config).parkAfterFailures;
    if (parkAfter > 0 && state.failures >= parkAfter) {
      state.parkedUntil = Date.now() + parseCounters(config).parkedRetryMs;
      this.log(`parked ${server} until ${new Date(state.parkedUntil).toISOString()}`);
    }
    this.failures.set(key, state);
    this.log(`failure ${server}: ${errorMessage(error)}`);
  }

  private clearFailure(server: string, hash: string): void {
    const key = this.failureKey(server, hash);
    this.failures.delete(key);
    this.lastErrors.delete(key);
  }

  private pruneFailures(config: ValetConfig): void {
    const valid = new Set(
      Object.entries(config.servers).map(([name, serverConfig]) =>
        this.failureKey(name, serverHash(serverConfig)),
      ),
    );
    for (const key of this.failures.keys()) {
      if (!valid.has(key)) {
        this.failures.delete(key);
        this.lastErrors.delete(key);
      }
    }
    for (const key of [...this.lastErrors.keys()]) {
      if (!valid.has(key)) this.lastErrors.delete(key);
    }
  }

  private normalizeCallError(error: unknown): ValetError {
    let wrapped: ValetError;
    if (error instanceof ConfigError) wrapped = this.redactError(error);
    else if (error instanceof ValetError) wrapped = this.redactError(error);
    else wrapped = new ValetError("MCP_TRANSPORT", this.redactor.redact(errorMessage(error)));
    if ((error as { retryable?: boolean })?.retryable === true) {
      (wrapped as ValetError & { retryable?: boolean }).retryable = true;
    }
    return wrapped;
  }

  private normalizeInitError(server: string, error: unknown): ValetError {
    let wrapped: ValetError;
    if (error instanceof ConfigError) wrapped = error;
    else if (error instanceof ValetError) wrapped = error;
    else {
      wrapped = new ValetError(
        "MCP_TRANSPORT",
        `MCP ${server}/initialize failed: ${errorMessage(error)}`,
      );
    }
    if ((error as { retryable?: boolean })?.retryable === true) {
      (wrapped as ValetError & { retryable?: boolean }).retryable = true;
    }
    return wrapped;
  }

  private async performInit(entry: Entry, attempt: InitAttempt): Promise<void> {
    const { initTimeoutMs } = parseCounters(entry.config);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, initTimeoutMs);
    timer.unref?.();
    let failure: unknown = null;
    try {
      await entry.client.initialize({ signal: controller.signal });
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(timer);
    }
    if (!failure && !timedOut) {
      entry.initialized = true;
      return;
    }
    const raw = timedOut
      ? new ValetError(
          "MCP_TIMEOUT",
          `MCP ${entry.server}/initialize timed out after ${initTimeoutMs}ms`,
        )
      : this.normalizeInitError(entry.server, failure);
    const wrapped = this.redactError(raw);
    if (entry.config.type === "local" && entry.client.terminate) {
      await entry.client.terminate();
      this.retireEntry(entry);
    } else {
      entry.client.reset?.();
      entry.initialized = false;
    }
    entry.lastError = wrapped.message;
    this.lastErrors.set(entry.key, wrapped.message);
    if (attempt.callDependents > 0)
      this.recordFailure(entry.server, entry.config, entry.hash, wrapped);
    this.log(`initialize failed ${entry.server}: ${wrapped.message}`);
    throw wrapped;
  }

  private ensureInitialized(entry: Entry, kind: "call" | "list"): Promise<void> {
    if (entry.initialized) return Promise.resolve();
    if (entry.initAttempt) {
      if (kind === "call") entry.initAttempt.callDependents += 1;
      return entry.initAttempt.promise;
    }
    const attempt = {
      callDependents: kind === "call" ? 1 : 0,
      promise: Promise.resolve(),
    } satisfies InitAttempt;
    entry.initAttempt = attempt;
    attempt.promise = this.performInit(entry, attempt).finally(() => {
      if (entry.initAttempt === attempt) entry.initAttempt = null;
    });
    return attempt.promise;
  }

  private async runWithEntry<T>(
    server: string,
    config: ServerConfig,
    hash: string,
    kind: "call" | "list",
    opName: string,
    fn: (entry: Entry, signal: AbortSignal) => Promise<T>,
    context?: CallContext,
  ): Promise<T> {
    while (true) {
      if (this.shuttingDown) {
        throw new ValetError("MCP_DAEMON_UNAVAILABLE", "valet daemon is shutting down");
      }
      const entry = this.getEntry(server, config, hash);
      const release = await entry.semaphore.acquire();
      entry.inFlight += 1;
      let registered = false;
      try {
        if (entry.retired) continue;
        if (context) {
          this.callContexts.push(context);
          registered = true;
        }
        try {
          await this.ensureInitialized(entry, kind);
        } catch (error) {
          if (!entry.retired) this.resetIdle(entry);
          throw error;
        }
        if (entry.retired) continue;
        const { timeoutMs } = parseCounters(config);
        const controller = new AbortController();
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs);
          timer.unref?.();
        }
        let value: T | undefined;
        let failure: unknown = null;
        try {
          value = await fn(entry, controller.signal);
        } catch (error) {
          failure = error;
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (timedOut) {
          if (config.type === "local" && entry.client.terminate) {
            await entry.client.terminate();
            this.retireEntry(entry);
            this.log(`timeout terminate ${server}/${opName}`);
          }
          const suffix = config.type === "remote" ? "; remote operation may still be running" : "";
          const error = new ValetError(
            "MCP_TIMEOUT",
            `MCP ${server}/${opName} timed out after ${timeoutMs}ms${suffix}`,
          );
          entry.lastError = error.message;
          this.lastErrors.set(entry.key, error.message);
          if (kind === "call") this.recordFailure(server, config, hash, error);
          if (!entry.retired) this.resetIdle(entry);
          throw error;
        }
        if (failure) {
          if (entry.client.consumeInitializationReset?.()) entry.initialized = false;
          const wrapped = this.normalizeCallError(failure);
          entry.lastError = wrapped.message;
          this.lastErrors.set(entry.key, wrapped.message);
          if (kind === "call") this.recordFailure(server, config, hash, wrapped);
          if (!entry.retired) this.resetIdle(entry);
          throw wrapped;
        }
        entry.lastError = undefined;
        this.resetIdle(entry);
        if (kind === "call") this.clearFailure(server, hash);
        else this.lastErrors.delete(entry.key);
        return value as T;
      } finally {
        if (registered && context) {
          const index = this.callContexts.lastIndexOf(context);
          if (index >= 0) this.callContexts.splice(index, 1);
          this.cleanupContextRequests(context);
        }
        entry.inFlight -= 1;
        release();
        this.scheduleExpiredLifetime(entry);
      }
    }
  }

  private onToolsChanged(server: string, hash: string): void {
    const cached = this.catalog.servers[server];
    if (cached?.hash === hash) {
      delete this.catalog.servers[server];
      saveCatalog(this.catalog);
    }
    const notification: DaemonNotification = {
      type: "notification",
      method: "notifications/tools/list_changed",
      server,
    };
    const line = JSON.stringify(notification) + "\n";
    for (const socket of this.connections) {
      try {
        socket.write(line);
      } catch {
        /* disconnected */
      }
    }
  }

  private async listServerTools(
    server: string,
    config: ServerConfig,
    hash: string,
    force = false,
  ): Promise<ToolDef[]> {
    const cached = this.catalog.servers[server];
    if (!force && cached?.hash === hash) return filterTools(cached.tools, config);
    const result = await this.runWithEntry(
      server,
      config,
      hash,
      "list",
      "tools/list",
      async (entry, signal) => {
        return {
          tools: await entry.client.listTools({ signal }),
          instructions: entry.client.instructions,
        };
      },
    );
    const catalogEntry: CatalogEntry = {
      hash,
      tools: result.tools,
      updatedAt: Date.now(),
    };
    if (result.instructions !== undefined) catalogEntry.instructions = result.instructions;
    this.catalog.servers[server] = catalogEntry;
    saveCatalog(this.catalog);
    this.log(`catalog ${server} (${result.tools.length} tools)`);
    return filterTools(result.tools, config);
  }

  private buildGateway(config: ValetConfig, lists: Map<string, ToolDef[]>): GatewayBuild {
    const entries: Array<{ server: string; tool: ToolDef; name: string; valid: boolean }> = [];
    const issues: GatewayIssue[] = [];
    for (const [server, tools] of [...lists.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (config.servers[server]?.enabled === false) continue;
      for (const tool of tools) {
        const name = `${server}__${tool.name}`;
        const valid = GATEWAY_TOOL_PATTERN.test(name);
        if (!valid) {
          issues.push({ server, tool: tool.name, name, reason: "invalid gateway tool name" });
          continue;
        }
        entries.push({ server, tool, name, valid });
      }
    }
    const counts = new Map<string, number>();
    for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
    const tools: ToolDef[] = [];
    for (const entry of entries) {
      if ((counts.get(entry.name) ?? 0) > 1) {
        issues.push({
          server: entry.server,
          tool: entry.tool.name,
          name: entry.name,
          reason: "colliding gateway tool name",
        });
        continue;
      }
      tools.push({ ...entry.tool, name: entry.name });
    }
    return { tools, issues };
  }

  private computeGatewayIssues(config: ValetConfig): GatewayIssue[] {
    const lists = new Map<string, ToolDef[]>();
    for (const [server, serverConfig] of Object.entries(config.servers)) {
      if (serverConfig.enabled === false) continue;
      const cached = this.catalog.servers[server];
      if (cached && cached.hash === serverHash(serverConfig)) {
        lists.set(server, filterTools(cached.tools, serverConfig));
      }
    }
    return this.buildGateway(config, lists).issues;
  }

  private async gatewayTools(config: ValetConfig): Promise<ToolDef[]> {
    const lists = new Map<string, ToolDef[]>();
    for (const [server, serverConfig] of Object.entries(config.servers)) {
      if (serverConfig.enabled === false) continue;
      const hash = serverHash(serverConfig);
      try {
        lists.set(server, await this.listServerTools(server, serverConfig, hash));
      } catch (error) {
        this.log(`listTools failed ${server}: ${errorMessage(error)}`);
      }
    }
    const built = this.buildGateway(config, lists);
    for (const issue of built.issues) this.log(`gateway issue ${JSON.stringify(issue)}`);
    return built.tools;
  }

  private resolveTool(
    config: ValetConfig,
    toolName: string,
    scopedServer?: string,
  ): { server: string; actualTool: string; config: ServerConfig } {
    if (scopedServer) {
      const serverConfig = this.serverConfig(config, scopedServer);
      return { server: scopedServer, actualTool: toolName, config: serverConfig };
    }
    const names = Object.keys(config.servers).sort((a, b) => b.length - a.length);
    for (const server of names) {
      const prefix = `${server}__`;
      if (toolName.startsWith(prefix)) {
        return {
          server,
          actualTool: toolName.slice(prefix.length),
          config: config.servers[server],
        };
      }
    }
    throw new ValetError("MCP_UNKNOWN_TOOL", `unknown gateway tool: ${toolName}`);
  }

  private async callTool(
    server: string,
    tool: string,
    args: unknown,
    config: ServerConfig,
    hash: string,
    context?: CallContext,
  ): Promise<unknown> {
    const attempts = Math.max(0, config.maxRetries);
    const parked = this.failures.get(this.failureKey(server, hash))?.parkedUntil ?? 0;
    if (parked > Date.now()) {
      throw new ValetError(
        "MCP_PARKED",
        `MCP ${server} is parked until ${new Date(parked).toISOString()}`,
      );
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await this.runWithEntry(
          server,
          config,
          hash,
          "call",
          tool,
          async (entry, signal) => {
            return entry.client.callTool(tool, args, { signal });
          },
          context,
        );
        return config.sanitizeResults ? sanitizeToolResult(result) : result;
      } catch (error) {
        if (attempt >= attempts) throw error;
        if ((error as { retryable?: boolean })?.retryable !== true) throw error;
        const delay = Math.min(config.retryBackoffMs * 2 ** attempt, 2_147_483_647);
        if (delay > 0) await sleep(delay);
      }
    }
  }

  private async stopEntries(server?: string): Promise<number> {
    const targets = [...this.entries.values()].filter(
      (entry) => !server || entry.server === server,
    );
    await Promise.all(
      targets.map(async (entry) => {
        try {
          if (entry.client.terminate) await entry.client.terminate();
          else entry.client.close();
        } finally {
          this.retireEntry(entry);
        }
      }),
    );
    return targets.length;
  }

  private status(): unknown {
    const config = this.loadCurrentConfig();
    this.pruneFailures(config);
    const issues = this.computeGatewayIssues(config);
    const servers: Record<string, unknown> = {};
    for (const [name, serverConfig] of Object.entries(config.servers)) {
      const hash = serverHash(serverConfig);
      const cached = this.catalog.servers[name];
      const entry = this.entries.get(this.failureKey(name, hash));
      const failure = this.failures.get(this.failureKey(name, hash));
      servers[name] = {
        enabled: serverConfig.enabled,
        type: serverConfig.type,
        cachedTools: cached && cached.hash === hash ? cached.tools.length : 0,
        catalogFresh: Boolean(cached && cached.hash === hash),
        loaded: Boolean(entry?.client.alive && !entry.retired),
        initialized: entry?.initialized ?? false,
        inFlight: entry?.inFlight ?? 0,
        lastError: this.lastErrors.get(this.failureKey(name, hash)) ?? entry?.lastError ?? null,
        failures: failure?.failures ?? 0,
        parkedUntil:
          failure && failure.parkedUntil > Date.now()
            ? new Date(failure.parkedUntil).toISOString()
            : null,
      };
    }
    return {
      daemon: {
        pid: process.pid,
        socket: socketPath(),
        protocol: PROTOCOL_VERSION,
        version: VERSION,
        config: configPath(),
        stateDir: stateDir(),
        catalog: catalogPath(),
      },
      servers,
      gatewayIssues: issues,
    };
  }

  private doctor(): unknown {
    const checks = localDoctorChecks().map((check) =>
      check.message !== undefined
        ? { ...check, message: this.redactor.redact(check.message) }
        : check,
    );
    const metadata = readMetadata();
    checks.push({
      name: "daemon-pid",
      ok: isPidAlive(process.pid),
      message: `${process.pid}`,
    });
    checks.push({
      name: "socket-reachable",
      ok: fs.existsSync(socketPath()),
      message: socketPath(),
    });
    checks.push({
      name: "protocol-match",
      ok: metadata?.protocol === PROTOCOL_VERSION,
      message: `daemon=${metadata?.protocol ?? "unknown"} client=${PROTOCOL_VERSION}`,
    });
    return { ok: checks.every((check) => check.ok), checks, status: this.status() };
  }

  private rpcError(code: number, message: string): Error & { rpcCode: number } {
    const error = new ValetError("MCP_BAD_REQUEST", this.redactor.redact(message)) as ValetError & {
      rpcCode: number;
    };
    error.rpcCode = code;
    return error;
  }

  private async forwardServerRequest(
    server: string,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    if (method !== "elicitation/create") {
      throw this.rpcError(-32601, `mcp-valet does not support server request method ${method}`);
    }
    const mode =
      params && typeof params === "object" && !Array.isArray(params)
        ? (params as Record<string, unknown>).mode
        : undefined;
    if (mode !== undefined && mode !== "form") {
      throw this.rpcError(-32601, `mcp-valet does not support elicitation mode ${String(mode)}`);
    }
    const contexts = [...this.callContexts].filter(
      (item) => item.server === server && item.socket && !item.socket.destroyed,
    );
    if (contexts.length !== 1) {
      throw this.rpcError(-32601, "elicitation requires a single active call for the server");
    }
    const context = contexts[0];
    const socket = context.socket;
    if (!socket) {
      throw this.rpcError(-32601, "elicitation requires a single active call for the server");
    }
    if (!context.elicitation) {
      throw this.rpcError(-32601, "connected client does not support elicitation");
    }
    const id = this.nextClientRequestId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const waiter = this.clientRequests.get(id);
        if (!waiter) return;
        this.clientRequests.delete(id);
        waiter.cleanup();
        waiter.reject(new ValetError("MCP_TIMEOUT", "elicitation request timed out"));
      }, 300_000);
      timer.unref?.();
      this.clientRequests.set(id, {
        resolve,
        reject,
        cleanup: () => clearTimeout(timer),
        socket,
        context,
      });
      try {
        socket.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
      } catch (error) {
        const waiter = this.clientRequests.get(id);
        if (waiter) {
          this.clientRequests.delete(id);
          waiter.cleanup();
        }
        reject(error as Error);
      }
    });
  }

  private cleanupContextRequests(context: CallContext): void {
    for (const [id, waiter] of [...this.clientRequests.entries()]) {
      if (waiter.context !== context) continue;
      this.clientRequests.delete(id);
      waiter.cleanup();
      waiter.reject(
        new ValetError("MCP_TIMEOUT", "tool call ended before the client answered elicitation"),
      );
    }
  }

  private cleanupSocketRequests(socket: net.Socket): void {
    for (const [id, waiter] of [...this.clientRequests.entries()]) {
      if (waiter.socket !== socket) continue;
      this.clientRequests.delete(id);
      waiter.cleanup();
      waiter.reject(new ValetError("MCP_DAEMON_UNAVAILABLE", "client disconnected"));
    }
  }

  private async handleRequest(request: DaemonRequest, socket?: net.Socket): Promise<unknown> {
    const op = String(request.op ?? "");
    if (op === "ping") {
      return { ok: true, protocol: PROTOCOL_VERSION, version: VERSION, pid: process.pid };
    }
    if (op === "shutdown") {
      if (!this.shuttingDown) setImmediate(() => void this.shutdown());
      return { ok: true };
    }
    if (this.shuttingDown) {
      throw new ValetError("MCP_DAEMON_UNAVAILABLE", "valet daemon is shutting down");
    }
    const config = this.loadCurrentConfig();
    this.pruneFailures(config);
    if (op === "status") return this.status();
    if (op === "doctor") return this.doctor();
    if (op === "listTools") {
      if (request.server) {
        const serverConfig = this.serverConfig(config, request.server);
        if (!serverConfig.enabled) {
          throw new ValetError("MCP_DISABLED", `MCP ${request.server} is disabled`);
        }
        const hash = serverHash(serverConfig);
        return { tools: await this.listServerTools(request.server, serverConfig, hash) };
      }
      return { tools: await this.gatewayTools(config) };
    }
    if (op === "refresh") {
      if (request.server) delete this.catalog.servers[request.server];
      else this.catalog = emptyCatalog();
      saveCatalog(this.catalog);
      return { ok: true };
    }
    if (op === "stop") return { stopped: await this.stopEntries(request.server) };
    if (op === "callTool") {
      const tool = String(request.tool ?? "");
      if (!tool) throw new ValetError("MCP_BAD_REQUEST", "callTool needs a tool name");
      const resolved = this.resolveTool(config, tool, request.server);
      if (!resolved.config.enabled) {
        throw new ValetError("MCP_DISABLED", `MCP ${resolved.server} is disabled`);
      }
      if (!toolAllowed(resolved.actualTool, resolved.config)) {
        throw new ValetError(
          "MCP_UNKNOWN_TOOL",
          `MCP ${resolved.server} has no tool: ${resolved.actualTool}`,
        );
      }
      const hash = serverHash(resolved.config);
      const capabilities = request.clientCapabilities;
      const elicitCap =
        capabilities && typeof capabilities === "object"
          ? (capabilities as Record<string, unknown>).elicitation
          : undefined;
      const elicitation = Boolean(
        elicitCap &&
          typeof elicitCap === "object" &&
          !Array.isArray(elicitCap) &&
          Object.hasOwn(elicitCap, "form") &&
          (elicitCap as Record<string, unknown>).form !== null &&
          typeof (elicitCap as Record<string, unknown>).form === "object",
      );
      const context: CallContext = {
        server: resolved.server,
        socket: socket ?? null,
        elicitation,
      };
      const result = await this.callTool(
        resolved.server,
        resolved.actualTool,
        request.arguments,
        resolved.config,
        hash,
        context,
      );
      return { result };
    }
    throw new ValetError("MCP_BAD_REQUEST", `unknown daemon operation: ${op}`);
  }

  private writeResponse(socket: net.Socket, response: DaemonResponse): void {
    try {
      if (!socket.destroyed) socket.write(JSON.stringify(response) + "\n");
    } catch {
      /* client disconnected */
    }
  }

  private onConnection(socket: net.Socket): void {
    this.connections.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const cut = buffer.indexOf("\n");
        if (cut < 0) break;
        const line = buffer.slice(0, cut).trim();
        buffer = buffer.slice(cut + 1);
        if (!line) continue;
        let request: DaemonRequest & {
          type?: string;
          error?: { message?: unknown };
          result?: unknown;
        };
        try {
          request = JSON.parse(line) as typeof request;
        } catch {
          continue;
        }
        if (request.type === "response") {
          const waiter = this.clientRequests.get(Number(request.id));
          if (!waiter || waiter.socket !== socket) continue;
          this.clientRequests.delete(Number(request.id));
          waiter.cleanup();
          if (request.error) {
            waiter.reject(
              new ValetError(
                "MCP_TRANSPORT",
                this.redactor.redact(String(request.error.message ?? "client request failed")),
              ),
            );
          } else {
            waiter.resolve(request.result);
          }
          continue;
        }
        void this.handleRequest(request, socket).then(
          (result) => this.writeResponse(socket, { id: request.id, result }),
          (error) => {
            const wrapped = this.redactError(error);
            this.writeResponse(socket, {
              id: request.id,
              error: { message: wrapped.message, code: wrapped.code, data: wrapped.data },
            });
          },
        );
      }
    });
    socket.on("close", () => {
      this.connections.delete(socket);
      this.cleanupSocketRequests(socket);
    });
    socket.on("error", () => {
      this.connections.delete(socket);
      this.cleanupSocketRequests(socket);
    });
  }

  async start(): Promise<void> {
    ensurePrivateDir(stateDir());
    process.umask(0o077);
    this.lock = acquireExclusiveLock(daemonLockPath());
    if (!this.lock) {
      throw new ValetError("MCP_DAEMON_UNAVAILABLE", "another valet daemon holds daemon.lock");
    }
    try {
      await cleanupOrphanedUpstreams();
      runtimeClear();
      const target = socketPath();
      try {
        fs.unlinkSync(target);
      } catch {
        /* no stale socket */
      }
      const server = net.createServer((socket) => this.onConnection(socket));
      this.server = server;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(target, () => resolve());
      });
      fs.chmodSync(target, 0o600);
      assertPrivateMode(target, 0o600);
      writeFileAtomicPrivate(pidPath(), String(process.pid));
      const self = getProcessInfo(process.pid);
      writeMetadata({
        pid: process.pid,
        pgid: self?.pgid,
        command: self?.command,
        version: VERSION,
        protocol: PROTOCOL_VERSION,
        socket: target,
        startedAt: ownStartTime(),
      });
      const idleExitMs = Math.max(50, Number(process.env.MCP_VALET_DAEMON_IDLE_MS ?? 300_000));
      this.idleTimer = setInterval(() => {
        if (this.connections.size === 0 && this.entries.size === 0) {
          this.log("daemon idle exit");
          void this.shutdown();
        }
      }, idleExitMs);
      this.idleTimer.unref?.();
      process.once("SIGTERM", () => void this.shutdown());
      process.once("SIGINT", () => void this.shutdown());
      this.log(`daemon started pid=${process.pid} socket=${target}`);
    } catch (error) {
      this.lock?.release();
      this.lock = null;
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    await this.stopEntries();
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      setTimeout(resolve, 500).unref?.();
    });
    runtimeClear();
    for (const file of [socketPath(), pidPath(), metadataPath(), daemonLockPath()]) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* already gone */
      }
    }
    this.lock?.release();
    this.lock = null;
    this.log("daemon stopped");
    process.exit(0);
  }
}

export const runDaemon = async (): Promise<void> => {
  ensurePrivateDir(stateDir());
  const daemon = new ValetDaemon();
  try {
    await daemon.start();
  } catch {
    process.exit(1);
  }
  await new Promise<void>(() => {
    /* keep process alive until shutdown() exits */
  });
};

export const readDaemonMetadata = readMetadata;
export type { GatewayIssue };
export { GATEWAY_TOOL_PATTERN, SERVER_NAME_PATTERN };
