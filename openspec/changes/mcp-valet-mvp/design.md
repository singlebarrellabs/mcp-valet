# Design

## Context

This is a new standalone package under `singlebarrellabs/mcp-valet`; there is no production code or migration state. See `proposal.md` for motivation and the four capability specs for required behavior. The initial implementation targets macOS and Linux with Node 22 and Unix-domain sockets.

## Goals / Non-Goals

**Goals:**

- One daemon, multiple clients, one generic stdio shim implementation usable by any client that supports local stdio MCP servers.
- Generic protocol-only upstream support with no vendor allowlist.
- Safe lifecycle and timeout semantics proven with real child-process and HTTP integration tests.
- Onboarding that can adopt existing JSON/JSONC client MCP entries without hand-maintaining a server list.

**Non-Goals:**

- Windows named pipes, OAuth authorization/refresh, legacy SSE transport, resources/prompts, elicitation/sampling, remote wake hooks, and a native OpenCode plugin UI in this change.
- Tool-output caching, container sandboxing, or a network-exposed daemon listener.
- Automatic destructive edits to client configs without dry-run and backup support.

## Decisions

### Runtime and packaging

Use TypeScript on Node 22, ESM, built with `tsc`, package name `mcp-valet`, binary `mcp-valet` pointing at `dist/cli.js`. No runtime dependencies are needed for MCP JSON-RPC, stdio spawning, HTTP fetch, or Unix sockets; Node 22 provides `fetch`, `AbortController`, and `node:test`. Rationale: matches the MCP/OpenCode ecosystem and lets tests run on CI with `npm ci`, `npm run build`, `npm test`.

### Process topology

```text
client ──stdio MCP──► mcp-valet shim ──Unix socket JSON lines──► mcp-valet daemon
                                                                 ├─ stdio upstream child
                                                                 └─ Streamable HTTP fetch
```

The shim is spawned by the coding tool from its MCP config. It answers MCP `initialize` locally, forwards `tools/list` and `tools/call` to the daemon, and auto-starts the daemon if absent. The daemon owns every upstream process/connection and runtime state.

Two shim modes share one code path:

- `mcp-valet shim` — gateway mode; daemon returns every enabled server's tools renamed `<server>__<tool>`.
- `mcp-valet shim <server>` — scoped mode; tool names stay unchanged and the shim only sees that server.

Gateway mode avoids one Node process per configured server. Scoped mode exists for clients that need original server namespaces, with the explicit memory trade-off of one shim process per entry.

Alternative considered: an OpenCode plugin-only design. Rejected because it depends on host hooks and hides managed servers as disabled. The optional OpenCode adapter is deferred; the stdio shim works with OpenCode and other MCP clients.

### Daemon IPC and lifecycle

Use newline-delimited JSON request/response messages over a Unix socket. Request operations: `ping`, `status`, `listTools`, `callTool`, `refresh`, `stop`, `shutdown`. Each message has a numeric request id; responses carry `{result}` or `{error:{message,code}}`.

- Socket path: `<stateDir>/valet-v1.sock` with `stateDir` defaulting to `~/.local/state/mcp-valet`; environment overrides `MCP_VALET_CONFIG`, `MCP_VALET_STATE_DIR`, and `MCP_VALET_SOCKET` make tests isolated.
- Socket mode `0600` immediately after listen, no network listener.
- `ping` returns daemon version/protocol version so clients detect incompatible daemons; the versioned socket path prevents reusing an old daemon.
- Auto-start uses a `.lock` file with PID stale detection; concurrent shims spawn daemon candidates and only the lock winner listens, others connect to the winner or exit.
- Daemon idle exit timer defaults to 5 minutes; exits only when no sockets and no runtime entries remain.

### Stream and state handling

The shim parses MCP JSON-RPC over stdin; the daemon parses IPC JSON lines. Each shim keeps a persistent daemon socket and a pending-id map so concurrent requests are allowed and responses can arrive out of order. Stderr is reserved for diagnostics; stdout carries only MCP JSON-RPC.

Daemon runtime state is in-memory keyed by `<server>\0<configHash>`. Persistent state is JSON under `stateDir`:

- `catalog.json`: `{version:1, servers:{name:{hash, tools, updatedAt}}}` written atomically via temp file + rename.
- `daemon.log`: append-only operational log with no secrets or tool arguments.

Config is read from `~/.config/mcp-valet/config.jsonc` on daemon operations. A small string-aware JSONC stripper handles comments and trailing commas without altering URLs or strings. Missing config is an empty server map; invalid config returns `MCP_CONFIG`.

### Generic server definitions

Normalized config accepts local `{command:string[], env?, cwd?}` and remote `{url, headers?}` entries plus common options: `enabled`, `idleTimeoutMs`, `timeoutMs`, `maxConcurrent`, `maxQueued`, `parkAfterFailures`, `parkedRetryMs`. `environment` is accepted as an alias for `env`. Values support `{env:NAME}` expansion at connection time. No server names or tool names are hardcoded.

The server config hash is SHA-256 of JSON.stringify(normalized config). Cache hits require exact hash match; config changes naturally miss the cache and old runtime entries expire on idle.

Upstream transports in this change:

- **stdio**: spawn with `detached:true`, newline-delimited JSON-RPC, process-group SIGTERM then SIGKILL after bounded waits, injectable internal timeout that is disabled when the daemon supplies an `AbortSignal`. Server-initiated requests other than notifications receive `-32601` in this change.
- **Streamable HTTP**: POST JSON-RPC with `mcp-session-id` persistence, accept `application/json` or SSE `data:` responses, use the operation's `AbortSignal` on `fetch`, do not poison the client on timeout abort. Legacy SSE (`transport:"sse"`) is rejected with `MCP_TRANSPORT` until a later change.

Tool catalogs are fetched per server and cached; gateway assembly skips duplicate namespaced names and logs collisions. `notifications/tools/list_changed` from a connected upstream clears that server's cache entry.

### Lifecycle, timeouts, and failures

Each runtime entry has a FIFO semaphore, one promise-chain lock, an idle timer, and an initialization flag.

1. `tools/list` uses matching catalog cache without creating an entry. On miss, it runs through the same entry lifecycle and caches the result.
2. `tools/call` resolves the server/tool through configured names, checks parked state, acquires semaphore, then acquires the per-server lock.
3. The operation deadline timer starts **inside** the lock callback, after queue wait. `runOp` returns when the actual MCP call resolves; any 50 ms/100 ms notification-settling delay is outside the deadline.
4. On timeout, the daemon aborts the operation signal. Local stdio entries await process-group termination and retirement before releasing the lock; queued requests holding a retired entry release their semaphore and retry against a fresh entry. Remote entries return `MCP_TIMEOUT` with `; remote operation may still be running`.
5. Timed-out calls are never retried automatically. Only call execution failures increment the consecutive failure count (not `MCP busy`, parked, or config errors); reaching `parkAfterFailures` sets `parkedUntil`; any successful call clears both failure count and parked state.
6. Success resets the idle timer; idle callback reschedules if in-flight work exists.

Alternative considered: timer around the client IPC request from send time. Rejected because queued calls inherit another call's clock, causing the original head-of-line cascade.

### Client onboarding

Define a client adapter registry with `detect()`, `read()`, `planRewrite()`, and `write()` per client. First-wave adapters cover JSON/JSONC formats:

- OpenCode: project/global `opencode.json` / `opencode.jsonc` `mcp` map.
- Claude Code: `.mcp.json` and `~/.claude.json` `mcpServers`.
- Cursor: `.cursor/mcp.json` and home Cursor `mcp.json`.
- VS Code / GitHub Copilot: `.vscode/mcp.json` (`servers` map).

The adapter interface is the extension point for later Codex TOML, Gemini CLI, Windsurf, Cline, Roo, and Zed adapters. `adopt` reads existing entries, stores normalized definitions in the canonical valet config (backup + atomic write), and rewrites adopted client entries to a valet shim command or removes duplicated entries as the dry-run plan says. `sync` re-scans configured sources and adds new definitions only. Dry-run output is textual by default and JSON with `--json`.

Alternative considered: stored per-server wrapper definitions by editing each client command with the original command inline. Rejected because remote URL entries cannot carry a command and canonical config must remain inspectable even if client config is unavailable.

### CLI and observability

Commands: `daemon`, `shim [server]`, `status [--json]`, `doctor [--json]`, `refresh [server]`, `stop [server]`, `shutdown`, `adopt --client <name> [--dry-run] [--json]`, `sync [--json]`. CLI output is human-readable unless `--json` is passed. `status` reports daemon metadata and each server's enabled/type/cache count/catalog freshness/loaded/initialized/inFlight/lastError/failures/parkedUntil. `doctor` additionally validates config parsing, socket reachability, and cache/config hash mismatches.

## Risks / Trade-offs

- **Client startup calls `tools/list` before any call** → cache-first catalogs avoid starting upstreams; a cold cache necessarily starts servers once to discover schemas, then caches them.
- **Clients may ignore `tools/list_changed`** → shims answer from cache and explicit `mcp-valet refresh` is available; tool calls always use current upstream and errors are explicit.
- **One gateway server changes client tool namespace** → scoped shim mode preserves native names when needed; choice is documented per client.
- **Remote timeout cannot prove server stopped** → error text and docs state unknown outcome; remote calls are not retried and queued calls proceed after abort.
- **Stale/incorrect client config rewrite** → dry-run, timestamped backup, atomic write, and preservation of unrelated fields; adoption never runs automatically.
- **Daemon crash leaves socket/pid/lock files** → startup validates PID liveness and socket connectability, removes stale files, and clients auto-start a fresh daemon.
- **Shim memory grows with per-server entries** → gateway mode is default; scoped mode documented as explicit trade-off.

## Migration Plan

- Greenfield release `0.1.0`: no existing runtime data to migrate.
- Rollout: run `mcp-valet adopt --client <name> --dry-run`, inspect output, apply adoption to create backups and shim entries, then verify with `mcp-valet doctor` and `status`.
- Rollback: restore the timestamped client config backups; the canonical valet config and state directory can remain for a later retry.
- No production data migrations or schema changes outside new config/cache files.

## Open Questions

- Later changes will decide Windows named-pipe support, OAuth ownership, and which non-JSON client adapters follow the first wave; none block this MVP.
