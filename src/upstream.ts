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
import { ConfigError, errorMessage, ValetError } from "./errors.ts";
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

type ServerRequestHandler = (
  method: string,
  id: unknown,
  params?: unknown,
) => Promise<unknown> | unknown;

type StdioOptions = {
  timeoutMs?: number;
  canonicalConfigPath?: string;
  onToolsChanged?: () => void;
  onExit?: () => void;
  onServerRequest?: ServerRequestHandler;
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
  private readonly onServerRequest?: ServerRequestHandler;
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
        params?: unknown;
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
          void this.handleServerRequest(String(message.method), message.id, message.params);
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

  private async handleServerRequest(method: string, id: unknown, params: unknown): Promise<void> {
    if (this.closed) return;
    const handler = this.onServerRequest;
    if (!handler) {
      this.replyMethodNotFound(id);
      return;
    }
    try {
      const result = await handler(method, id, params);
      this.writeServerResponse(id, { result: result ?? {} });
    } catch (error) {
      const code =
        typeof (error as { rpcCode?: unknown })?.rpcCode === "number"
          ? Number((error as { rpcCode: number }).rpcCode)
          : -32603;
      this.writeServerResponse(id, { error: { code, message: errorMessage(error) } });
    }
  }

  private writeServerResponse(id: unknown, body: { result?: unknown; error?: unknown }): void {
    if (this.closed) return;
    try {
      this.proc.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
    } catch {
      /* server gone */
    }
  }

  private replyMethodNotFound(id: unknown): void {
    this.writeServerResponse(id, {
      error: { code: -32601, message: "mcp-valet does not support this server request" },
    });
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
        capabilities: { elicitation: { form: {} } },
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
  params?: unknown;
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
  private readonly onServerRequest?: ServerRequestHandler;
  private readonly auth?: BearerTokenSource;
  private readonly onSecret?: (value: string) => void;

  constructor(
    config: RemoteServerConfig,
    options: {
      onServerRequest?: ServerRequestHandler;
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
            // Server-initiated requests have no reply channel in this client transport.
            try {
              const pending = this.onServerRequest?.(String(message.method), message.id);
              if (pending && typeof (pending as Promise<unknown>).catch === "function") {
                void (pending as Promise<unknown>).catch(() => {});
              }
            } catch {
              /* ignore handler failures */
            }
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

type SsePending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

type SseEndpointWaiter = {
  resolve: (value: string) => void;
  reject: (error: Error) => void;
};

export class SseUpstream implements UpstreamClient {
  private readonly config: RemoteServerConfig;
  private readonly baseHeaders: Record<string, string>;
  private readonly auth?: BearerTokenSource;
  private readonly onSecret?: (value: string) => void;
  private readonly onToolsChanged?: () => void;
  private readonly onServerRequest?: ServerRequestHandler;
  private readonly pending = new Map<number, SsePending>();
  private nextId = 1;
  private failure: Error | null = null;
  private closed = false;
  private controller: AbortController | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private streamReady: Promise<void> | null = null;
  private generation = 0;
  private endpoint: string | null = null;
  private endpointWaiter: SseEndpointWaiter | null = null;
  private instructionsValue: string | undefined;

  constructor(
    config: RemoteServerConfig,
    options: {
      onToolsChanged?: () => void;
      onServerRequest?: ServerRequestHandler;
      auth?: BearerTokenSource;
      onSecret?: (value: string) => void;
    } = {},
  ) {
    this.config = config;
    this.baseHeaders = expandedHeaders(config);
    this.onToolsChanged = options.onToolsChanged;
    this.onServerRequest = options.onServerRequest;
    this.auth = options.auth;
    this.onSecret = options.onSecret;
  }

  get alive(): boolean {
    return !this.closed && this.failure === null;
  }

  get instructions(): string | undefined {
    return this.instructionsValue;
  }

  private fail(error: Error): void {
    if (!this.failure) this.failure = error;
    for (const waiter of this.pending.values()) {
      waiter.cleanup();
      waiter.reject(error);
    }
    this.pending.clear();
    if (this.endpointWaiter) {
      const waiter = this.endpointWaiter;
      this.endpointWaiter = null;
      waiter.reject(error);
    }
  }

  private async startStream(): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    const generation = this.generation;
    const headers: Record<string, string> = { accept: "text/event-stream", ...this.baseHeaders };
    if (this.auth) {
      const token = await this.auth.getBearerToken(false, controller.signal);
      this.onSecret?.(token);
      headers.Authorization = `Bearer ${token}`;
    }
    if (generation !== this.generation) {
      controller.abort();
      throw new ValetError("MCP_TRANSPORT", "MCP SSE client reset");
    }
    let response: Response;
    try {
      response = await fetch(this.config.url, {
        method: "GET",
        headers,
        signal: controller.signal,
        redirect: "error",
      });
    } catch (error) {
      const failure = new ValetError(
        "MCP_TRANSPORT",
        `MCP SSE connection failed: ${errorMessage(error)}`,
      );
      if (generation === this.generation) this.fail(failure);
      throw failure;
    }
    if (generation !== this.generation) {
      controller.abort();
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      throw new ValetError("MCP_TRANSPORT", "MCP SSE client reset");
    }
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      const failure = new ValetError("MCP_TRANSPORT", `MCP SSE HTTP ${response.status}`);
      if (generation === this.generation) this.fail(failure);
      throw failure;
    }
    if (!response.body) {
      const failure = new ValetError("MCP_TRANSPORT", "MCP SSE response has no body");
      if (generation === this.generation) this.fail(failure);
      throw failure;
    }
    const reader = response.body.getReader();
    this.reader = reader;
    void this.pump(reader, controller.signal, generation);
  }

  private ensureStream(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("MCP client closed"));
    if (this.failure) return Promise.reject(this.failure);
    if (!this.streamReady) {
      const promise = this.startStream();
      this.streamReady = promise;
      promise.catch(() => {
        if (this.streamReady === promise) this.streamReady = null;
      });
    }
    return this.streamReady;
  }

  private handleEndpoint(data: string): void {
    let url: URL;
    try {
      url = new URL(data.trim(), this.config.url);
    } catch {
      this.fail(new ValetError("MCP_TRANSPORT", "MCP SSE endpoint URL is invalid"));
      return;
    }
    const base = new URL(this.config.url);
    if (url.origin !== base.origin || url.username || url.password) {
      this.fail(new ValetError("MCP_TRANSPORT", "MCP SSE endpoint origin mismatch"));
      return;
    }
    this.endpoint = url.toString();
    if (this.endpointWaiter) {
      const waiter = this.endpointWaiter;
      this.endpointWaiter = null;
      waiter.resolve(this.endpoint);
    }
  }

  private handleMessage(data: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(data) as JsonRpcMessage;
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (message.method !== undefined) {
      if (message.method === "notifications/tools/list_changed") this.onToolsChanged?.();
      else if (message.id != null) {
        void this.handleServerRequest(message.method, message.id, message.params);
      }
      return;
    }
    if (message.id == null) return;
    const waiter = this.pending.get(Number(message.id));
    if (!waiter) return;
    this.pending.delete(Number(message.id));
    waiter.cleanup();
    if (message.error) {
      waiter.reject(
        new ValetError("MCP_TRANSPORT", `upstream error: ${JSON.stringify(message.error)}`),
      );
    } else {
      waiter.resolve(message.result);
    }
  }

  private async pump(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let dataLines: string[] = [];
    let pendingBytes = 0;
    const dispatch = () => {
      const name = eventName || "message";
      const data = dataLines.join("\n");
      eventName = "";
      dataLines = [];
      pendingBytes = 0;
      if (generation !== this.generation) return;
      if (!data) return;
      if (name === "endpoint") this.handleEndpoint(data);
      else if (name === "message") this.handleMessage(data);
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(buffer, "utf8") > MAX_BODY_BYTES) {
          throw new ValetError("MCP_TRANSPORT", "MCP SSE stream exceeds 16 MiB limit");
        }
        for (;;) {
          const match = /\r?\n/.exec(buffer);
          if (!match) break;
          const line = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          if (line === "") {
            dispatch();
            continue;
          }
          if (line.startsWith(":")) continue;
          const sep = line.indexOf(":");
          const field = sep < 0 ? line : line.slice(0, sep);
          let valuePart = sep < 0 ? "" : line.slice(sep + 1);
          if (valuePart.startsWith(" ")) valuePart = valuePart.slice(1);
          if (field === "event") eventName = valuePart;
          else if (field === "data") {
            dataLines.push(valuePart);
            pendingBytes += Buffer.byteLength(valuePart, "utf8") + 1;
            if (pendingBytes > MAX_BODY_BYTES) {
              throw new ValetError("MCP_TRANSPORT", "MCP SSE stream exceeds 16 MiB limit");
            }
          }
        }
      }
      if (!signal.aborted && !this.closed && generation === this.generation) {
        this.fail(new ValetError("MCP_TRANSPORT", "MCP SSE stream ended"));
      }
    } catch (error) {
      void reader.cancel().catch(() => {});
      if (!signal.aborted && !this.closed && generation === this.generation) {
        this.fail(
          error instanceof ValetError
            ? error
            : new ValetError("MCP_TRANSPORT", `MCP SSE stream error: ${errorMessage(error)}`),
        );
      }
    }
  }

  private waitEndpoint(signal?: AbortSignal): Promise<string> {
    if (this.endpoint) return Promise.resolve(this.endpoint);
    if (this.failure) return Promise.reject(this.failure);
    if (signal?.aborted) return Promise.reject(new Error("MCP operation aborted"));
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (this.endpointWaiter === waiter) this.endpointWaiter = null;
        reject(new Error("MCP operation aborted"));
      };
      const waiter: SseEndpointWaiter = {
        resolve: (value) => {
          signal?.removeEventListener?.("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener?.("abort", onAbort);
          reject(error);
        },
      };
      this.endpointWaiter = waiter;
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }

  private async postJson(
    endpoint: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...this.baseHeaders,
      };
      if (this.auth) {
        const token = await this.auth.getBearerToken(attempt > 0, signal);
        this.onSecret?.(token);
        headers.Authorization = `Bearer ${token}`;
      }
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal,
          redirect: "error",
        });
      } catch (error) {
        throw new ValetError("MCP_TRANSPORT", `MCP SSE POST failed: ${errorMessage(error)}`);
      }
      if (response.status === 401 && this.auth && attempt === 0) {
        try {
          await response.body?.cancel();
        } catch {
          /* ignore */
        }
        continue;
      }
      if (!response.ok && response.status !== 202) {
        const body = await readLimitedBody(response, 64 * 1024).catch(() => "");
        throw new ValetError(
          "MCP_TRANSPORT",
          `MCP SSE POST HTTP ${response.status}${body ? `: ${body.slice(0, 500)}` : ""}`,
        );
      }
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      return;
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
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(new Error("MCP operation aborted"));
    return (async () => {
      await this.ensureStream();
      const endpoint = await this.waitEndpoint(signal);
      if (notification) {
        await this.postJson(endpoint, { jsonrpc: "2.0", method, params }, signal);
        return undefined;
      }
      const id = this.nextId++;
      const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method, params };
      return new Promise<unknown>((resolve, reject) => {
        let done = false;
        const onAbort = () => {
          if (done) return;
          done = true;
          if (this.pending.delete(id)) cleanup();
          reject(new Error("MCP operation aborted"));
        };
        const cleanup = () => {
          signal?.removeEventListener?.("abort", onAbort);
        };
        const waiter: SsePending = {
          resolve: (value) => {
            if (done) return;
            done = true;
            resolve(value);
          },
          reject: (error) => {
            if (done) return;
            done = true;
            reject(error);
          },
          cleanup,
        };
        this.pending.set(id, waiter);
        signal?.addEventListener?.("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        this.postJson(endpoint, payload, signal).catch((error) => {
          if (done) return;
          done = true;
          if (this.pending.delete(id)) cleanup();
          reject(error as Error);
        });
      });
    })();
  }

  private async handleServerRequest(method: string, id: unknown, params?: unknown): Promise<void> {
    const handler = this.onServerRequest;
    if (!handler) {
      await this.postJson(this.endpoint ?? "", {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "mcp-valet does not support this server request" },
      }).catch(() => {});
      return;
    }
    try {
      const result = await handler(method, id, params);
      await this.postJson(this.endpoint ?? "", { jsonrpc: "2.0", id, result: result ?? {} });
    } catch (error) {
      const rpcCode =
        typeof (error as { rpcCode?: unknown })?.rpcCode === "number"
          ? Number((error as { rpcCode: number }).rpcCode)
          : -32603;
      await this.postJson(this.endpoint ?? "", {
        jsonrpc: "2.0",
        id,
        error: { code: rpcCode, message: errorMessage(error) },
      }).catch(() => {});
    }
  }

  async initialize(options?: UpstreamCallOptions): Promise<void> {
    const result = await this.send(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: { elicitation: { form: {} } },
        clientInfo: { name: "mcp-valet", version: VERSION },
      },
      false,
      options,
    );
    if (!result || typeof result !== "object") {
      throw new ValetError("MCP_TRANSPORT", "initialize returned no result");
    }
    const parsed = result as { protocolVersion?: unknown; instructions?: unknown };
    const version = parsed.protocolVersion;
    if (
      typeof version !== "string" ||
      (!SUPPORTED_UPSTREAM_VERSIONS.has(version) && version !== "2024-11-05")
    ) {
      throw new ValetError(
        "MCP_TRANSPORT",
        "upstream returned unsupported or missing protocol version",
      );
    }
    this.instructionsValue = usableInstructions(parsed.instructions);
    await this.send("notifications/initialized", {}, true, options);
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

  reset(): void {
    this.generation += 1;
    this.controller?.abort();
    void this.reader?.cancel().catch(() => {});
    this.reader = null;
    this.streamReady = null;
    this.endpoint = null;
    this.failure = null;
    if (this.endpointWaiter) {
      const waiter = this.endpointWaiter;
      this.endpointWaiter = null;
      waiter.reject(new ValetError("MCP_TRANSPORT", "MCP SSE client reset"));
    }
    for (const waiter of this.pending.values()) {
      waiter.cleanup();
      waiter.reject(new ValetError("MCP_TRANSPORT", "MCP SSE client reset"));
    }
    this.pending.clear();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    this.controller?.abort();
    void this.reader?.cancel().catch(() => {});
    this.reader = null;
    if (this.endpointWaiter) {
      const waiter = this.endpointWaiter;
      this.endpointWaiter = null;
      waiter.reject(new ValetError("MCP_TRANSPORT", "MCP client closed"));
    }
    for (const waiter of this.pending.values()) {
      waiter.cleanup();
      waiter.reject(new ValetError("MCP_TRANSPORT", "MCP client closed"));
    }
    this.pending.clear();
  }
}

export const createUpstream = (
  config: ServerConfig,
  options: {
    server?: string;
    canonicalConfigPath?: string;
    onToolsChanged?: () => void;
    onExit?: () => void;
    onServerRequest?: ServerRequestHandler;
    auth?: BearerTokenSource;
    onSecret?: (value: string) => void;
  } = {},
): UpstreamClient => {
  if (config.type === "remote") {
    const auth =
      options.auth ??
      (config.oauth
        ? new OAuthClient(options.server ?? "", config, { onSecret: options.onSecret })
        : undefined);
    if (config.transport === "sse") {
      return new SseUpstream(config, {
        onToolsChanged: options.onToolsChanged,
        onServerRequest: options.onServerRequest,
        auth,
        onSecret: options.onSecret,
      });
    }
    return new HttpUpstream(config, {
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
