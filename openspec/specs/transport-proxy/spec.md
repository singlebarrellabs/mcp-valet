# transport-proxy Specification

## Purpose

Expose configured Model Context Protocol (MCP) tools to coding tools through a stdio MCP shim
backed by the valet daemon, using cached catalogs and generic upstream forwarding instead of
vendor-specific server lists.

## Requirements

### Requirement: Gateway mode namespaces configured tools

In gateway mode the shim MUST expose tools from every enabled configured server using the name
`<server>__<tool>`, where server names match `^[A-Za-z0-9][A-Za-z0-9_-]*$` and MUST NOT contain
`__`. If two names collide or a generated name is invalid, the daemon MUST omit every conflicting
tool, log each conflict, and report it in `status` and `doctor`.

#### Scenario: Gateway exposes namespaced tools

- **WHEN** a client lists tools from the gateway shim with servers `alpha` and `beta`
- **THEN** the returned tool names are prefixed with `alpha__` or `beta__` and each schema is
  preserved

#### Scenario: Gateway tool collision omits all colliding tools

- **WHEN** two configured tools map to the same namespaced name or a generated name is invalid
- **THEN** no colliding tool is exposed, the conflict is logged, and `status` reports the affected
  server and tool names

#### Scenario: Invalid server name is rejected

- **WHEN** canonical config defines a server name containing `__`, leading `-` or `_`, or
  characters outside `^[A-Za-z0-9][A-Za-z0-9_-]*$`
- **THEN** config validation fails with a server-name error before any upstream starts

### Requirement: Scoped shim preserves native tool names

A scoped shim started for one server MUST expose that server's tool names unchanged and MUST
namespace no tools.

#### Scenario: Scoped shim lists native names

- **WHEN** a client lists tools from a shim scoped to server `google`
- **THEN** upstream tool names are returned without a `google__` prefix

### Requirement: Cached tool catalog answers startup discovery

The daemon MUST cache each server's tool catalog keyed by a hash of its normalized config and MUST
answer `tools/list` from a matching cache without starting or connecting to the upstream server.

#### Scenario: Cached tool list starts no upstream

- **WHEN** a matching catalog cache exists and a client calls `tools/list`
- **THEN** the tools are returned and the upstream server is not spawned or contacted

#### Scenario: Cache miss populates the catalog

- **WHEN** no matching catalog cache exists and a client calls `tools/list`
- **THEN** the daemon starts or connects to the upstream once, fetches `tools/list`, caches the
  result, and returns the tools

### Requirement: Cache invalidates on config, refresh, or tool changes

The daemon MUST treat a changed server config hash or explicit refresh as cache invalidation and
MUST invalidate the affected server catalog when the upstream announces
`notifications/tools/list_changed`. Connected shims MUST forward
`notifications/tools/list_changed` to their MCP client.

#### Scenario: Config change invalidates cache

- **WHEN** a server's command, URL, headers, or environment config changes
- **THEN** a subsequent `tools/list` does not reuse the old catalog and refreshes from the upstream

#### Scenario: Upstream tool change broadcasts and invalidates

- **WHEN** a connected upstream sends `notifications/tools/list_changed`
- **THEN** the daemon invalidates that server's cached catalog and every connected gateway or
  matching scoped shim forwards the notification to its client

### Requirement: Generic upstream tool forwarding

The daemon MUST forward `tools/list` and `tools/call` to configured stdio and Streamable HTTP
upstreams using standard MCP JSON-RPC without requiring a per-server adapter, and MUST return
upstream tool results unchanged, including results with `isError: true`.

#### Scenario: Stdio upstream call succeeds

- **WHEN** a client calls a tool routed to a configured stdio server
- **THEN** the daemon calls the upstream tool with the provided arguments and returns the upstream
  result content unchanged

#### Scenario: HTTP upstream call succeeds

- **WHEN** a client calls a tool routed to a configured Streamable HTTP server
- **THEN** the daemon sends the MCP JSON-RPC request with configured headers and returns the
  upstream result

### Requirement: Shim implements the supported MCP tools subset

The shim MUST negotiate MCP protocol versions `2025-11-25` and `2025-06-18`, advertise only the
`tools` capability with `listChanged: true`, answer `ping` with an empty result, route `tools/list`
and `tools/call`, ignore client notifications, and return standard JSON-RPC errors for unsupported
methods, malformed requests, and invalid JSON.

#### Scenario: Unknown method returns method-not-found

- **WHEN** a client sends a request for `resources/list` or another unsupported method
- **THEN** the shim returns a JSON-RPC `-32601` error and does not start an upstream

#### Scenario: Initialize advertises tools only

- **WHEN** a client sends `initialize` with a supported protocol version
- **THEN** the shim responds with that version, `capabilities: {tools: {listChanged: true}}`, and
  `serverInfo` for `mcp-valet`

### Requirement: Upstreams negotiate supported protocol versions

Upstream `initialize` MUST accept protocol responses `2025-11-25` and `2025-06-18`, store the
negotiated version per runtime entry, use it on subsequent Streamable HTTP `MCP-Protocol-Version`
headers, and fail `MCP_TRANSPORT` on an unsupported or missing version.

#### Scenario: HTTP upstream selects older supported version

- **WHEN** an HTTP upstream responds to `initialize` with protocol version `2025-06-18`
- **THEN** subsequent requests from that entry send `MCP-Protocol-Version: 2025-06-18`

### Requirement: Tool routing errors are explicit

Unknown gateway tools, disabled servers, and unavailable upstreams MUST return an MCP error that
identifies the failing server or tool instead of an empty success.

#### Scenario: Unknown tool name

- **WHEN** a client calls a gateway tool name that matches no configured server prefix
- **THEN** the shim returns an MCP error naming the unknown tool
