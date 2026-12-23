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
