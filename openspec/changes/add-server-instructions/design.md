# Design

## Context

The daemon caches each server's `tools/list` result keyed by server config hash so client startup
does not start upstream servers. The shim answers `initialize` locally without starting the daemon
or any upstream. Model Context Protocol (MCP) upstreams may return `instructions` in the
`initialize` result; OpenCode adds server instructions to the system prompt (OpenCode MCP servers
documentation, "Server instructions", checked 2026-12-22:
<https://opencode.ai/docs/mcp-servers/>).

## Decisions

- Capture `instructions` on the upstream client after `initialize` validates the protocol version,
  accepting only strings with non-whitespace content and at most 32 kibibytes (KiB). Hypertext
  Transfer Protocol (HTTP) reset clears the captured value.
- Persist instructions as an optional `instructions` field on the catalog entry in the same atomic
  write that stores `tools`, reusing the config-hash freshness check. Bump the catalog version to 2
  so version 1 caches without captured instructions are discarded once and repopulated by the next
  cold-cache `tools/list`. Catalog load validates the field and its size cap.
- Have the shim read the canonical config and catalog files directly during `initialize` and return
  instructions only when the server is enabled and the cached hash matches the current config hash.
  This keeps initialization offline and avoids starting the daemon or an upstream.
- Render instructions as a JavaScript Object Notation (JSON) object mapping server name to
  provider text under a fixed preamble
  labeling the text as untrusted provider text. JSON string escaping keeps newlines and embedded
  headings inside their server's value, and the JSON object preserves unambiguous server
  attribution in both scoped (one key) and gateway (enabled matching servers in name order) modes.
  Omit the rendered result when it exceeds 64 KiB.
- Invalidate instructions with the catalog entry on refresh, config hash change, or
  `tools/list_changed` on standard input/output (stdio) transports that deliver the notification.
  Streamable HTTP upstreams
  do not currently process server notifications, so HTTP instructions refresh on config change or
  explicit refresh only.

## Risks / Trade-offs

- A cold cache has no cached instructions for the first session; that session's `initialize` omits
  them, and later sessions receive them after `tools/list` populates the catalog.
- Instructions originate from configured MCP servers and can attempt prompt injection even when
  labeled and JSON-escaped. The operator controls which servers are configured; the label and
  JSON encoding prevent one server from spoofing another server's attribution, not the model
  following text inside its own entry.
