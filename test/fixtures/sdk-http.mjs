import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  CreateMessageRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const tools = [
  {
    name: "sdk_http_echo",
    description: "Echo text via SDK HTTP server",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      additionalProperties: true,
    },
  },
  {
    name: "sdk_http_isError",
    description: "Return isError true",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
  {
    name: "sdk_http_error",
    description: "Throw an SDK handler error",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
  {
    name: "sdk_http_server_request",
    description: "Send a server-initiated sampling request",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
];

const server = new Server(
  { name: "sdk-http", version: "1.0.0" },
  { capabilities: { tools: { listChanged: true } } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const tool = request.params.name;
  const args = request.params.arguments ?? {};
  if (tool === "sdk_http_echo") {
    return {
      content: [{ type: "text", text: typeof args.text === "string" ? args.text : "" }],
    };
  }
  if (tool === "sdk_http_isError") {
    return { content: [{ type: "text", text: "sdk http tool error result" }], isError: true };
  }
  if (tool === "sdk_http_error") {
    throw new Error("sdk http handler exploded");
  }
  if (tool === "sdk_http_server_request") {
    try {
      await server.request(
        {
          method: "sampling/createMessage",
          params: {
            messages: [{ role: "user", content: { type: "text", text: "hi" } }],
            maxTokens: 1,
          },
        },
        CreateMessageRequestSchema,
        { timeout: 1500 },
      );
      return { content: [{ type: "text", text: "unexpected success" }] };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `request failed code=${String(error?.code)} message=${String(error?.message)}`,
          },
        ],
      };
    }
  }
  return { content: [{ type: "text", text: `unknown: ${String(tool)}` }], isError: true };
});

const transport = new StreamableHTTPServerTransport({
  sessionIdGenerator: () => crypto.randomUUID(),
});
await server.connect(transport);

const readBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return undefined;
  return JSON.parse(raw);
};

const httpServer = http.createServer(async (req, res) => {
  try {
    const body = req.method === "POST" ? await readBody(req) : undefined;
    await transport.handleRequest(req, res, body);
  } catch (error) {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: String(error) }));
    }
  }
});

httpServer.listen(0, "127.0.0.1", () => {
  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  if (process.env.MOCK_HTTP_PORT_FILE) {
    fs.writeFileSync(process.env.MOCK_HTTP_PORT_FILE, String(port), { mode: 0o600 });
  }
  process.stdout.write(`PORT=${port}\n`);
});

process.on("SIGTERM", () => {
  void server.close().finally(() => httpServer.close(() => process.exit(0)));
});
setInterval(() => {}, 1000);
