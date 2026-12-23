import readline from "node:readline";
import { connectDaemon } from "./daemon-control.ts";
import type { DaemonClient } from "./daemon-ipc.ts";
import { errorMessage } from "./errors.ts";
import { cachedInstructions } from "./instructions.ts";
import { VERSION } from "./version.ts";

const SUPPORTED_VERSIONS = new Set(["2025-11-25", "2025-06-18"]);

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: unknown;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message?: unknown };
};

const send = (message: unknown): void => {
  process.stdout.write(JSON.stringify(message) + "\n");
};

const sendError = (
  id: number | string | null | undefined,
  code: number,
  message: string,
  data?: unknown,
): void => {
  send({
    jsonrpc: "2.0",
    id: id === undefined ? null : id,
    error: data === undefined ? { code, message } : { code, message, data },
  });
};

export const runShim = async (scopedServer?: string): Promise<void> => {
  const state: {
    daemon: DaemonClient | null;
    pending: Promise<DaemonClient> | null;
    capabilities?: Record<string, unknown>;
  } = {
    daemon: null,
    pending: null,
    capabilities: undefined,
  };
  const pendingClientRequests = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let serverRequestSeq = 1;
  const forwardServerRequest = (method: string, params: unknown): Promise<unknown> => {
    if (method !== "elicitation/create") {
      return Promise.reject(
        new Error(`mcp-valet does not support server request method ${method}`),
      );
    }
    const id = `mcp-valet-${serverRequestSeq++}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingClientRequests.delete(id);
        reject(new Error("client request timed out"));
      }, 300_000);
      timer.unref?.();
      pendingClientRequests.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  };

  const getDaemon = (): Promise<DaemonClient> => {
    if (state.daemon?.connected) return Promise.resolve(state.daemon);
    if (state.daemon && !state.daemon.connected) {
      state.daemon.close();
      state.daemon = null;
    }
    if (!state.pending) {
      state.pending = connectDaemon().then(
        (client) => {
          state.daemon = client;
          state.pending = null;
          client.onRequest(forwardServerRequest);
          client.onNotification((notification) => {
            if (notification.method !== "notifications/tools/list_changed") return;
            if (scopedServer && notification.server !== scopedServer) return;
            send({
              jsonrpc: "2.0",
              method: "notifications/tools/list_changed",
            });
          });
          return client;
        },
        (error) => {
          state.pending = null;
          throw error;
        },
      );
    }
    return state.pending;
  };

  const mapError = (id: number | string | null | undefined, error: unknown): void => {
    const code = (error as { code?: string })?.code;
    const extra = (error as { data?: unknown })?.data;
    const data: Record<string, unknown> = {};
    if (code) data.code = code;
    if (extra !== undefined) data.data = extra;
    sendError(id, -32000, errorMessage(error), Object.keys(data).length > 0 ? data : undefined);
  };

  const handleRequest = async (message: JsonRpcRequest): Promise<void> => {
    const id = message.id;
    const method = message.method;
    const params = message.params ?? {};
    const validId =
      id === undefined ||
      id === null ||
      typeof id === "string" ||
      (typeof id === "number" && Number.isFinite(id));
    if (message.jsonrpc !== "2.0" || !validId) {
      sendError(id !== undefined && validId ? id : null, -32600, "Invalid Request");
      return;
    }
    if (typeof method !== "string") {
      sendError(id, -32600, "Invalid Request");
      return;
    }
    if (!("id" in message)) {
      // Client notifications (initialized, cancelled, etc.) are accepted and ignored.
      return;
    }
    if (method === "initialize") {
      if (params.capabilities && typeof params.capabilities === "object") {
        state.capabilities = params.capabilities as Record<string, unknown>;
      }
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = SUPPORTED_VERSIONS.has(requested) ? requested : "2025-11-25";
      const result: Record<string, unknown> = {
        protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: {
          name: scopedServer ? `mcp-valet:${scopedServer}` : "mcp-valet",
          version: VERSION,
        },
      };
      const instructions = cachedInstructions(scopedServer);
      if (instructions !== undefined) result.instructions = instructions;
      send({ jsonrpc: "2.0", id, result });
      return;
    }
    if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      try {
        const client = await getDaemon();
        const result = (await client.request("listTools", {
          server: scopedServer,
        })) as { tools?: unknown[] };
        send({ jsonrpc: "2.0", id, result: { tools: result?.tools ?? [] } });
      } catch (error) {
        mapError(id, error);
      }
      return;
    }
    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      if (!toolName) {
        sendError(id, -32602, "tools/call requires a tool name");
        return;
      }
      try {
        const client = await getDaemon();
        const result = (await client.request("callTool", {
          server: scopedServer,
          tool: toolName,
          arguments: params.arguments,
          ...(state.capabilities ? { clientCapabilities: state.capabilities } : {}),
        })) as { result?: unknown };
        send({ jsonrpc: "2.0", id, result: result?.result });
      } catch (error) {
        mapError(id, error);
      }
      return;
    }
    sendError(id, -32601, `Method not found: ${method}`);
  };

  const inFlight = new Set<Promise<void>>();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: JsonRpcRequest;
    try {
      message = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      sendError(null, -32600, "Invalid Request");
      return;
    }
    if (message.method === undefined && message.id !== undefined) {
      const waiter = pendingClientRequests.get(String(message.id));
      if (waiter) {
        pendingClientRequests.delete(String(message.id));
        if (message.error) {
          waiter.reject(new Error(String(message.error.message ?? "client error")));
        } else {
          waiter.resolve(message.result);
        }
        return;
      }
    }
    const pending = handleRequest(message).finally(() => {
      inFlight.delete(pending);
    });
    inFlight.add(pending);
  });
  await new Promise<void>((resolve) => {
    rl.once("close", () => resolve());
  });
  await Promise.allSettled([...inFlight]);
  state.daemon?.close();
};

export const shimMain = async (server?: string): Promise<void> => {
  await runShim(server);
};
