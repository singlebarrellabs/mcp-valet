# Shim protocol and daemon semantics

## Shim protocol

Supported protocol versions are `2025-11-25` and `2025-06-18`. If the client
requests a supported version, `initialize` returns it; otherwise the shim
returns `2025-11-25`. Scoped shims report `serverInfo.name` as
`mcp-valet:<server>`; gateway shims report `mcp-valet`.

- `initialize`: local response with `capabilities:{tools:{listChanged:true}}`,
  plus `instructions` from a fresh cached catalog when the upstream supplied
  them; starts no daemon or upstream. Instructions are labeled as untrusted
  provider text and encoded as a JSON object mapping server name to text
  (scoped shims include only their server; gateway shims include every
  enabled matching server in name order), so server text cannot create
  another server's heading. Oversized instructions (more than 32 kibibytes
  (KiB) per server or 64 KiB total) are omitted.
- `ping`: local empty result `{}`.
- `notifications/*`: accepted and ignored; no response.
- `tools/list`: forwarded to daemon; `{tools}` returned.
- `tools/call`: forwarded to daemon; the result returns with Unicode tag
  characters removed unless `sanitizeResults: false`; `isError: true` passes
  through as a normal result.
- `elicitation/create` requests from stdio and legacy SSE upstreams are relayed
  to the calling client when exactly one call is active for that server and
  that client advertised an `elicitation` capability with `form` support at
  initialize; other server request methods, unsupported modes, concurrent
  active calls, or clients without the capability receive a JSON-RPC `-32601`
  error.
- Other requests: JSON-RPC `-32601` without starting an upstream.
- Malformed JSON: `-32700`.
- Invalid request object: `-32600`.
- `tools/call` without `name`: `-32602`.

Daemon errors map to JSON-RPC error code `-32000`, with the daemon error code
in `error.data.code`. Upstream tool results with `isError: true` are normal
results, not JSON-RPC errors. Each shim keeps one persistent daemon socket and
pending-id map so concurrent requests may interleave; `tools/list_changed`
from an upstream is forwarded to connected gateway shims and matching scoped
shims.

## Lifecycle, cache, and failure semantics

- Shim initialization and cached `tools/list` never start or connect to an
  upstream. Cold-cache `tools/list` starts/connects once and caches the tools
  and upstream `initialize` instructions; later shim initialization reads
  matching cached instructions from disk. A first cold-cache session has no
  instructions until that catalog is populated. Instructions are omitted when
  the config hash changes, after refresh, or after a stdio upstream
  `tools/list_changed` invalidation. Server instructions are untrusted
  provider text: the gateway labels and JSON-escapes them to keep per-server
  attribution, but a configured server can still attempt prompt injection, so
  configure only trusted servers. The first tool call starts an idle server.
- Each runtime entry has a FIFO semaphore (`maxConcurrent` slots, `maxQueued`
  waiters), one shared initialization promise with an `initTimeoutMs`
  watchdog, an idle timer, and a retired flag.
- The execution deadline starts after a slot is acquired and shared
  initialization resolves. Queue and init wait never consume a caller's
  `timeoutMs`.
- On local timeout the daemon terminates the upstream process group, retires
  the entry, and only then releases the slot; queued callers loop to one
  shared replacement entry. Other already-running calls fail `MCP_TRANSPORT`
  with no retry.
- On remote timeout the request is aborted and the error states that the
  remote operation may still be running. Timed-out calls are never retried.
- Init failure/watchdog expiry terminates local entries before releasing slots;
  remote init resets session/initialized state for a fresh attempt. The shared
  attempt increments failure/park state once when any tool call depended on it.
- A server is parked after `parkAfterFailures` consecutive counted failures
  until `parkedRetryMs` elapses. Park state is daemon-level keyed by
  `<server>\0<configHash>`, independent of entry lifetimes. Success clears
  failures, park, and `lastError`; cold-list-only failures, `MCP_BUSY`,
  `MCP_PARKED`, config errors, and disabled/unknown targets do not count.
- Idle timeout stops the entry and preserves failure/park state; idle checks
  defer while operations are in flight. `tools/list_changed` clears that
  server's cache. Explicit `refresh` clears cache; config-hash changes use a
  new key and bypass old cache.
- Gateway assembly sorts servers by name, generates `<server>__<tool>`, omits
  every colliding or invalid generated name, logs each issue, and reports it
  in `status`/`doctor` `gatewayIssues`.

### Error taxonomy

- `MCP_CONFIG`: invalid config, missing env var, bad server name; does not
  count toward park.
- `MCP_BAD_REQUEST`, `MCP_UNKNOWN_SERVER`, `MCP_UNKNOWN_TOOL`, `MCP_DISABLED`:
  invalid operation or unknown/disabled target; do not count toward park.
- `MCP_BUSY`: `maxQueued` full while acquiring a slot; does not count toward
  park.
- `MCP_PARKED`: server parked before deadline; does not count toward park.
- `MCP_TIMEOUT`: running call exceeded `timeoutMs`, or init watchdog expired;
  counts once per init attempt when a call depended on it, and for a running
  call.
- `MCP_TRANSPORT`: spawn/initialize/HTTP/protocol/session error, upstream
  JSON-RPC error, retired other call; counts once per init attempt when a call
  depended on it, counts for a running call, and does not count for cold list.
- `MCP_AUTH_REQUIRED`: OAuth token missing, stale after config change, or
  refresh failed; run the named `mcp-valet auth <server>` command. Does not
  count toward park.
- `MCP_AUTH`: OAuth discovery, registration, callback, or token endpoint error;
  does not contain token values or server-supplied error text; does not count
  toward park.
- `MCP_AUTH_STATE`: stored OAuth state file malformed or not private; does not
  count toward park.
- `MCP_DAEMON_UNAVAILABLE`, `MCP_DAEMON_INCOMPATIBLE`,
  `MCP_DAEMON_UNRESPONSIVE`: daemon launch/version/lock failure; do not count
  toward park.
- `MCP_INTERNAL`: unexpected daemon bug; does not count toward park.

Onboarding errors `MCP_CONFLICT`, `MCP_ONBOARDING_BUSY`, and
`MCP_ONBOARDING_INTERRUPTED` are reported by `adopt` and `sync`; see
[ONBOARDING.md](ONBOARDING.md).

## Daemon control and security

Runtime files under the state directory: `valet-v1.sock`, `daemon.lock`,
`launch.lock`, `onboarding.lock`, `daemon.pid`, `daemon.json`, `runtime.json`,
`write-journal.json`, `catalog.json`, `oauth/`, `daemon.log`, and `backups/`.
Directories are created `0700`; socket, lock, PID, metadata, runtime metadata,
onboarding lock, journal, catalog, OAuth state files, log, canonical config,
and backups are `0600`. The daemon sets `umask(0o077)` before binding, verifies
socket/file modes, and fails closed if private modes cannot be established.

- The first shim acquiring transient `launch.lock` spawns a detached daemon
  (`cwd = stateDir`, inherited environment, `stdio:"ignore"`). The daemon holds
  lifetime `daemon.lock` and records its PID. Losing shims wait for the socket,
  retry launch once if the winner vanishes, and fail `MCP_DAEMON_UNAVAILABLE` on
  bounded timeout. A live lock holder without a socket is reported
  `MCP_DAEMON_UNRESPONSIVE` after 5 seconds.
- `ping` returns `{ok:true, protocol:1, version, pid}`. Clients never send other
  operations to a mismatched protocol.
- Version handoff: `daemon.json` records `{pid, version, protocol, socket,
  startedAt}` (plus process group/command for identity checks). A current client
  verifies PID, command, process group where applicable, and OS start time
  before requesting graceful shutdown or sending SIGTERM to a recorded old
  daemon; it then waits for exit and starts the current daemon. Unverifiable or
  unkillable old daemons return `MCP_DAEMON_INCOMPATIBLE`.
- `runtime.json` tracks spawned upstreams (`{daemonPid, entries:[{server,key,pid,
  pgid,command,startedAt}]}`). Startup after a dead daemon verifies identity
  before SIGTERM/SIGKILL of orphan process groups; unverifiable entries are
  logged and skipped.
- Idle exit (default `300000` ms; `MCP_VALET_DAEMON_IDLE_MS` test override)
  exits only with zero connections and zero runtime entries, removing socket,
  lock, PID, metadata, and runtime metadata. Stale sockets/locks/PID files with
  dead owners are cleaned on the next start.

## Deferred scope

Windows named pipes, Client ID Metadata Documents (CIMD), OAuth token
revocation and step-up re-authorization, resources/prompts, sampling, remote
wake/tunnels, tool-output caching, container sandboxing, and an OpenCode-specific
plugin UI are deferred to later changes.
