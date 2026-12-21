import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  CreateMessageRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const tools = [
  {
    name: "sdk_echo",
    description: "Echo text via SDK server",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      additionalProperties: true,
    },
  },
  {
    name: "sdk_isError",
    description: "Return isError true",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
  {
    name: "sdk_error",
    description: "Throw an SDK handler error",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
  {
    name: "sdk_server_request",
    description: "Send a server-initiated sampling request",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
];

const server = new Server(
  { name: "sdk-stdio", version: "1.0.0" },
  { capabilities: { tools: { listChanged: true } } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const tool = request.params.name;
  const args = request.params.arguments ?? {};
  if (tool === "sdk_echo") {
    return {
      content: [{ type: "text", text: typeof args.text === "string" ? args.text : "" }],
    };
  }
  if (tool === "sdk_isError") {
    return { content: [{ type: "text", text: "sdk tool error result" }], isError: true };
  }
  if (tool === "sdk_error") {
    throw new Error("sdk handler exploded");
  }
  if (tool === "sdk_server_request") {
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
        { timeout: 2000 },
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

const transport = new StdioServerTransport();
await server.connect(transport);
setInterval(() => {}, 1000);
