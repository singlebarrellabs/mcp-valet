# Proposal

## Why

In the first-wave clients targeted here (OpenCode, Claude Code, Cursor, and VS Code/GitHub
Copilot), configured Model Context Protocol (MCP) server entries are assumed to start for the
client session rather than only on demand. OpenCode's startup behavior is planned to be verified
by a real-client smoke test; for the other first-wave clients, config-load and fixture tests will
check adapter paths and config keys only, so their session-startup behavior remains an explicit
assumption until smoke-tested. With many servers configured, idle servers stay resident and slow
startup or exhaust memory. The prior OpenCode-only plugin
[`opencode-lazy-mcp`](https://github.com/pablobp10/opencode-lazy-mcp) solved part of this, and its
plugin-hook approach hides managed servers as disabled in the client. We want one standalone MCP
lifecycle gateway that works across coding tools, keeps configured tools discoverable from cache,
starts real servers only when a tool call or cold-cache discovery needs them, and lets each client
adopt any existing MCP server generically by protocol rather than by a maintained vendor list.

## What Changes

- Add the standalone `mcp-valet` package and `mcp-valet` command-line interface (CLI) with a
  per-user background daemon and a stdio MCP shim.
- Support gateway mode (one shim exposing all configured servers with namespaced tool names) and
  scoped shim mode (one shim exposing one server's tools without renaming).
- Load server definitions generically from a canonical JSON with comments (JSONC) config: local
  stdio `command` entries and remote HTTP `url` entries. No built-in server-name list or
  per-vendor adapter.
- Cache each server's `tools/list` result keyed by config hash so client startup answers from
  cache without starting upstream processes; refresh on cache miss, explicit refresh, or upstream
  `tools/list_changed`.
- Start upstream servers lazily for tool calls or a cold-cache catalog fetch, stop them after idle
  timeout, share one daemon across clients, and enforce per-server concurrency queues and operation
  timeouts.
- Preserve safe timeout behavior: timeout starts after queue wait; local stdio timeout terminates
  and replaces the process; remote timeout reports unknown outcome; timed-out calls are not
  retried; queued calls do not count toward parking.
- Auto-start the daemon from the first shim, keep one daemon per user with private runtime files,
  replace incompatible old daemons safely, and add `status`, `doctor`, `refresh`, `stop`, and
  `shutdown` commands.
- Add client onboarding commands that discover existing MCP entries from first-wave client configs
  (OpenCode, Claude Code, Cursor, VS Code/GitHub Copilot), show a dry-run rewrite to scoped
  `mcp-valet shim <server>` entries, back up config files before writing, and sync new servers
  without requiring a manual server list.

## Capabilities

### New Capabilities

- `transport-proxy`: stdio client shim, daemon inter-process communication (IPC), gateway/scoped
  tool mapping, cached catalog behavior, and upstream stdio/HTTP forwarding for MCP tools.
- `server-lifecycle`: lazy start, shared daemon, idle shutdown, concurrency queues,
  timeout/cancellation semantics, process replacement, and park/failure handling.
- `client-onboarding`: dynamic discovery/import/adoption of MCP server definitions from client
  configs, shim rewrites, dry-run, backups, and sync.
- `daemon-control`: daemon auto-start, singleton lock, private file/socket permissions, version
  handoff, status/doctor/refresh/stop/shutdown operations, and crash cleanup.

### Modified Capabilities

None; this is a new standalone project.

## Impact

- New repository `singlebarrellabs/mcp-valet`, npm package `mcp-valet`, Node 22 TypeScript
  codebase with no runtime dependencies beyond Node.
- New config file `~/.config/mcp-valet/config.jsonc`, private runtime state under
  `~/.local/state/mcp-valet/`, and client config rewrites for adopt/sync.
- Initial scope covers MCP tools and `tools/list` caching for stdio and Streamable HTTP upstreams.
  OAuth flows, legacy Server-Sent Events (SSE), resources/prompts, elicitation, sampling, remote
  wake/tunnels, and OpenCode-specific UI plugins are deferred to later changes.
