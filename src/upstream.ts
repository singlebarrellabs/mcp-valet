import { type ChildProcess, spawn } from "node:child_process";
import {
  expandedEnv,
  expandedHeaders,
  type LocalServerConfig,
  type RemoteServerConfig,
  resolveCommand,
  resolveCwd,
  type ServerConfig,
  type ToolDef,
} from "./config.ts";
import { ConfigError, ValetError } from "./errors.ts";
import { usableInstructions } from "./instruction-limits.ts";
import type { BearerTokenSource } from "./oauth.ts";
import { OAuthClient } from "./oauth.ts";
import { VERSION } from "./version.ts";

export type UpstreamCallOptions = { signal?: AbortSignal };

export interface UpstreamClient {
  readonly alive: boolean;
  readonly pid?: number;
  readonly instructions: string | undefined;
  initialize(options?: UpstreamCallOptions): Promise<void>;
  listTools(options?: UpstreamCallOptions): Promise<ToolDef[]>;
  callTool(name: string, args: unknown, options?: UpstreamCallOptions): Promise<unknown>;
  consumeInitializationReset?(): boolean;
  reset?(): void;
  close(): void;
  terminate?(): Promise<void>;
}

type StdioOptions = {
  timeoutMs?: number;
  canonicalConfigPath?: string;
  onToolsChanged?: () => void;
  onExit?: () => void;
  onServerRequest?: (method: string, id: unknown) => void;
};

const markRetryable = <T extends Error>(error: T): T & { retryable: true } => {
  (error as T & { retryable?: boolean }).retryable = true;
  return error as T & { retryable: true };
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

export class StdioUpstream implements UpstreamClient {
  private readonly proc: ChildProcess;
  private readonly pending = new Map<number, Pending>();
  private buffer = "";
  private nextId = 1;
  private readonly timeoutMs: number;
  private readonly onToolsChanged?: () => void;
  private readonly onExit?: () => void;
  private readonly onServerRequest?: (method: string, id: unknown) => void;
  private closed = false;
  private spawned = false;
  private failure: Error | null = null;
  private instructionsValue: string | undefined;

  constructor(config: LocalServerConfig, options: StdioOptions = {}) {
    this.timeoutMs = Math.max(0, options.timeoutMs ?? 60_000);
    this.onToolsChanged = options.onToolsChanged;
    this.onExit = options.onExit;
    this.onServerRequest = options.onServerRequest;
    const env: Record<string, string | undefined> = { ...process.env, ...expandedEnv(config) };
    const cwd = resolveCwd(config, options.canonicalConfigPath);
    const [bin, ...args] = resolveCommand(config, options.canonicalConfigPath);
    this.proc = spawn(bin, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    this.proc.stdout?.setEncoding("utf8");
    this.proc.stdout?.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.drain();
    });
    this.proc.stderr?.on("data", () => {});
    this.proc.on("spawn", () => {
      this.spawned = true;
    });
    this.proc.on("error", (error: Error) => this.fail(this.spawned ? error : markRetryable(error)));
    this.proc.on("exit", () => {
      this.fail(new Error("MCP server exited before responding"));
      this.onExit?.();
    });
  }

  get alive(): boolean {
    return !this.closed && this.failure === null;
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  get instructions(): string | undefined {
    return this.instructionsValue;
  }

  private fail(error: Error): void {
    this.failure = error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  private drain(): void {
    for (;;) {
      const cut = this.buffer.indexOf("\n");
      if (cut < 0) break;
      const line = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut + 1);
      if (!line.startsWith("{")) continue;
      let message: {
        method?: string | number;
        id?: string | number | null;
        error?: unknown;
        result?: unknown;
      };
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.method !== undefined) {
        if (message.method === "notifications/tools/list_changed") this.onToolsChanged?.();
        else if (message.id != null) {
          this.onServerRequest?.(String(message.method), message.id);
          this.replyMethodNotFound(message.id);
        }
        continue;
      }
      if (message.id == null) continue;
      const waiter = this.pending.get(Number(message.id));
      if (!waiter) continue;
      this.pending.delete(Number(message.id));
      if (message.error) {
        waiter.reject(
          new ValetError("MCP_TRANSPORT", `upstream error: ${JSON.stringify(message.error)}`),
        );
      } else {
        waiter.resolve(message.result);
      }
    }
  }

  private replyMethodNotFound(id: unknown): void {
    if (this.closed) return;
    try {
      this.proc.stdin?.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: "mcp-valet does not support server-to-client requests yet",
          },
        }) + "\n",
      );
    } catch {
      /* server gone */
    }
  }

  private send(
    method: string,
    params: unknown,
    notification = false,
    options?: UpstreamCallOptions,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("MCP client closed"));
    if (this.failure) return Promise.reject(this.failure);
    const id = notification ? undefined : this.nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method, params };
    if (id !== undefined) payload.id = id;
    if (id === undefined) {
      try {
        this.proc.stdin?.write(JSON.stringify(payload) + "\n");
        return Promise.resolve(undefined);
      } catch (error) {
        return Promise.reject(error as Error);
      }
    }
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(new Error("MCP operation aborted"));
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let done = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        signal?.removeEventListener?.("abort", onAbort);
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        if (this.pending.delete(id)) cleanup();
        reject(new Error("MCP operation aborted"));
      };
      const waiter: Pending = {
        resolve: (value) => {
          if (done) return;
          done = true;
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          if (done) return;
          done = true;
          cleanup();
          reject(error);
        },
        cleanup: () => {
          if (!done) cleanup();
        },
      };
      if (!signal && this.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (done) return;
          done = true;
          if (this.pending.delete(id)) cleanup();
          reject(new ValetError("MCP_TRANSPORT", `MCP timeout: ${method}`));
        }, this.timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, waiter);
      signal?.addEventListener?.("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      try {
        this.proc.stdin?.write(JSON.stringify(payload) + "\n");
      } catch (error) {
        if (this.pending.delete(id)) cleanup();
        done = true;
        reject(error as Error);
      }
    });
  }

  async initialize(options?: UpstreamCallOptions): Promise<void> {
    const result = await this.send(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "mcp-valet", version: VERSION },
      },
      false,
      options,
    );
    const parsed = result as { protocolVersion?: unknown; instructions?: unknown } | undefined;
    const version = parsed?.protocolVersion;
    if (version !== "2025-11-25" && version !== "2025-06-18") {
      throw new ValetError(
        "MCP_TRANSPORT",
        "upstream returned unsupported or missing protocol version",
      );
    }
    this.instructionsValue = usableInstructions(parsed?.instructions);
    await this.send("notifications/initialized", {}, true);
  }

  async listTools(options?: UpstreamCallOptions): Promise<ToolDef[]> {
    const result = (await this.send("tools/list", {}, false, options)) as
      | { tools?: ToolDef[] }
      | undefined;
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async callTool(name: string, args: unknown, options?: UpstreamCallOptions): Promise<unknown> {
    return this.send("tools/call", { name, arguments: args ?? {} }, false, options);
  }

  private signalProcess(signal: NodeJS.Signals): void {
    const pid = this.proc.pid;
    if (pid && pid > 1) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        /* no process group */
      }
    }
    try {
      this.proc.kill(signal);
    } catch {
      /* already gone */
    }
  }

  private hasExited(): boolean {
    return this.proc.exitCode !== null || this.proc.signalCode !== null;
  }

  private processGroupAlive(pid: number): boolean {
    if (!pid || pid <= 1) return false;
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  private async waitForGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.hasExited() && !this.processGroupAlive(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return this.hasExited() && !this.processGroupAlive(pid);
  }

  async terminate(): Promise<void> {
    this.closed = true;
    const pid = this.proc.pid;
    if (!pid || pid <= 1) return;
    if (!this.hasExited() || this.processGroupAlive(pid)) this.signalProcess("SIGTERM");
    if (await this.waitForGroupExit(pid, 1000)) return;
    this.signalProcess("SIGKILL");
    await this.waitForGroupExit(pid, 1000);
  }

  close(): void {
    if (this.closed) return;
    void this.terminate().catch(() => {});
  }
}

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  result?: unknown;
  error?: unknown;
};

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const SUPPORTED_UPSTREAM_VERSIONS = new Set(["2025-11-25", "2025-06-18"]);

const readLimitedBody = async (response: Response, maxBytes: number): Promise<string> => {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* already closed */
        }
        throw new ValetError("MCP_TRANSPORT", "upstream response exceeds 16 MiB limit");
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
};

export class HttpUpstream implements UpstreamClient {
  private readonly config: RemoteServerConfig;
  private readonly headers: Record<string, string>;
  private sessionId: string | null = null;
  private negotiatedVersion = "2025-11-25";
  private nextId = 1;
  private failure: Error | null = null;
  private initializationReset = false;
  private instructionsValue: string | undefined;
  private readonly onServerRequest?: (method: string, id: unknown) => void;
  private readonly auth?: BearerTokenSource;
  private readonly onSecret?: (value: string) => void;

  constructor(
    config: RemoteServerConfig,
    options: {
      onServerRequest?: (method: string, id: unknown) => void;
      auth?: BearerTokenSource;
      onSecret?: (value: string) => void;
    } = {},
  ) {
    this.config = config;
    this.headers = expandedHeaders(config);
    this.onServerRequest = options.onServerRequest;
    this.auth = options.auth;
    this.onSecret = options.onSecret;
  }

  get alive(): boolean {
    return this.failure === null;
  }

  get instructions(): string | undefined {
    return this.instructionsValue;
  }

  consumeInitializationReset(): boolean {
    const reset = this.initializationReset;
    this.initializationReset = false;
    return reset;
  }

  reset(): void {
    this.sessionId = null;
    this.negotiatedVersion = "2025-11-25";
    this.failure = null;
    this.initializationReset = false;
    this.instructionsValue = undefined;
  }

  private parseMessages(text: string): JsonRpcMessage[] {
    const trimmed = text.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new ValetError("MCP_TRANSPORT", "malformed JSON response from upstream");
      }
      if (Array.isArray(parsed)) return parsed as JsonRpcMessage[];
      return [parsed as JsonRpcMessage];
    }
    const messages: JsonRpcMessage[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      try {
        const parsed = JSON.parse(data) as JsonRpcMessage | JsonRpcMessage[];
        if (Array.isArray(parsed)) messages.push(...parsed);
        else if (parsed && typeof parsed === "object") messages.push(parsed);
      } catch {
        /* non-JSON SSE event */
      }
    }
    if (messages.length === 0) {
      throw new ValetError("MCP_TRANSPORT", "malformed response from upstream");
    }
    return messages;
  }

  private async request(
    payload: Record<string, unknown>,
    notification = false,
    options?: UpstreamCallOptions,
  ): Promise<unknown> {
    if (this.failure) throw this.failure;
    const signal = options?.signal;
    let retriedAuth = false;
    for (;;) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": this.negotiatedVersion,
        ...this.headers,
      };
      if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
      if (this.auth) {
        const token = await this.auth.getBearerToken(retriedAuth, signal);
        this.onSecret?.(token);
        headers.Authorization = `Bearer ${token}`;
      }
      try {
        const response = await fetch(this.config.url, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
          signal,
          redirect: "error",
        });
        if (response.status === 401 && this.auth && !retriedAuth) {
          retriedAuth = true;
          try {
            await response.body?.cancel();
          } catch {
            /* ignore */
          }
          continue;
        }
        const sid = response.headers.get("mcp-session-id");
        if (sid) this.sessionId = sid;
        if ((response.status === 400 || response.status === 404) && this.sessionId) {
          this.sessionId = null;
          this.negotiatedVersion = "2025-11-25";
          this.initializationReset = true;
        }
        if (!response.ok && response.status !== 202) {
          const body = await readLimitedBody(response, 64 * 1024).catch(() => "");
          throw new ValetError(
            "MCP_TRANSPORT",
            `MCP HTTP ${response.status}${body ? `: ${body.slice(0, 500)}` : ""}`,
          );
        }
        const contentLength = Number(response.headers.get("content-length") ?? 0);
        if (contentLength > MAX_BODY_BYTES) {
          try {
            await response.body?.cancel();
          } catch {
            /* ignore */
          }
          throw new ValetError("MCP_TRANSPORT", "upstream response exceeds 16 MiB limit");
        }
        const text = await readLimitedBody(response, MAX_BODY_BYTES);
        if (!text.trim()) return undefined;
        const messages = this.parseMessages(text);
        for (const message of messages) {
          if (message.method !== undefined && message.id != null) {
            // Server-initiated requests have no channel in this client transport; log and ignore.
            this.onServerRequest?.(String(message.method), message.id);
          }
        }
        if (notification) return undefined;
        const match = messages.find(
          (message) => message.method === undefined && message.id === payload.id,
        );
        if (!match) {
          throw new ValetError("MCP_TRANSPORT", "upstream response did not include matching id");
        }
        if (match.error) {
          throw new ValetError("MCP_TRANSPORT", `upstream error: ${JSON.stringify(match.error)}`);
        }
        return match.result;
      } catch (error) {
        if (!signal?.aborted && !(error instanceof ValetError)) {
          this.failure = error as Error;
        }
        throw error;
      }
    }
  }

  async initialize(options?: UpstreamCallOptions): Promise<void> {
    const result = await this.request(
      {
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "mcp-valet", version: VERSION },
        },
      },
      false,
      options,
    );
    if (!result || typeof result !== "object") {
      throw new ValetError("MCP_TRANSPORT", "initialize returned no result");
    }
    const parsed = result as { protocolVersion?: unknown; instructions?: unknown };
    const version = parsed.protocolVersion;
    if (typeof version !== "string" || !SUPPORTED_UPSTREAM_VERSIONS.has(version)) {
      throw new ValetError(
        "MCP_TRANSPORT",
        "upstream returned unsupported or missing protocol version",
      );
    }
    this.negotiatedVersion = version;
    this.instructionsValue = usableInstructions(parsed.instructions);
    await this.request({ method: "notifications/initialized", params: {} }, true, options);
  }

  async listTools(options?: UpstreamCallOptions): Promise<ToolDef[]> {
    const result = (await this.request(
      { id: this.nextId++, method: "tools/list", params: {} },
      false,
      options,
    )) as { tools?: ToolDef[] } | undefined;
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async callTool(name: string, args: unknown, options?: UpstreamCallOptions): Promise<unknown> {
    return this.request(
      { id: this.nextId++, method: "tools/call", params: { name, arguments: args ?? {} } },
      false,
      options,
    );
  }

  close(): void {
    /* no child process */
  }
}

export const createUpstream = (
  config: ServerConfig,
  options: {
    server?: string;
    canonicalConfigPath?: string;
    onToolsChanged?: () => void;
    onExit?: () => void;
    onServerRequest?: (method: string, id: unknown) => void;
    auth?: BearerTokenSource;
    onSecret?: (value: string) => void;
  } = {},
): UpstreamClient => {
  if (config.type === "remote") {
    if (config.transport === "sse") {
      throw new ValetError("MCP_TRANSPORT", "legacy SSE transport is not implemented yet");
    }
    const auth =
      options.auth ??
      (config.oauth
        ? new OAuthClient(options.server ?? "", config, { onSecret: options.onSecret })
        : undefined);
    return new HttpUpstream(config, {
      onServerRequest: options.onServerRequest,
      auth,
      onSecret: options.onSecret,
    });
  }
  return new StdioUpstream(config, {
    canonicalConfigPath: options.canonicalConfigPath,
    onToolsChanged: options.onToolsChanged,
    onExit: options.onExit,
    onServerRequest: options.onServerRequest,
  });
};

export const isConfigError = (error: unknown): error is ConfigError => error instanceof ConfigError;
