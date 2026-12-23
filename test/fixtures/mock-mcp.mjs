import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";

const env = process.env;
const name = env.MOCK_NAME || "mock";
const appendLine = (file, line) => {
  if (!file) return;
  try {
    fs.appendFileSync(file, line + "\n", { mode: 0o600 });
  } catch {
    /* ignore logging errors */
  }
};

if (env.MOCK_SPAWN_LOG) appendLine(env.MOCK_SPAWN_LOG, String(process.pid));
if (env.MOCK_PID_FILE) {
  try {
    fs.writeFileSync(env.MOCK_PID_FILE, String(process.pid), { mode: 0o600 });
  } catch {
    /* ignore */
  }
}
if (env.MOCK_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
}
if (env.MOCK_GRANDCHILD_PID_FILE) {
  const pidFile = env.MOCK_GRANDCHILD_PID_FILE;
  const ignoreTerm = env.MOCK_GRANDCHILD_IGNORE_SIGTERM === "1";
  const code = `${ignoreTerm ? "process.on('SIGTERM',()=>{});" : ""}require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), {mode:0o600}); setInterval(()=>{},1000)`;
  const child = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
  child.unref();
}

const baseTools = [
  {
    name: "echo",
    description: "Echo input",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" }, ms: { type: "number" } },
      additionalProperties: true,
    },
  },
  {
    name: "slow",
    description: "Sleep then return",
    inputSchema: {
      type: "object",
      properties: { ms: { type: "number" } },
      additionalProperties: true,
    },
  },
  {
    name: "marker",
    description: "Sleep then write a marker file",
    inputSchema: {
      type: "object",
      properties: { ms: { type: "number" } },
      additionalProperties: true,
    },
  },
  {
    name: "fail",
    description: "Return a JSON-RPC error",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
  {
    name: "isError",
    description: "Return isError true tool result",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
  {
    name: "notify",
    description: "Send tools/list_changed",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
  {
    name: "server_request",
    description: "Send a server-initiated request",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
];

let tools = baseTools;
if (env.MOCK_WEIRD_TOOLS === "1") {
  tools = [
    ...baseTools,
    { name: "dup", description: "duplicate one", inputSchema: { type: "object" } },
    { name: "dup", description: "duplicate two", inputSchema: { type: "object" } },
    { name: "bad.tool", description: "invalid gateway name", inputSchema: { type: "object" } },
  ];
}
if (env.MOCK_ELICIT === "1") {
  tools = [
    ...tools,
    {
      name: "elicit",
      description: "Request an elicitation",
      inputSchema: { type: "object", properties: {}, additionalProperties: true },
    },
  ];
}

const pendingElicitations = new Map();
let nextElicitationId = 1000;

const send = (message) => {
  process.stdout.write(JSON.stringify(message) + "\n");
};

const result = (id, value) => send({ jsonrpc: "2.0", id, result: value });
const error = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

const protocolVersion =
  env.MOCK_PROTOCOL === "missing" ? undefined : env.MOCK_PROTOCOL || "2025-11-25";

const handleInitialize = (id) => {
  const mode = env.MOCK_INIT_MODE || "ok";
  if (mode === "hang") return;
  if (mode === "fail") {
    error(id, -32000, env.MOCK_FAIL_MESSAGE || "init failed");
    return;
  }
  const reply = () => {
    const response = {
      protocolVersion,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name, version: "1.0.0" },
    };
    if (typeof env.MOCK_INSTRUCTIONS === "string") response.instructions = env.MOCK_INSTRUCTIONS;
    if (protocolVersion === undefined) delete response.protocolVersion;
    result(id, response);
  };
  const delay = Number(env.MOCK_INIT_DELAY_MS || 0);
  if (mode === "slow" && delay > 0) setTimeout(reply, delay);
  else reply();
};
void handleInitialize;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const callTool = async (id, params) => {
  const tool = params?.name;
  const args = params?.arguments ?? {};
  if (env.MOCK_CALL_LOG) {
    try {
      appendLine(env.MOCK_CALL_LOG, JSON.stringify({ name: tool, args }));
    } catch {
      /* ignore */
    }
  }
  if (tool === "echo") {
    result(id, {
      content: [
        { type: "text", text: typeof args.text === "string" ? args.text : JSON.stringify(args) },
      ],
    });
    return;
  }
  if (tool === "slow") {
    const ms = typeof args.ms === "number" ? args.ms : Number(env.MOCK_SLOW_MS || 500);
    await sleep(ms);
    result(id, { content: [{ type: "text", text: "slept" }] });
    return;
  }
  if (tool === "marker") {
    const ms = typeof args.ms === "number" ? args.ms : Number(env.MOCK_MARKER_MS || 500);
    await sleep(ms);
    if (env.MOCK_MARKER_FILE) {
      try {
        fs.writeFileSync(env.MOCK_MARKER_FILE, "marker", { mode: 0o600 });
      } catch {
        /* ignore */
      }
    }
    result(id, { content: [{ type: "text", text: "marked" }] });
    return;
  }
  if (tool === "fail") {
    error(id, -32001, "tool exploded");
    return;
  }
  if (tool === "isError") {
    result(id, { content: [{ type: "text", text: "failure result" }], isError: true });
    return;
  }
  if (tool === "notify") {
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} });
    }, 30);
    result(id, { content: [{ type: "text", text: "notified" }] });
    return;
  }
  if (tool === "elicit") {
    const requestId = nextElicitationId++;
    const answer = new Promise((resolve) => {
      pendingElicitations.set(requestId, resolve);
    });
    send({
      jsonrpc: "2.0",
      id: requestId,
      method: "elicitation/create",
      params: {
        message: "Confirm action?",
        requestedSchema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
        },
      },
    });
    const response = await answer;
    result(id, { content: [{ type: "text", text: JSON.stringify(response) }] });
    return;
  }
  if (tool === "server_request") {
    pendingServerRequest = true;
    send({ jsonrpc: "2.0", id: 900, method: "sampling/createMessage", params: { prompt: "hi" } });
    result(id, { content: [{ type: "text", text: "requested" }] });
    return;
  }
  result(id, { content: [{ type: "text", text: `unknown tool: ${String(tool)}` }], isError: true });
};

let pendingServerRequest = false;

const handleMessage = (message) => {
  if (!message || typeof message !== "object") return;
  if (message.method && message.id != null) {
    if (message.method === "initialize") {
      handleInitialize(message.id);
      return;
    }
    if (message.method === "tools/list") {
      if (env.MOCK_LIST_LOG) appendLine(env.MOCK_LIST_LOG, "list");
      const delay = Number(env.MOCK_LIST_DELAY_MS || 0);
      const reply = () => result(message.id, { tools });
      if (delay > 0) setTimeout(reply, delay);
      else reply();
      return;
    }
    if (message.method === "tools/call") {
      void callTool(message.id, message.params).catch((err) =>
        error(message.id, -32603, String(err)),
      );
      return;
    }
    if (message.method.startsWith("notifications/")) return;
    error(message.id, -32601, `method not found: ${message.method}`);
    return;
  }
  if (!message.method && message.id != null) {
    if (pendingServerRequest && message.id === 900 && env.MOCK_SERVER_REQ_RESPONSE_FILE) {
      pendingServerRequest = false;
      try {
        fs.writeFileSync(env.MOCK_SERVER_REQ_RESPONSE_FILE, JSON.stringify(message), {
          mode: 0o600,
        });
      } catch {
        /* ignore */
      }
    }
    const resolver = pendingElicitations.get(message.id);
    if (resolver) {
      pendingElicitations.delete(message.id);
      resolver(message.error ? { error: message.error } : { result: message.result });
    }
  }
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  handleMessage(message);
});

// Keep the fixture process alive even if its stdin closes so orphan cleanup can be tested.
setInterval(() => {}, 1000);
