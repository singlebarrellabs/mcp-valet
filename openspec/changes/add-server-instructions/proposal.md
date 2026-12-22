# Proposal

## Why

Model Context Protocol (MCP) servers may return `instructions` from `initialize`, and OpenCode
adds server instructions to its system prompt (OpenCode MCP servers documentation, "Server
instructions", checked 2026-12-22: <https://opencode.ai/docs/mcp-servers/>). Adopting a client's
MCP server entries behind `mcp-valet` shims drops that text, so shimmed servers lose their usage
and safety guidance.

## What Changes

- Capture the optional `instructions` string from each upstream's `initialize` result in both
  standard input/output (stdio) and Streamable Hypertext Transfer Protocol (HTTP) upstream clients
  when it is non-empty and at most 32 kibibytes (KiB).
- Store captured instructions in the server's catalog entry alongside cached tools, keyed by the
  existing normalized config hash, and bump the catalog version to 2.
- Include cached matching instructions in shim `initialize` results labeled as untrusted
  provider text and encoded as a JavaScript Object Notation (JSON) object mapping server name to
  instructions text. Scoped shims include their server; gateway shims include enabled matching
  servers in name order. Omit results whose rendered text exceeds 64 KiB.
- Read the canonical config and catalog files directly during shim initialization, keeping
  initialization free of daemon and upstream startup.
- Omit instructions when the catalog entry is missing, stale, lacks instructions, exceeds a size
  limit, or is invalidated by refresh, config hash change, or a stdio upstream
  `tools/list_changed` notification.

## Capabilities

### Modified Capabilities

- `transport-proxy`: cached server `initialize` instructions are stored in the catalog and
  returned by labeled shim initialization when the config hash matches.

## Impact

- `mcp-valet` package source, tests, and README.
- Version 2 catalog files load with the optional `instructions` field; version 1 files are
  discarded and repopulated by the next cold-cache `tools/list`.
- A first cold-cache session receives no instructions until a cold-cache `tools/list` populates the
  catalog; later shim initialization receives them.
- Resources, prompts, and elicitation/sampling remain deferred.
