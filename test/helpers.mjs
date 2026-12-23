import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
export const PACKAGE_VERSION = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
).version;
export const CLI = path.join(ROOT, "dist", "cli.js");
export const MOCK = path.join(ROOT, "test", "fixtures", "mock-mcp.mjs");
export const SDK_STDIO = path.join(ROOT, "test", "fixtures", "sdk-stdio.mjs");
export const SDK_HTTP = path.join(ROOT, "test", "fixtures", "sdk-http.mjs");

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const waitFor = async (
  predicate,
  { timeout = 5000, interval = 40, label = "condition" } = {},
) => {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
};

export const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const tempRoot = (prefix = "mcp-valet-test-") => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, "home"), { recursive: true, mode: 0o700 });
  return root;
};

export const envForRoot = (root, extra = {}) => ({
  ...process.env,
  HOME: path.join(root, "home"),
  OPENCODE_CONFIG: "",
  MCP_VALET_CONFIG: path.join(root, "config.jsonc"),
  MCP_VALET_STATE_DIR: path.join(root, "state"),
  MCP_VALET_SOCKET: path.join(root, "state", "valet-v1.sock"),
  MCP_VALET_DAEMON_IDLE_MS: "600000",
  ...extra,
});

export const writeConfig = (root, servers, options = {}) => {
  const file = options.file ?? path.join(root, "config.jsonc");
  const text = options.raw ?? `// canonical test config\n${JSON.stringify({ servers }, null, 2)}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
};

export const mockServer = (env = {}, overrides = {}) => {
  const stringEnv = { MOCK_NAME: "mock" };
  for (const [key, value] of Object.entries(env)) stringEnv[key] = String(value);
  return {
    command: [process.execPath, MOCK],
    env: stringEnv,
    ...overrides,
  };
};

export const writeFilePrivate = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o600);
  return file;
};

export const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

export const readText = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

export const lineCount = (file) => {
  const text = readText(file);
  if (!text) return 0;
  return text.split("\n").filter((line) => line.trim().length > 0).length;
};

import { sendRawDaemonRequest } from "../dist/daemon-ipc.js";

export const ipc = async (socket, request, timeout = 5000) => {
  const response = await sendRawDaemonRequest(socket, { id: 1, ...request }, timeout);
  if (response?.error) {
    const error = new Error(String(response.error.message ?? "ipc error"));
    error.code = response.error.code;
    error.data = response.error.data;
    throw error;
  }
  return response?.result;
};

export const pingRaw = async (socket, timeout = 500) => {
  try {
    const response = await sendRawDaemonRequest(socket, { id: 1, op: "ping" }, timeout);
    return response?.result?.ok ? response.result : null;
  } catch {
    return null;
  }
};

export const daemonRequest = (env, request, timeout = 8000) =>
  ipc(env.MCP_VALET_SOCKET, request, timeout);

export const startDaemonProcess = (env, extraArgs = []) => {
  const child = spawn(process.execPath, [CLI, "daemon", ...extraArgs], {
    env,
    cwd: env.HOME,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return {
    child,
    output: () => ({ stdout, stderr }),
    waitForReady: async (timeout = 8000) => {
      const ping = await waitFor(
        async () => {
          if (child.exitCode !== null) {
            throw new Error(`daemon exited early code=${child.exitCode} stderr=${stderr}`);
          }
          const response = await pingRaw(env.MCP_VALET_SOCKET, 300);
          if (response?.protocol === 1) return response;
          return null;
        },
        { timeout, label: "daemon ping" },
      );
      return ping;
    },
  };
};

export const shutdownDaemon = async (env) => {
  try {
    await ipc(env.MCP_VALET_SOCKET, { op: "shutdown" }, 1500);
  } catch {
    /* not running */
  }
  const metadataFile = path.join(env.MCP_VALET_STATE_DIR, "daemon.json");
  try {
    const meta = readJson(metadataFile);
    await waitFor(() => !isAlive(meta.pid), { timeout: 4000, label: "daemon exit" });
  } catch {
    try {
      const meta = readJson(metadataFile);
      if (meta?.pid) process.kill(meta.pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
};

export const spawnShim = (env, args = [], options = {}) => {
  const child = spawn(process.execPath, [CLI, "shim", ...args], {
    env,
    cwd: options.cwd ?? env.HOME,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8");
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const notificationWaiters = new Set();
  const allLines = [];

  const dispatch = (message) => {
    if (message && message.method !== undefined && message.id !== undefined) {
      const reply = (body) => {
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }) + "\n");
        } catch {
          /* child gone */
        }
      };
      if (typeof options.onServerRequest !== "function") {
        reply({ error: { code: -32601, message: "test client does not handle server requests" } });
        return;
      }
      Promise.resolve()
        .then(() => options.onServerRequest(message))
        .then((result) => reply({ result: result ?? {} }))
        .catch((error) =>
          reply({ error: { code: -32603, message: String(error?.message ?? error) } }),
        );
      return;
    }
    if (message && message.id !== undefined && message.id !== null && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) {
        const error = new Error(message.error.message ?? "shim error");
        error.code = message.error.code;
        error.data = message.error.data;
        waiter.reject(error);
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    if (message?.method && message.id === undefined) {
      notifications.push(message);
      for (const waiter of [...notificationWaiters]) {
        if (waiter.method === message.method) {
          notificationWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        }
      }
    }
  };

  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const cut = buffer.indexOf("\n");
      if (cut < 0) break;
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (!line) continue;
      allLines.push(line);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      dispatch(message);
    }
  });

  const write = (message) => {
    child.stdin.write(JSON.stringify(message) + "\n");
  };

  return {
    child,
    stderr: () => stderr,
    lines: () => allLines,
    notifications: () => notifications,
    rawWrite: (line) => child.stdin.write(line),
    notify: (method, params) => write({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }),
    sendRaw: (message) => write(message),
    request: (method, params, timeoutMs = 15000) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`shim request ${method} timed out; stderr=${stderr}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        write({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
      }),
    initialize: (protocolVersion = "2025-11-25", capabilities = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`initialize timed out; stderr=${stderr}`));
        }, 10000);
        pending.set(id, { resolve, reject, timer });
        write({
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion,
            capabilities,
            clientInfo: { name: "test-client", version: "1.0.0" },
          },
        });
      }),
    list: () =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`tools/list timed out; stderr=${stderr}`));
        }, 15000);
        pending.set(id, { resolve, reject, timer });
        write({ jsonrpc: "2.0", id, method: "tools/list", params: {} });
      }),
    call: (name, args, timeoutMs = 15000) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`tools/call ${name} timed out; stderr=${stderr}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        write({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args ?? {} },
        });
      }),
    waitForNotification: (method, timeout = 5000) => {
      const existing = notifications.find((item) => item.method === method);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = { method, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          notificationWaiters.delete(waiter);
          reject(new Error(`timed out waiting for notification ${method}; stderr=${stderr}`));
        }, timeout);
        notificationWaiters.add(waiter);
      });
    },
    close: async () => {
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      if (child.exitCode === null) {
        await Promise.race([
          new Promise((resolve) => child.once("exit", resolve)),
          sleep(2000).then(() => child.kill("SIGKILL")),
        ]);
      }
    },
    kill: () => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    },
  };
};

export const cleanupRoot = (root) => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
};

export const runCliSync = (env, args, options = {}) => {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    env,
    cwd: options.cwd ?? env.HOME,
    encoding: "utf8",
    input: options.input,
    timeout: options.timeout ?? 20000,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};

export const spawnCli = (env, args, options = {}) => {
  const child = spawn(process.execPath, [CLI, ...args], {
    env,
    cwd: options.cwd ?? env.HOME,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return {
    child,
    wait: () =>
      new Promise((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
      }),
    output: () => ({ stdout, stderr }),
  };
};
