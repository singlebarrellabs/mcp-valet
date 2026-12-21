# Design

## Context

This is a new standalone package under `singlebarrellabs/mcp-valet` with no production code or
migration state. See `proposal.md` for motivation and the four capability specs for required
behavior. The implementation targets macOS and Linux with Node 22, ECMAScript modules (ESM), and
Unix-domain sockets. The wire target is the Model Context Protocol (MCP) specification revision
`2025-11-25` with negotiation support for `2025-06-18`; client adapter paths and config keys are
acceptance assumptions to be locked by fixture/config-load tests, OpenCode startup behavior is
planned to be verified by a real-client smoke test, and the startup behavior of the other
first-wave clients remains an explicit assumption until smoke-tested, with unavailable smoke
recorded as a limitation (see
[MCP specification](https://modelcontextprotocol.io/specification/2025-11-25)).

## Goals / Non-Goals

**Goals:**

- One daemon, multiple clients, one generic stdio shim usable by any client that supports local
  stdio MCP servers.
- Generic protocol-only upstream support with no vendor allowlist.
- Safe lifecycle, timeout, permission, and adoption semantics with testable acceptance criteria.
- Onboarding that discovers existing JSON with comments (JSONC) MCP entries and rewrites them to
  scoped shims without a hand-maintained server list.

**Non-Goals:**

- Windows named pipes, OAuth authorization/refresh, legacy Server-Sent Events (SSE) transport,
  resources/prompts, elicitation/sampling, remote wake hooks, and a native OpenCode plugin UI in
  this change.
- Tool-output caching, container sandboxing, or a network-exposed daemon listener.
- Automatic destructive edits to client configs without dry-run and backup support.

## Decisions

### Runtime and packaging

Use TypeScript on Node 22, ESM, built with `tsc`, package name `mcp-valet`, binary `mcp-valet`
pointing at `dist/cli.js`, MIT license, committed `package-lock.json`, and `.gitignore` for
`node_modules/`, `dist/`, and scratch files. No runtime dependencies are needed for MCP JSON-RPC
(JavaScript Object Notation Remote Procedure Call), stdio spawning, `fetch`, or Unix sockets. Dev
dependencies: `typescript`, `@types/node`, the official MCP TypeScript SDK for
independent-client/server interoperability fixtures, and Biome and markdownlint-cli2 for lint and
format checks. Continuous integration (CI) runs Node 24 with repository contents permission
read-only, no publish secrets, `npm ci`, `npm run typecheck`, `npm run lint`, `npm test`,
`npm run build`, and `node dist/cli.js --version`.

### Process topology

```text
client ──stdio MCP──► mcp-valet shim ──Unix socket JSON lines──► mcp-valet daemon
                                                                 ├─ stdio upstream child
                                                                 └─ Streamable HTTP fetch
```

The coding tool spawns the shim from its MCP config. The shim answers `initialize` locally,
forwards `tools/list` and `tools/call` to the daemon, and auto-starts the daemon if absent. The
daemon owns upstream processes/connections, caches, locks, and operational state.

- `mcp-valet shim` — gateway mode exposing every enabled server's tools renamed `<server>__<tool>`.
- `mcp-valet shim <server>` — scoped mode exposing one server's native tool names.

Gateway mode avoids one Node process per configured server. Scoped mode preserves original client
server names/namespaces and is the rewrite target for onboarding; it costs one shim process per
adopted entry.

Alternative considered: an OpenCode plugin-only design. Rejected because it depends on host hooks
and hides managed servers as disabled. The optional OpenCode adapter is deferred; the stdio shim
works with OpenCode and other MCP clients.

### Shim protocol contract

The shim supports MCP protocol versions `2025-11-25` and `2025-06-18`. If the client requests a
supported version, `initialize` returns that version; otherwise it returns `2025-11-25` and lets
the client decide compatibility. Initialize result:

```json
{
  "protocolVersion": "2025-11-25",
  "capabilities": { "tools": { "listChanged": true } },
  "serverInfo": { "name": "mcp-valet", "version": "0.1.0" }
}
```

Scoped shims use `serverInfo.name` `mcp-valet:<server>`. Shim method matrix:

- `initialize`: Local response above; no daemon or upstream start
- `notifications/initialized`, `notifications/cancelled`, other notifications: Accepted and ignored
  in this change (no response)
- `ping`: Local empty result `{}`
- `tools/list`: Forward to daemon; return `{tools}`
- `tools/call`: Forward to daemon; return upstream result unchanged, including `isError: true`
- `resources/list`, `prompts/list`, other requests: JSON-RPC `-32601` without starting upstream
- Malformed JSON: JSON-RPC `-32700`
- Invalid request object: JSON-RPC `-32600`

Daemon errors map to client JSON-RPC error code `-32000` with `message` and `data.code` carrying
the daemon error code. Upstream tool results with `isError: true` are normal results, not JSON-RPC
errors. `tools/list_changed` from an upstream clears the server cache and is broadcast as MCP
`notifications/tools/list_changed` to connected gateway shims and matching scoped shims. Upstream
`initialize` accepts protocol responses `2025-11-25` or `2025-06-18`; the negotiated version is
stored per runtime entry, used in subsequent HTTP `MCP-Protocol-Version` headers, and an
unsupported or missing version fails `MCP_TRANSPORT`.

### Daemon inter-process communication (IPC) and security

Use line-delimited JavaScript Object Notation (JSON) request/response messages over a Unix-domain
socket. Operations: `ping`, `status`, `listTools`, `callTool`, `refresh`, `stop`, `shutdown`.
Messages use numeric request ids; responses carry `{result}` or `{error:{message,code,data?}}`.

- Default paths: config `~/.config/mcp-valet/config.jsonc`, state
  `~/.local/state/mcp-valet/`, socket `valet-v1.sock`, daemon lock `daemon.lock`, transient launch
  lock `launch.lock`, onboarding transaction lock `onboarding.lock`, PID file `daemon.pid`,
  metadata `daemon.json`, runtime metadata `runtime.json`, write journal `write-journal.json`,
  catalog `catalog.json`, log `daemon.log`, backups `backups/`. Test overrides: `MCP_VALET_CONFIG`,
  `MCP_VALET_STATE_DIR`, `MCP_VALET_SOCKET`.
- **Permissions:** config and state directories are created `0700`; socket, lock, PID, metadata,
  runtime metadata, onboarding lock, journal, catalog, log, canonical config, and backups are
  `0600`. Set `umask(0o077)` before binding the socket and verify resulting modes; fail closed
  before accepting requests if any required private mode cannot be established.
- **Trust boundary:** no network listener. Any process that can connect to the `0600` Unix socket
  is same-user trusted to call every daemon operation, including `callTool`, `stop`, and
  `shutdown`.
- **Protocol handshake:** `ping` returns `{ok:true, protocol:1, version, pid}`. A client that sees
  a missing or mismatched protocol does not send other operations to that daemon.
- **Auto-start:** the first shim acquires the transient `launch.lock` (`open` exclusive create)
  only to serialize spawning, then a candidate daemon acquires the lifetime `daemon.lock` for its
  entire process lifetime and records its own PID in it. The winner spawns a detached
  `mcp-valet daemon` with `cwd` set to `stateDir`, inherited daemon environment, and
  `stdio:"ignore"`. Losers and spawned candidates that do not own `daemon.lock` wait up to 5
  seconds for the socket, retry launch once if the winner vanished, and otherwise fail
  `MCP_DAEMON_UNAVAILABLE`.
- **Version handoff:** `daemon.json` records
  `{pid, pgid, command, version, protocol, socket, startedAt}`. Because `daemon.lock` is
  independent of socket protocol version, a current client that finds an older live daemon reads
  `daemon.json`; it verifies the recorded process by PID, command, process group where applicable,
  and OS start time. When identity matches, it requests graceful shutdown on the recorded socket
  when the legacy protocol supports it, otherwise sends SIGTERM to that recorded same-user PID,
  waits up to 5 seconds for socket exit, then starts the current daemon. If it cannot verify or
  stop the old daemon, it returns `MCP_DAEMON_INCOMPATIBLE`.
- **Stale state:** lock/PID metadata with a dead process or unconnectable socket is removed after
  bounded verification. A live lock holder whose socket does not open within 2 seconds is waited
  on up to 5 seconds and then treated as `MCP_DAEMON_UNRESPONSIVE`.
- **Idle exit:** default daemon idle interval 300000 ms (`MCP_VALET_DAEMON_IDLE_MS` override for
  tests); exits only with zero connections and zero runtime entries, removing socket, lock, PID,
  metadata, and runtime metadata files.
- **Crash cleanup:** on every local spawn/exit, update `runtime.json` with
  `{daemonPid, entries:[{server,key,pid,pgid,command,startedAt}]}`. Startup with a dead recorded
  daemon verifies PID liveness, process-group id, recorded command, and start time via platform
  process inspection before sending SIGTERM/SIGKILL; unverifiable records are logged and skipped.

### Streams, state, and logs

The shim parses MCP JSON-RPC on stdin; stdout carries only MCP JSON-RPC and stderr carries
diagnostics. Each shim keeps a persistent daemon socket and pending-id map so concurrent
requests/responses may interleave. The daemon parses IPC lines and tracks client connections; when
a client disconnects, pending IPC waiters for that socket are abandoned without retrying upstream
calls.

`catalog.json` shape is `{version:1, servers:{name:{hash,tools,updatedAt}}}`, written atomically
via temp file `0600` + rename. `daemon.log` is append-only `0600`; status and CLI/doctor JSON are
generated from in-memory state and config without secrets.

### Config schema, defaults, and hashing

Canonical config is JSONC: comments and trailing commas are stripped by a string-aware scanner.
Missing config means `{servers:{}}`; malformed JSON or schema errors return `MCP_CONFIG`. Unknown
fields in canonical server entries are rejected. Local `command` arrays whose executable basename
is `mcp-valet` and next argument is `shim` are rejected to prevent recursive shims. Top-level
`{ "servers": { "<name>": ... } }`; server names MUST match `^[A-Za-z0-9][A-Za-z0-9_-]*$` and MUST
NOT contain `__`.

- `enabled` (both, default `true`): boolean; `false` skips listing and rejects calls
  `MCP_DISABLED`
- `type` (both, default inferred): `"local"` with `command` or `"remote"` with `url`; mismatch or
  ambiguous config is `MCP_CONFIG`
- `command` (local, required): non-empty string array
- `cwd` (local, default canonical-config directory): string path; relative paths resolve as
  described under Path resolution
- `env` (local, default `{}`): string map; `environment` accepted as alias only when `env` is
  absent; both present is `MCP_CONFIG`; values may contain `{env:NAME}`
- `url` (remote, required): non-empty absolute `http://` or `https://` URL
- `headers` (remote, default `{}`): string map; values may contain `{env:NAME}`
- `transport` (remote, default `"http"`): only `"http"` in this change; `"sse"` returns
  `MCP_TRANSPORT`
- `idleTimeoutMs` (both, default `300000`): integer >= 0; `0` disables idle stop
- `timeoutMs` (both, default `300000`): integer >= 0; `0` disables execution timeout; covers actual
  MCP request only
- `initTimeoutMs` (both, default `60000`): integer >= 1; watchdog bound for one shared upstream
  initialization attempt
- `maxConcurrent` (both, default `1`): integer >= 1
- `maxQueued` (both, default `16`): integer >= 0
- `parkAfterFailures` (both, default `3`): integer >= 0; `0` disables parking
- `parkedRetryMs` (both, default `300000`): integer >= 0

Canonical hash: SHA-256 of JSON.stringify of an object with fixed key order (`type`, `command`,
`cwd`, sorted `env` entries, `url`, sorted `headers` entries, `transport`, then common options
`enabled`, `idleTimeoutMs`, `timeoutMs`, `initTimeoutMs`, `maxConcurrent`, `maxQueued`,
`parkAfterFailures`, and `parkedRetryMs`) with defaults materialized and placeholders unexpanded.
Reordering keys alone does not change the hash.

`{env:NAME}` expansion is allowed only in local `env` values and remote `headers` values (never
command elements, `cwd`, URL, server names, or log messages). Expansion is single-pass,
non-recursive, per field, using the daemon process environment inherited at daemon start; a
missing variable returns `MCP_CONFIG` naming the variable. Changed environment variables require
`mcp-valet shutdown` so the next daemon inherits them. The daemon maintains a redaction list of
configured env/header values and replaces occurrences in logs, status, errors, CLI output, and IPC
errors with `[redacted]`. Adoption stores unexpanded placeholders and never adopts ambient values.

### Path resolution

Auto-started daemon `cwd` is `stateDir`, never the first shim's working directory. In canonical
config:

- Relative `cwd` resolves against the directory containing the canonical config file.
- Absolute `cwd` is used as written; omitted `cwd` is the canonical-config directory.
- If `command[0]` contains a path separator, relative paths resolve against resolved `cwd`; bare
  names resolve through `PATH` from the daemon environment.
- Adoption absolutizes project-local `command` paths and `cwd` relative to the source client
  config directory before writing canonical config.
- Two clients in different directories therefore run a relative adopted fixture against the
  absolute adopted path, not the first shim's directory.

### Upstream transports

**stdio:** spawn with `detached:true`, newline JSON-RPC, `initialize` with protocol version
`2025-11-25`, capabilities `{}`, clientInfo `{name:"mcp-valet",version:"0.1.0"}`, then
`notifications/initialized`. It tracks concurrent request ids, supports `{signal}` cancellation,
disables its own 60-second timer when the daemon supplies a signal, and rejects server-initiated
requests with `-32601` without confusing them with pending responses. Termination sends SIGTERM to
the process group, waits up to 1 second, then SIGKILL and waits up to 1 second.
`notifications/tools/list_changed` from an upstream clears that server's cache and triggers shim
broadcast.

**Streamable HTTP:** POST JSON-RPC with `content-type: application/json`,
`accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2025-11-25` on `initialize`
and the negotiated upstream protocol version on later requests, configured headers, and stored
`mcp-session-id`. `initialize` is sent and must return a supported result (`2025-11-25` or
`2025-06-18`), followed by `notifications/initialized` (202 or empty body accepted); an
unsupported or missing version fails `MCP_TRANSPORT`. Responses may be JSON or SSE `data:` events;
malformed bodies return `MCP_TRANSPORT`. Redirects use `redirect:"error"` so authorization headers
are never forwarded to a redirect target. Response bodies are capped at 16 MiB. On 400/404 with an
existing session id, the client clears session state and resets initialized state plus any failed
shared init promise so the next operation re-runs `initialize` and renegotiates the version; the
failed operation returns `MCP_TRANSPORT` rather than being retried. Timeout abort rejects only that
operation and does not poison the client. Server-initiated requests appearing in HTTP response
streams are detected, logged by method/id without secrets, and ignored because this change has no
Streamable HTTP server-to-client request channel.

Alternative considered: timer around the client IPC request from send time. Rejected because
queued calls inherit another call's clock, causing the original head-of-line cascade.

### Concurrency, lifecycle, timeouts, and failure taxonomy

Each runtime entry has a first-in, first-out (FIFO) semaphore with `maxConcurrent` slots and
`maxQueued` waiters, a shared initialization promise (`initPromise`) with a watchdog (default
`initTimeoutMs` 60000), an idle timer, and a retired flag. There is no whole-operation lock.

1. Config resolution validates the server/tool and performs parked fast-reject before acquiring a
   slot.
2. Acquire a semaphore slot (or fail `MCP_BUSY`). Queue wait is excluded from every caller's
   deadline.
3. If initialization has not completed, attach to the single shared init attempt under a short
   initialization mutex. Its initializer alone runs `initialize` under an `initTimeoutMs` watchdog
   (independent of `timeoutMs`, including `timeoutMs: 0`). Waiters consume no execution deadline
   while initialization is pending. On init failure or watchdog expiry, local stdio
   terminates/retires the entry before freeing slots; remote initialization aborts the HTTP
   request via its AbortSignal, clears any session and initialized state, and settles/rejects the
   shared init promise so the next operation starts a fresh attempt. Every waiter receives the
   same init failure and no operation automatically retries the failed init attempt. The attempt
   increments failure/park state once (not once per caller) when at least one tool call depends on
   it, including the initiating tool call, using `MCP_TIMEOUT` for watchdog expiry or
   `MCP_TRANSPORT` otherwise. A cold-list-only attempt records `lastError` without park increment.
4. After `initPromise` resolves, each caller starts a fresh execution deadline of `timeoutMs`
   covering only the actual upstream `tools/list` or `tools/call` request. The deadline ends when
   that MCP call resolves/rejects, before cache or notification bookkeeping.
5. On execution timeout, abort the operation signal. Local stdio awaits termination, retires the
   entry, and only then releases its slot; queued callers observing a retired entry release that
   slot and loop to the daemon's map for the replacement entry so only one replacement process is
   created. Other already-running calls on the retired entry fail `MCP_TRANSPORT` without
   automatic retry. Remote calls return `MCP_TIMEOUT` with `; remote operation may still be
   running`.
6. Success resets the idle timer and clears failure/park state for `<server>\0<hash>`. Idle
   callback reschedules while in-flight count is non-zero; idle removal does not clear the
   failure/park registry.

Failure/park registry is daemon-level keyed by `<server>\0<configHash>`, independent of entry
lifetime. A success clears the key; a config-hash change uses a new key and old keys for
non-current configs are pruned on status/config reload; daemon restart resets it.

- `MCP_CONFIG`: Condition: invalid config, missing env var, bad server name; Counts toward park:
  no; Client JSON-RPC mapping: `-32000` data.code
- `MCP_BAD_REQUEST` / `MCP_UNKNOWN_SERVER` / `MCP_UNKNOWN_TOOL` / `MCP_DISABLED`: Condition:
  invalid operation or unknown/disabled target; Counts toward park: no; Client JSON-RPC mapping:
  `-32000` data.code
- `MCP_BUSY`: Condition: `maxQueued` full while acquiring slot; Counts toward park: no; Client
  JSON-RPC mapping: `-32000` data.code
- `MCP_PARKED`: Condition: server parked; Counts toward park: no; Client JSON-RPC mapping:
  `-32000` data.code
- `MCP_TIMEOUT`: Condition: running call exceeded `timeoutMs`, or shared init watchdog expired;
  Counts toward park: yes once per init attempt when any tool call (including initiator) depended
  on it; yes for running call; Client JSON-RPC mapping: `-32000` data.code
- `MCP_TRANSPORT`: Condition: spawn/initialize failure, HTTP
  non-2xx/connection/protocol/session expired, upstream JSON-RPC error, local retired-other-call;
  Counts toward park: yes once per init attempt when any tool call (including initiator) depended
  on it; yes for a running call; no for cold list; Client JSON-RPC mapping: `-32000` data.code
- `MCP_DAEMON_*`: Condition: daemon launch/version/socket failure; Counts toward park: no; Client
  JSON-RPC mapping: `-32000` data.code
- `MCP_INTERNAL`: Condition: unexpected daemon bug; Counts toward park: no; Client JSON-RPC
  mapping: `-32000` data.code

Cold-cache `tools/list` runs through the same semaphore/init/execution timeout/termination path
but its failures record `lastError` and do not increment the call failure/park count when no tool
call depended on that init attempt (including the initiator). Gateway list skips failed servers;
scoped list returns the error. Upstream results with `isError: true` are returned unchanged and
count as a successful call, clearing failures.

### Cache and gateway routing

`tools/list` uses a matching catalog cache without creating an entry. A cache miss fetches once
and caches. Gateway assembly sorts configured servers by name, generates `<server>__<tool>`
(validated against `^[A-Za-z0-9][A-Za-z0-9_-]*$`), omits every colliding or invalid generated tool,
logs each issue, and exposes collisions/invalid names through status `gatewayIssues`. Because
server names cannot contain `__`, gateway call routing splits on the first `__` after matching the
exact configured server prefix; scoped shims require no parsing.

### Client onboarding

First-wave adapter registry: `detect()`, `read()`, `plan()`, `write()`. Adapter paths/keys are
acceptance assumptions to be locked by fixture/config-load tests and an OpenCode real-client smoke
test; those planned checks do not verify session-startup behavior for the other first-wave
clients, which remains an explicit assumption until smoke-tested and is recorded as a limitation
when unavailable:

- OpenCode: Files: project `opencode.json`/`opencode.jsonc`;
  `~/.config/opencode/opencode.json`/`.jsonc`; Top-level key: `mcp`; Entry mapping: local
  `command`, `environment`/`env`, `cwd`, `enabled`; remote `url`, `headers`; preserve entry key
  and enabled/disabled state
- Claude Code: Files: project `.mcp.json`; home `~/.claude.json`; Top-level key: `mcpServers`;
  Entry mapping: `command` string + `args` array -> canonical command array; `env`, `cwd`; remote
  `url`, `headers`
- Cursor: Files: project `.cursor/mcp.json`; home `~/.cursor/mcp.json`; Top-level key:
  `mcpServers`; Entry mapping: `command` + `args`; `env`, `cwd`; remote `url`, `headers`
- VS Code / GitHub Copilot: Files: project `.vscode/mcp.json`; Top-level key: `servers`; Entry
  mapping: `type:"stdio"` `command` + `args`, `env`, `cwd`; `type:"http"` `url`, `headers`; `sse`
  reported unsupported and left unchanged

Entry-key validation happens during planning before any writes: client entry keys that fail
canonical server-name validation are reported as unsupported and left unchanged without aborting
valid entries; valid entries in the same file are still adopted (mixed valid/invalid fixture).
Disabled entries are adopted with canonical `enabled: false`, rewritten to scoped shims preserving
their disabled flag, and never started unless enabled later. Enabled mapping preserves each
adapter's explicit disabled/enabled flag; absent flag means enabled. Placeholder translation maps
`{env:NAME}` and `${NAME}` to canonical `{env:NAME}`; other placeholder syntax is reported and left
unexpanded.

All scan/dry-run/planning operations are file-read only and never spawn or connect to upstreams.
Adoption and sync recognize an existing scoped shim entry as a stub only when its command is
exactly `["mcp-valet","shim","<server>"]` and `<server>` equals the entry key; entries whose
command starts with `mcp-valet shim` but whose server differs from the entry key are rejected as
invalid shim references and left unchanged, never imported as ordinary servers. Adoption and sync
recognize existing scoped shim entries as already adopted: rerunning adopt reports them and
performs no writes for stubs, and sync ignores stubs when scanning for new entries. Adoption
rewrites each adopted valid entry in place to a local stdio entry
`command: ["mcp-valet","shim","<server>"]`, preserving entry key and enabled/disabled state;
remote entries become this scoped local shim while canonical config keeps the original
URL/headers. `sync` adopts newly added non-stub valid entries, rewrites those new entries to
scoped shims, and refuses same-name changed definitions as conflicts before any writes. Identical
definitions dedupe.

Write protocol for adopt/sync:

1. Acquire `stateDir/onboarding.lock` (`0600`, exclusive create, owner PID/process-start recorded)
   before reading or planning; hold it through commit or recovery; revalidate inputs under the
   lock. If the lock owner is live, abort before writes with retryable `MCP_ONBOARDING_BUSY`. Only
   when the lock owner is verified dead may the transaction recover a stale journal and proceed.
2. Validate/plan all files, reject invalid entry keys as unsupported/unchanged, and detect
   conflicts before any write.
3. For each modified config path, if the path is a symlink, resolve its real target and write the
   target while preserving the link; reject non-regular targets and regular targets with link
   count greater than 1 (hardlinks) before writes. Record logical and resolved target paths.
4. Create backups under `stateDir/backups/` (`0700` dir, `0600` files,
   `<basename>.<target-hash8>.<UTC timestamp>.<counter>.bak`, exclusive create) for existing
   canonical and client files; abort before writes if any backup fails. Keep the latest 10 backup
   sets per resolved target; prune older backups only after a successful transaction, never
   pruning any backup referenced by an active journal.
5. Write `stateDir/write-journal.json` (`0600`) atomically with transaction id, owner
   PID/process-start/command, resolved targets, backups, prior existence flags, expected
   original/new content hashes, temp paths, and pending/completed phases.
6. Write temp files `0600` in each target directory and rename canonical config first, then client
   files in sorted path order, updating the journal atomically after each rename. Canonical-first
   order means a crash can leave original client entries alongside canonical definitions but never
   a client shim stub whose definition is missing.
7. On any detected write failure, restore every previously written existing target from its backup
   and remove every newly created target that had no backup (for example a canonical config that
   did not exist before adoption); then remove the journal. If rollback fails, keep the journal
   and report backup and failing paths for manual recovery. On the next `adopt`, `sync`, or
   `doctor` after a crash, an unfinished journal is detected after the lock owner is verified
   dead: adopt/sync compares target content hashes with the recorded original/new hashes, treats
   new-matching targets as renamed (covering a crash before the journal update), completes the
   roll-forward from recorded temp files when valid, discards the journal only when no target was
   applied, and otherwise refuses and reports the manual rollback paths; `doctor` reports the
   interrupted transaction and live/stale lock state. Dry-run and idempotent sync perform no
   writes. Sync writes only when adding new definitions and backs up canonical plus modified
   client files.

Alternative considered: collapse all servers into one gateway entry. Rejected as the onboarding
default because clients that adopt many servers would lose per-server entries/namespaces; gateway
mode remains available manually.

### CLI and observability

Commands: `daemon`, `shim [server]`, `status [--json]`, `doctor [--json]`, `refresh [server]`,
`stop [server]`, `shutdown`, `adopt --client <name> [--dry-run] [--json]`,
`sync [--dry-run] [--json]`. Human-readable output by default; JSON with `--json`. Status reports
daemon PID/socket/protocol/version and per-server enabled/type/cache count/catalog
freshness/loaded/initialized/inFlight/lastError/failures/parkedUntil/gatewayIssues.
Doctor also checks config parse, directory/file modes, socket reachability, protocol match, cache
hash freshness, stale runtime metadata, interrupted write journal, onboarding lock owner state,
symlink/hardlink target validity, and backup retention state.

## Risks / Trade-offs

- **Cold cache can start each server once** → cache-first avoids repeated starts; cold-cache
  failure does not park; explicit refresh repairs stale catalogs.
- **Clients ignore `tools/list_changed`** → broadcast notification plus explicit `mcp-valet
  refresh`; tool calls always use current upstream and errors are explicit.
- **Gateway mode namespaces tools** → scoped shim mode preserves native names and is the
  onboarding default.
- **Remote timeout cannot prove server stopped** → error text/docs state unknown outcome; no
  retries; queued calls proceed after abort.
- **Client config rewrite risk** → dry-run, private backups with retention, symlink-preserving
  writes, canonical-first journaled writes, roll-forward/rollback, and conflict abort before
  writes.
- **Old daemon or crash leaves orphans** → version handoff with verified identity and startup
  orphan cleanup with command/start-time verification; unverifiable records are logged, not
  killed.
- **One shim per adopted server uses more memory** → gateway mode remains available for
  one-process setups; docs state the trade-off.

## Migration Plan

- Greenfield release `0.1.0`: no existing runtime data to migrate.
- Rollout: `mcp-valet adopt --client <name> --dry-run`, inspect, apply adoption, then verify with
  `mcp-valet doctor` and `status`.
- Rollback: restore the timestamped client/canonical config backups; keep or remove state directory
  manually; no production data migration exists.
- Existing unrelated client MCP entries are never modified except adopted entries with backups.

## Open Questions

- Later changes decide Windows named-pipe support, OAuth ownership, legacy SSE, and non-JSON client
  adapters; none block this MVP.
