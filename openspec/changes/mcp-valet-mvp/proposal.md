# Proposal

## Why

Coding tools spawn every configured MCP server at startup, so many servers stay resident while idle and slow startup or exhaust memory. `opencode-lazy-mcp` solved part of this for OpenCode only, and its plugin hook approach hides managed servers as disabled in the client. We want one standalone MCP lifecycle gateway that works across coding tools, keeps configured tools discoverable from cache, starts real servers only when called, and lets each client adopt any existing MCP server generically by protocol rather than by a maintained vendor list.

## What Changes

- Add the standalone `mcp-valet` package and `mcp-valet` CLI with a per-user background daemon and a stdio MCP shim.
- Support both gateway mode (one shim exposing all configured servers with namespaced tool names) and scoped shim mode (one shim exposing one server's tools without renaming).
- Load server definitions generically from a canonical JSONC config: local stdio `command` entries and remote HTTP `url` entries. No built-in server-name list or per-vendor adapter.
- Cache each server's `tools/list` result keyed by config hash so client startup answers from cache without starting upstream processes; refresh on cache miss, explicit refresh, or upstream `tools/list_changed`.
- Start upstream servers lazily on first tool call, stop them after idle timeout, share one daemon across clients, and enforce per-server concurrency queues and operation timeouts.
- Preserve safe timeout behavior: timeout starts after queue/lock wait; local stdio timeout terminates and replaces the process; remote timeout reports unknown outcome; timed-out calls are not retried; queued calls do not count toward parking.
- Auto-start the daemon from the first shim, keep it singleton with socket permissions `0600`, short-circuit incompatible daemon versions by socket version, and add `status`, `doctor`, `refresh`, `stop`, and `shutdown` commands.
- Add client onboarding commands that discover existing MCP entries from supported client configs, show a dry-run rewrite to `mcp-valet shim`, back up config files before writing, and sync new servers without requiring a manual server list.

## Capabilities

### New Capabilities

- `transport-proxy`: stdio client shim, daemon IPC, gateway/scoped tool mapping, cached catalog behavior, and upstream stdio/HTTP forwarding for MCP tools.
- `server-lifecycle`: lazy start, shared daemon, idle shutdown, concurrency queues, timeout/cancellation semantics, process replacement, and park/failure handling.
- `client-onboarding`: dynamic discovery/import/adoption of MCP server definitions from client configs, shim rewrites, dry-run, backups, and sync.
- `daemon-control`: daemon auto-start, singleton lock, socket permission/versioning, status/doctor/logs/refresh/stop/shutdown operations.

### Modified Capabilities

None; this is a new standalone project.

## Impact

- New repository `singlebarrellabs/mcp-valet`, npm package `mcp-valet`, Node 22 TypeScript codebase with no runtime dependencies beyond Node.
- New config file `~/.config/mcp-valet/config.jsonc`, runtime state under `~/.local/state/mcp-valet/`, and client config rewrites for adopt/sync.
- Initial scope covers MCP tools and `tools/list` caching for stdio and Streamable HTTP upstreams. OAuth flows, legacy SSE, resources/prompts, elicitation, sampling, remote wake/tunnels, and OpenCode-specific UI plugins are deferred to later changes.
