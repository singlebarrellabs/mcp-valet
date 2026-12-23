import net from "node:net";
import { socketPath } from "./paths.ts";

export type DaemonRequest = {
  id: number;
  op: string;
  server?: string;
  tool?: string;
  arguments?: unknown;
  params?: Record<string, unknown>;
  clientCapabilities?: Record<string, unknown>;
};

export type DaemonErrorPayload = { message: string; code?: string; data?: unknown };

export type DaemonResponse =
  { id: number; result: unknown } | { id: number; error: DaemonErrorPayload };

export type DaemonNotification = {
  type: "notification";
  method: string;
  server?: string;
};

export class DaemonClient {
  private socket: net.Socket | null = null;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly notifications = new Set<(message: DaemonNotification) => void>();
  private requestHandler: ((method: string, params: unknown) => Promise<unknown>) | null = null;
  private closed = false;
  private host: string;

  constructor(target = socketPath()) {
    this.host = target;
  }

  onNotification(handler: (message: DaemonNotification) => void): () => void {
    this.notifications.add(handler);
    return () => this.notifications.delete(handler);
  }

  onRequest(handler: (method: string, params: unknown) => Promise<unknown>): void {
    this.requestHandler = handler;
  }

  private failPending(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  private daemonError(message: string): Error & { code: string } {
    const error = new Error(message) as Error & { code: string };
    error.code = "MCP_DAEMON_UNAVAILABLE";
    return error;
  }

  get connected(): boolean {
    return this.socket !== null && !this.closed && this.socket.readyState === "open";
  }

  connect(): Promise<void> {
    if (this.socket && this.socket.readyState === "open") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.host);
      socket.setEncoding("utf8");
      this.socket = socket;
      this.buffer = "";
      let connected = false;
      socket.on("data", (chunk: string) => this.onData(chunk));
      socket.once("connect", () => {
        connected = true;
        resolve();
      });
      socket.on("error", (error: Error) => {
        if (this.socket === socket) this.socket = null;
        const wrapped = this.daemonError(error.message);
        if (!connected) reject(wrapped);
        else this.failPending(wrapped);
      });
      socket.on("close", () => {
        if (this.socket === socket) this.socket = null;
        if (!this.closed) this.failPending(this.daemonError("valet daemon disconnected"));
      });
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const cut = this.buffer.indexOf("\n");
      if (cut < 0) break;
      const line = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut + 1);
      if (!line) continue;
      let message: {
        type?: string;
        id?: number;
        method?: string;
        params?: unknown;
        error?: { message?: unknown; code?: string; data?: unknown };
        result?: unknown;
      } | null;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message?.type === "notification") {
        for (const handler of this.notifications) handler(message as DaemonNotification);
        continue;
      }
      if (message?.type === "request") {
        const requestId = message.id;
        const method = message.method ?? "";
        const socket = this.socket;
        const handler = this.requestHandler;
        void (async () => {
          let response: Record<string, unknown>;
          try {
            if (!handler) throw new Error("no request handler registered");
            const result = await handler(method, message?.params);
            response = { type: "response", id: requestId, result };
          } catch (error) {
            response = {
              type: "response",
              id: requestId,
              error: { message: error instanceof Error ? error.message : String(error) },
            };
          }
          try {
            if (socket && !socket.destroyed) socket.write(JSON.stringify(response) + "\n");
          } catch {
            /* disconnected */
          }
        })();
        continue;
      }
      const waiter = this.pending.get(Number(message?.id));
      if (!waiter || !message) continue;
      this.pending.delete(Number(message.id));
      if (message.error) {
        const error = new Error(String(message.error.message ?? "daemon error")) as Error & {
          code?: string;
          data?: unknown;
        };
        if (message.error.code) error.code = message.error.code;
        error.data = message.error.data;
        waiter.reject(error);
      } else {
        waiter.resolve(message.result);
      }
    }
  }

  async request(op: string, payload: Omit<DaemonRequest, "id" | "op"> = {}): Promise<unknown> {
    if (this.closed) throw this.daemonError("valet client closed");
    await this.connect();
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket) {
        reject(this.daemonError("valet daemon not connected"));
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      try {
        socket.write(JSON.stringify({ id, op, ...payload }) + "\n");
      } catch (error) {
        this.pending.delete(id);
        reject(error as Error);
      }
    });
  }

  close(): void {
    this.closed = true;
    this.socket?.end();
    this.socket = null;
  }
}

export type RawDaemonResponse = {
  result?: { ok?: boolean; [key: string]: unknown };
  error?: { message?: string; code?: string; data?: unknown };
};

export const sendRawDaemonRequest = (
  target: string,
  request: Record<string, unknown>,
  timeoutMs = 2000,
): Promise<RawDaemonResponse> =>
  new Promise((resolve, reject) => {
    const socket = net.createConnection(target);
    socket.setEncoding("utf8");
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("daemon request timed out"));
    }, timeoutMs);
    timer.unref?.();
    socket.on("connect", () => {
      socket.write(JSON.stringify(request) + "\n");
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      clearTimeout(timer);
      const line = buffer.slice(0, index).trim();
      socket.end();
      try {
        resolve(JSON.parse(line) as RawDaemonResponse);
      } catch (error) {
        reject(error as Error);
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
