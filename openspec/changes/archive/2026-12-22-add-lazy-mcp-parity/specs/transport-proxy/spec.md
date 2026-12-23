# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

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
