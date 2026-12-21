# Spec Delta

## Purpose

Expose configured MCP tools to coding tools through a stdio MCP shim backed by the valet daemon, using cached catalogs and generic upstream forwarding instead of vendor-specific server lists.

## ADDED Requirements

### Requirement: Gateway mode namespaces configured tools
In gateway mode the shim MUST expose tools from every enabled configured server using the name `<server>__<tool>` and MUST reject collisions without silently replacing a tool.

#### Scenario: Gateway exposes namespaced tools
- **WHEN** a client lists tools from the gateway shim with servers `alpha` and `beta`
- **THEN** the returned tool names are prefixed with `alpha__` or `beta__` and each schema is preserved

#### Scenario: Gateway tool collision is rejected
- **WHEN** two configured tools map to the same namespaced name
- **THEN** only one tool is exposed and the collision is reported in daemon logs and status

### Requirement: Scoped shim preserves native tool names
A scoped shim started for one server MUST expose that server's tool names unchanged and MUST namespace no tools.

#### Scenario: Scoped shim lists native names
- **WHEN** a client lists tools from a shim scoped to server `google`
- **THEN** upstream tool names are returned without a `google__` prefix

### Requirement: Cached tool catalog answers startup discovery
The daemon MUST cache each server's tool catalog keyed by a hash of its normalized config and MUST answer `tools/list` from a matching cache without starting or connecting to the upstream server.

#### Scenario: Cached tool list starts no upstream
- **WHEN** a matching catalog cache exists and a client calls `tools/list`
- **THEN** the tools are returned and the upstream server is not spawned or contacted

#### Scenario: Cache miss populates the catalog
- **WHEN** no matching catalog cache exists and a client calls `tools/list`
- **THEN** the daemon starts or connects to the upstream, fetches `tools/list`, caches the result, and returns the tools

### Requirement: Cache invalidates on config, refresh, or tool changes
The daemon MUST treat a changed server config hash or explicit refresh as cache invalidation and MUST invalidate the affected server catalog when the upstream announces `notifications/tools/list_changed`.

#### Scenario: Config change invalidates cache
- **WHEN** a server's command, URL, headers, or environment config changes
- **THEN** a subsequent `tools/list` does not reuse the old catalog and refreshes from the upstream

#### Scenario: Upstream tool change invalidates cache
- **WHEN** a connected upstream sends `notifications/tools/list_changed`
- **THEN** the daemon invalidates that server's cached catalog so the next `tools/list` refreshes it

### Requirement: Generic upstream tool forwarding
The daemon MUST forward `tools/list` and `tools/call` to configured stdio and Streamable HTTP upstreams using standard MCP JSON-RPC without requiring a per-server adapter, and MUST return upstream tool results unchanged.

#### Scenario: Stdio upstream call succeeds
- **WHEN** a client calls a tool routed to a configured stdio server
- **THEN** the daemon calls the upstream tool with the provided arguments and returns the upstream result content unchanged

#### Scenario: HTTP upstream call succeeds
- **WHEN** a client calls a tool routed to a configured Streamable HTTP server
- **THEN** the daemon sends the MCP JSON-RPC request with configured headers and returns the upstream result

### Requirement: Tool routing errors are explicit
Unknown gateway tools, disabled servers, and unavailable upstreams MUST return an MCP error that identifies the failing server or tool instead of an empty success.

#### Scenario: Unknown tool name
- **WHEN** a client calls a gateway tool name that matches no configured server prefix
- **THEN** the shim returns an MCP error naming the unknown tool
