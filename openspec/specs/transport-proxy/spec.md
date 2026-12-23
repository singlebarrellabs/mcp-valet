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
upstream tool results with Unicode tag characters removed under the server-lifecycle
sanitization requirement when `sanitizeResults` is enabled, including results with
`isError: true`. With `sanitizeResults: false`, results are returned unchanged.

#### Scenario: Stdio upstream call succeeds

- **WHEN** a client calls a tool routed to a configured stdio server
- **THEN** the daemon calls the upstream tool with the provided arguments and returns the
  upstream result content with sanitization applied per `sanitizeResults`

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

### Requirement: Daemon caches bounded upstream server instructions

The daemon MUST store a non-empty upstream `initialize` `instructions` string of at most 32
kibibytes (KiB) in
the server's catalog entry alongside cached tools, keyed by the normalized config hash. Oversized
or whitespace-only instructions MUST NOT be stored.

#### Scenario: Cold-cache list captures instructions

- **WHEN** a cold-cache `tools/list` starts an upstream whose `initialize` result contains
  non-empty `instructions` of at most 32 KiB
- **THEN** the daemon stores that string in the server's catalog entry with the cached tools

#### Scenario: Missing, whitespace-only, or oversized instructions are not stored

- **WHEN** an upstream `initialize` result omits `instructions`, provides whitespace only, or
  exceeds 32 KiB
- **THEN** the catalog entry carries no `instructions` field

### Requirement: Shim initialization answers labeled cached instructions

Shim initialization MUST include cached `instructions` for enabled servers whose cached config hash
matches, without starting the daemon or an upstream. The result MUST label the payload as untrusted
provider text and encode it as a JavaScript Object Notation (JSON) object mapping server name to
instructions text.

#### Scenario: Cached instructions answer later initialization

- **WHEN** a scoped shim initializes with an enabled server and a matching catalog entry carrying
  instructions
- **THEN** the shim `initialize` result includes `instructions` with a provider-text label and a
  JSON object whose key is the server name and value equals the cached string, without starting the
  daemon or upstream

#### Scenario: Gateway joins enabled servers in name order

- **WHEN** a gateway shim initializes with multiple enabled matching servers carrying cached
  instructions
- **THEN** scoped mode returns its server only and gateway mode returns a JSON object whose keys
  are the enabled server names in sorted order with values equal to each cached string

#### Scenario: Gateway preserves attribution

- **WHEN** one server's instructions contain text resembling another server's heading or name
- **THEN** the JSON string escaping keeps the text inside that server's value and the JSON object
  carries only actual configured server names

### Requirement: Shim instructions honor size and lifecycle gates

Rendered instructions exceeding 64 KiB MUST be omitted. Instructions MUST also be omitted when the
catalog entry is missing, stale, disabled, lacks instructions, exceeds the 32 KiB per-server cap,
or is invalidated by refresh, config hash change, or a stdio upstream `tools/list_changed`
notification.

#### Scenario: Stale, refreshed, or disabled instructions are omitted

- **WHEN** the server config hash changes, the catalog entry is refreshed or disabled, or a stdio
  upstream `tools/list_changed` notification invalidates the entry
- **THEN** shim initialization omits `instructions` until a cold-cache `tools/list` repopulates the
  catalog

#### Scenario: Gateway omits instructions above the total limit

- **WHEN** the rendered gateway instructions payload exceeds 64 KiB
- **THEN** `instructions` is omitted

### Requirement: Tool filters restrict listed and callable tools

A server config MAY set `toolInclude` and `toolExclude` as non-empty arrays of glob patterns
(`*` matches any run of characters, `?` matches one character). Matching is anchored to the
full tool name. A tool matching `toolInclude` stays exposed even when it also matches
`toolExclude`. Filtered tools SHALL be omitted from listings and rejected on call with
`MCP_UNKNOWN_TOOL`.

#### Scenario: Include filter limits the catalog

- **WHEN** a server sets `toolInclude` to `["echo", "eco?"]` and the upstream exposes `echo`
  and `isError`
- **THEN** listings return only `echo` and calling `isError` fails with `MCP_UNKNOWN_TOOL`

#### Scenario: Exclude filter hides matching tools

- **WHEN** a server sets `toolExclude` to `["bad*"]` and the upstream exposes `good` and
  `bad-tool`
- **THEN** listings return `good` only and calling `bad-tool` fails with `MCP_UNKNOWN_TOOL`

#### Scenario: Invalid filter values are rejected

- **WHEN** a server config sets `toolInclude` to an empty array
- **THEN** config parsing fails with `MCP_CONFIG` naming the server and field
