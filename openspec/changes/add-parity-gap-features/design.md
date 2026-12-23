# Design

- **Legacy SSE**: `SseUpstream` opens a GET `text/event-stream` request, reads the `endpoint`
  event, requires the endpoint to share the configured origin, and POSTs JSON-RPC messages to it;
  responses arrive as `message` events. OAuth bearer tokens are sent on both requests with one
  401 refresh retry on POST. Buffer size is capped at 16 MiB.
- **Non-loopback redirect**: config allows an `https://` redirect URI only with `client_id`.
  Login skips the loopback listener and `callback_port` port match, prompts on stdin, and
  accepts a pasted redirect URL (whose origin and path must match the configured redirect URI)
  or a pasted query string carrying `code` or `error`; both require the matching `state`. Raw
  codes are rejected, and PKCE and `iss` validation are unchanged. The token request uses the
  configured redirect URI.
- **Elicitation relay**: shim, daemon, and upstream carry a bidirectional request path. The shim
  forwards the client's initialize capabilities on `callTool`; the daemon tracks active calls by
  server, socket, and elicitation support. Stdio and SSE upstreams advertise form elicitation at
  initialize, and the daemon forwards `elicitation/create` only when exactly one call is active
  for that server and that call's client advertised the capability with `form` support, with a
  300 second timeout. The shim emits a JSON-RPC request to its MCP client and returns the client
  response. Unsupported methods, modes, clients without the capability, or concurrent active
  calls answer JSON-RPC `-32601`; Streamable HTTP upstreams stay at empty client capabilities.
