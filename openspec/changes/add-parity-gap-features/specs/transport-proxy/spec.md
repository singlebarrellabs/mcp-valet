# Spec Delta

## ADDED Requirements

### Requirement: Legacy SSE upstream transport

A remote server MAY set `transport: "sse"` to use the legacy HTTP event-stream transport. The
client MUST open a GET `text/event-stream` request, accept an `endpoint` event whose URL shares
the configured origin and has no credentials, POST JSON-RPC messages to that endpoint, and read
responses from `message` events. Responses are bounded to 16 MiB and redirects are rejected.

#### Scenario: Legacy SSE upstream connects and calls tools

- **WHEN** a configured `transport: "sse"` server emits an `endpoint` event on the configured
  origin and responds to POSTed JSON-RPC requests on the stream
- **THEN** the daemon lists and calls that server's tools

#### Scenario: Cross-origin SSE endpoint is rejected

- **WHEN** the server's `endpoint` event names a URL with a different origin
- **THEN** the connection fails with `MCP_TRANSPORT` and no request is sent to that endpoint

### Requirement: Server elicitation requests relay to the calling client

Stdio and legacy SSE upstreams SHALL advertise form elicitation at initialize. The daemon MUST
relay `elicitation/create` only when exactly one call is active for that server and its client
advertised `elicitation.form`, returning the response to the upstream with a 300 second timeout.
Other methods, unsupported modes, concurrent calls, and unsupported clients MUST receive
`-32601`.

#### Scenario: Elicitation relays to a supporting client

- **WHEN** a client initializes with an `elicitation` capability and calls a tool whose upstream
  sends `elicitation/create`
- **THEN** the client receives the request, its response returns to the upstream, and the tool
  call completes with that response

#### Scenario: Client without elicitation capability receives an error

- **WHEN** a client initialized without an `elicitation` capability calls a tool whose upstream
  sends `elicitation/create`
- **THEN** the upstream receives a JSON-RPC `-32601` error and no request reaches the client
