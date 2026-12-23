# mcp-valet

Cross-client lazy Model Context Protocol (MCP) lifecycle gateway. One per-user
daemon owns upstream MCP servers; each coding tool gets a tiny stdio shim.
Servers start on demand, tool catalogs are cached by config hash, and existing
client MCP entries can be adopted behind scoped shims without maintaining a
vendor list.

## Architecture

```text
client --stdio MCP--> mcp-valet shim --Unix socket JSON lines--> mcp-valet daemon
                                                                  |- stdio upstream child
                                                                  `- Streamable HTTP fetch
```

- `mcp-valet shim` (gateway mode) exposes every enabled configured server's
  tools named `<server>__<tool>`.
- `mcp-valet shim <server>` (scoped mode) exposes one server's native tool
  names unchanged. Onboarding rewrites existing client entries to scoped shims.
- `mcp-valet daemon` owns upstream processes/connections, the tool catalog
  cache, locks, failure/park state, and operational metadata.

The daemon binds only a private Unix-domain socket (`0600` inside a `0700`
state directory). Any same-UID process that can connect is trusted to call all
daemon operations including `callTool`, `stop`, and `shutdown`. There is no
network listener.

## Build and test

Requires Node.js 22 or newer. Runtime has no dependencies; dev dependencies are
TypeScript, `@types/node`, Biome, markdownlint-cli2, and the official MCP
TypeScript SDK for interoperability fixtures.

```sh
npm ci
npm run build
npm test
npm run lint
node --check dist/*.js
```

CI runs on Node 24 with `contents: read` and runs `npm ci`, `npm run typecheck`,
`npm run lint`, `npm test`, `npm run build`, and `node dist/cli.js --version`
(see `.github/workflows/ci.yml`).

## Config

Canonical config defaults to `~/.config/mcp-valet/config.jsonc`. Missing config
means `{ "servers": {} }`. Override with `MCP_VALET_CONFIG`.

```jsonc config-example
{
  // Local stdio server. Relative command paths and cwd resolve against this file.
  "servers": {
    "github": {
      "command": ["npx", "-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "{env:GITHUB_TOKEN}" },
      "timeoutMs": 120000,
      "idleTimeoutMs": 300000
    },
    // Remote Streamable HTTP server. Redirects are never followed.
    "docs": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer {env:DOCS_TOKEN}" },
      "transport": "http",
      "maxConcurrent": 2
    },
    // OAuth-gated remote server; run `mcp-valet auth oauth-docs` after adding it.
    "oauth-docs": {
      "url": "https://mcp.example.com/oauth",
      "oauth": {
        "client_id": "{env:OAUTH_CLIENT_ID}",
        "client_secret": "{env:OAUTH_CLIENT_SECRET}",
        "scope": "tools:read",
        "callback_port": 19876,
        "redirect_uri": "http://127.0.0.1:19876/callback"
      }
    },
    "local-disabled": {
      "command": ["node", "server.js"],
      "enabled": false
    }
  }
}
```

### Schema and defaults

Top-level object contains only `servers`. Unknown fields are rejected with
`MCP_CONFIG`. JSONC comments and trailing commas are supported with a
string-aware scanner. Server names must match `^[A-Za-z0-9][A-Za-z0-9_-]*$` and
must not contain `__`.

- `enabled` (default `true`): applies to both types; boolean; `false` skips listing
  and rejects calls with `MCP_DISABLED`.
- `type` (default inferred): both; `"local"` with `command` or `"remote"` with
  `url`; mismatch or ambiguity is `MCP_CONFIG`.
- `command`: local, required; non-empty string array; commands resolving to
  `mcp-valet shim` are rejected.
- `cwd`: local, default canonical-config directory; string path; relative paths
  resolve against the canonical config directory.
- `env`: local, default `{}`; string map; `environment` accepted as an alias only
  when `env` is absent; both present is `MCP_CONFIG`.
- `url`: remote, required; absolute `http://` or `https://` URL.
- `headers`: remote, default `{}`; string map.
- `oauth`: remote, optional object enabling OAuth; `{}` means discover the
  authorization server and register dynamically. Fields: `client_id`,
  `client_secret` (both accept `{env:NAME}` placeholders), `scope`,
  `callback_port` (integer 1 through 65535), `redirect_uri` (loopback
  `http://127.0.0.1` or `http://localhost` URI, or an `https://` URI when
  `client_id` is also set), and `auth_server_metadata_url` (`https://` URL).
  Cannot be combined with an `Authorization` header.
- `transport`: remote, default `"http"`; `"http"` is Streamable HTTP and `"sse"`
  is the legacy HTTP event-stream transport whose endpoint must share the
  configured origin.
- `idleTimeoutMs`: both, default `300000`; integer >= 0; `0` disables idle stop.
- `timeoutMs`: both, default `300000`; integer >= 0; `0` disables execution
  timeout; covers only the MCP request, not queue or init wait.
- `initTimeoutMs`: both, default `60000`; integer >= 1; watchdog for one shared
  initialization attempt.
- `maxConcurrent`: both, default `4`; integer >= 1.
- `maxQueued`: both, default `16`; integer >= 0.
- `parkAfterFailures`: both, default `3`; integer >= 0; `0` disables parking.
- `parkedRetryMs`: both, default `300000`; integer >= 0.
- `maxLifetimeMs`: both, default `0` (disabled); integer 0 through 2147483647; a running entry
  is retired after this age once in-flight calls finish, and the next call starts a fresh entry.
- `maxRetries`: both, default `1`; integer >= 0; retryable transport failures (process
  spawn errors that occur before an upstream starts) retry up to this count; timeouts,
  upstream JSON-RPC errors, and remote HTTP failures are never retried because a side-effecting
  call may already have run.
- `retryBackoffMs`: both, default `200`; integer 0 through 2147483647; exponential backoff
  base between retries.
- `sanitizeResults`: both, default `true`; removes Unicode tag characters (`U+E0000` through
  `U+E007F`) from tool result strings and object keys before returning them.
- `toolInclude`: optional non-empty array of glob patterns (`*`, `?`); when set, only matching
  tools are listed and callable.
- `toolExclude`: optional non-empty array of glob patterns; matching tools are hidden and
  rejected unless `toolInclude` also matches the tool name.

### Environment expansion and redaction

`{env:NAME}` expansion is allowed only in local `env` values and remote
`headers` values plus `oauth.client_id` and `oauth.client_secret`, never in
`command`, `cwd`, URLs, server names, or logs.
Expansion is single-pass and non-recursive, using the daemon environment
inherited at daemon start; a missing variable returns `MCP_CONFIG` naming the
variable. Change ambient environment variables with `mcp-valet shutdown` so the
next daemon inherits them.

Expanded env/header values are tracked as secrets and replaced with
`[redacted]` in daemon logs, status/doctor output, errors, CLI output, and IPC
errors. Adoption stores unexpanded placeholders and never adopts ambient
values.

### Canonical hash

The cache key is SHA-256 of `JSON.stringify` of a normalized server object:
`type`, `command`, `cwd`, sorted `env` entries, `url`, sorted `headers`
entries, `transport`, optional `oauth` fields, then common options (`enabled`,
`idleTimeoutMs`, `timeoutMs`, `initTimeoutMs`, `maxConcurrent`, `maxQueued`,
`parkAfterFailures`, `parkedRetryMs`, `maxLifetimeMs`, `maxRetries`,
`retryBackoffMs`, `sanitizeResults`, optional `toolInclude`, optional
`toolExclude`). Defaults are materialized and placeholders stay unexpanded.
Reordering object keys does not change the hash; changing config or env lines
does.

### Path resolution

- The auto-started daemon's working directory is the state directory, never the
  first shim's working directory.
- Relative `cwd` resolves against the directory containing the canonical config
  file; absolute `cwd` is used as written; omitted `cwd` is the config directory.
- If `command[0]` contains a path separator, relative paths resolve against
  resolved `cwd`; bare names resolve through `PATH` from the daemon environment.
- Adoption absolutizes project-local command paths and `cwd` relative to the
  source client config directory before writing canonical config.

### Cache location

State defaults to `~/.local/state/mcp-valet/` (override `MCP_VALET_STATE_DIR`).
Socket defaults to `<stateDir>/valet-v1.sock` (override `MCP_VALET_SOCKET`).
`catalog.json` has shape
`{version:2, servers:{name:{hash, tools, instructions?, updatedAt}}}`, written
atomically (`0600` temp file plus rename) under `0700` directories.
`instructions` is the upstream server's `initialize` instructions text when
provided. Catalogs saved by earlier releases (`version:1`) are discarded so
the first fresh `tools/list` recaptures tools and instructions.

## CLI

Run `mcp-valet --help` for the command list. Human-readable output is default;
`--json` is supported by `status`, `doctor`, `adopt`, `sync`, `auth`, and
`logout`.

- `mcp-valet daemon`: run the daemon in the foreground.
- `mcp-valet shim [server]`: run a stdio MCP shim (gateway or scoped to one
  server).
- `mcp-valet status [--json]`: daemon PID/socket/protocol/version, per-server
  cache/runtime/failure/park state, gateway issues.
- `mcp-valet doctor [--json]`: config, permission, socket, protocol, cache-hash,
  stale runtime, journal, onboarding-lock, symlink/hardlink, and backup checks.
- `mcp-valet refresh [server]`: invalidate one or all catalog entries.
- `mcp-valet stop [server]`: stop matching runtime entries without deleting
  config.
- `mcp-valet shutdown`: stop all entries and shut down the daemon.
- `mcp-valet adopt --client <name> [--dry-run] [--json]`: adopt existing client
  MCP entries; clients: `opencode`, `claude-code`, `cursor`, `vscode`.
- `mcp-valet sync [--dry-run] [--json]`: import newly added non-stub client
  entries and report conflicts.
- `mcp-valet auth <server> [--no-browser] [--json]`: authorize an OAuth remote
  server and store its tokens; prints the authorization URL and opens the system
  browser unless `--no-browser`.
- `mcp-valet logout <server> [--json]`: remove stored OAuth tokens and
  registration for a server.

Status fields include `daemon.{pid,socket,protocol,version,config,stateDir,catalog}`,
per-server `{enabled,type,cachedTools,catalogFresh,loaded,initialized,inFlight,lastError,failures,parkedUntil}`,
and `gatewayIssues` with affected server/tool/name/reason.

`status` and `doctor` work offline from config/catalog files when the daemon is
not running; offline doctor also reports daemon reachability and protocol match.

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
  another server's heading. Oversized instructions (more than 32 kibibytes (KiB) per
  server or 64 KiB total) are omitted.
- `ping`: local empty result `{}`.
- `notifications/*`: accepted and ignored; no response.
- `tools/list`: forwarded to daemon; `{tools}` returned.
- `tools/call`: forwarded to daemon; the result returns with Unicode tag characters removed
  unless `sanitizeResults: false`; `isError: true` passes through as a normal result.
- `elicitation/create` requests from stdio and legacy SSE upstreams are relayed to the calling
  client when exactly one call is active for that server and that client advertised an
  `elicitation` capability with `form` support at initialize; other server request methods,
  unsupported modes, concurrent active calls, or clients without the capability receive a
  JSON-RPC `-32601` error.
- Other requests: JSON-RPC `-32601` without starting an upstream.
- Malformed JSON: `-32700`.
- Invalid request object: `-32600`.
- `tools/call` without `name`: `-32602`.

Daemon errors map to JSON-RPC error code `-32000`, with the daemon error code in
`error.data.code`. Upstream tool results with `isError: true` are normal
results, not JSON-RPC errors. Each shim keeps one persistent daemon socket and
pending-id map so concurrent requests may interleave; `tools/list_changed` from
an upstream is forwarded to connected gateway shims and matching scoped shims.

## Lifecycle, cache, and failure semantics

- Shim initialization and cached `tools/list` never start or connect to an
  upstream. Cold-cache `tools/list` starts/connects once and caches the tools
  and upstream `initialize` instructions; later shim initialization reads
  matching cached instructions from disk. A first cold-cache session has no
  instructions until that catalog is populated. Instructions are omitted when
  the config hash changes, after refresh, or after a stdio upstream
  `tools/list_changed` invalidation. Server instructions are untrusted provider
  text: the gateway labels and JSON-escapes them to keep per-server attribution,
  but a configured server can still attempt prompt injection, so configure only
  trusted servers. The first tool call starts an idle server.
- Each runtime entry has a FIFO semaphore (`maxConcurrent` slots, `maxQueued`
  waiters), one shared initialization promise with an `initTimeoutMs` watchdog,
  an idle timer, and a retired flag.
- The execution deadline starts after a slot is acquired and shared
  initialization resolves. Queue and init wait never consume a caller's
  `timeoutMs`.
- On local timeout the daemon terminates the upstream process group, retires
  the entry, and only then releases the slot; queued callers loop to one shared
  replacement entry. Other already-running calls fail `MCP_TRANSPORT` with no
  retry.
- On remote timeout the request is aborted and the error states that the remote
  operation may still be running. Timed-out calls are never retried.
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
  server's cache. Explicit `refresh` clears cache; config-hash changes use a new
  key and bypass old cache.
- Gateway assembly sorts servers by name, generates `<server>__<tool>`, omits
  every colliding or invalid generated name, logs each issue, and reports it in
  `status`/`doctor` `gatewayIssues`.

### Error taxonomy

- `MCP_CONFIG`: invalid config, missing env var, bad server name; does not count
  toward park.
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

## Daemon control and security

Runtime files under the state directory: `valet-v1.sock`, `daemon.lock`,
`launch.lock`, `onboarding.lock`, `daemon.pid`, `daemon.json`, `runtime.json`,
`write-journal.json`, `catalog.json`, `oauth/`, `daemon.log`, and `backups/`.
Directories are created `0700`; socket, lock, PID, metadata, runtime metadata,
onboarding lock, journal, catalog, OAuth state files, log, canonical config,
and backups are `0600`. The
daemon sets `umask(0o077)` before binding, verifies socket/file modes, and fails
closed if private modes cannot be established.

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

## Client onboarding

Adapters perform file reads only; scanning/dry-run/planning/status/doctor never
spawn, connect to, or fetch discovered upstreams.

- OpenCode (`opencode`): entries under `mcp.servers`, with legacy flat `mcp`
  entries read and rewritten in place; files are project
  `opencode.json`/`.jsonc`, `~/.config/opencode/opencode.json`/`.jsonc`, and
  `OPENCODE_CONFIG` if set; entry mapping accepts local `command` array or
  string+`args`, `environment`/`env`, `cwd`, `enabled`, and remote `url`,
  `headers`. OpenCode enables OAuth for remote entries unless `oauth` is
  `false`; vanilla remote entries without `oauth: false` import `oauth: {}`,
  and an `oauth` object imports `client_id`, `client_secret`, `scope`,
  `callback_port`, `redirect_uri`, and `auth_server_metadata_url` (camelCase
  aliases accepted), keeping `{env:NAME}` placeholders and warning on unknown
  fields. Other adapters treat OAuth remote entries as unsupported. Client
  OAuth tokens are never imported; run `mcp-valet auth <server>` after adoption.
- Claude Code (`claude-code`): top-level `mcpServers`; files are project
  `.mcp.json` and home `~/.claude.json`; entry mapping accepts `command` string
  plus `args` array, `env`, `cwd`, and remote `url`, `headers`.
- Cursor (`cursor`): top-level `mcpServers`; files are project
  `.cursor/mcp.json` and home `~/.cursor/mcp.json`; entry mapping accepts
  `command` plus `args`, `env`, `cwd`, and remote `url`, `headers`.
- VS Code / GitHub Copilot (`vscode`): top-level `servers`; file is project
  `.vscode/mcp.json`; entry mapping accepts `type:"stdio"` `command`+`args`,
  `env`, `cwd`, and `type:"http"` `url`, `headers`; `sse` is unsupported and
  unchanged.

- Entry keys failing canonical server-name validation are reported as invalid
  and left unchanged without aborting valid entries in the same file.
- Disabled entries are stored with `enabled:false`, rewritten to scoped shims
  preserving disabled state, and never started until enabled.
- Placeholder translation maps `{env:NAME}` and `${NAME}` to canonical
  `{env:NAME}`; unsupported syntax such as `${NAME:-default}` or `$NAME` is
  reported and left unexpanded.
- A scoped stub is recognized only when its command is exactly
  `["mcp-valet","shim","<server>"]` and `<server>` equals the entry key.
  Rerunning adopt reports stubs as already adopted with no writes. Mismatched,
  cyclic, or absolute-path `mcp-valet shim` references are reported invalid,
  left unchanged, and never imported. Unsupported SSE and non-OpenCode OAuth
  remote entries are reported and untouched.

### Adopt and sync workflow

1. `mcp-valet adopt --client opencode --dry-run` reports every server, planned
   file rewrite, and exact changes without writing.
2. `mcp-valet adopt --client opencode` acquires `stateDir/onboarding.lock`
   (`0600`, owner PID/process-start), revalidates under the lock, and rejects a
   live owner with retryable `MCP_ONBOARDING_BUSY`.
3. All modified targets are validated before writes: symlinks resolve to their
   regular target and stay symlinks; non-regular targets, unresolvable links,
   and modified regular targets with link count > 1 (hardlinks) abort before
   any write.
4. Existing canonical/client files are backed up under `stateDir/backups/`
   (`0700` dir, `0600` files,
   `<basename>.<target-hash8>.<UTC timestamp>.<counter>.bak`, exclusive create,
   latest 10 per resolved target retained, pruned only after success).
5. `write-journal.json` records transaction id, owner, resolved targets,
   backups, prior-existence flags, temp paths, and pending/renamed phases. Temp
   files are `0600` in target directories; canonical config is renamed first,
   then client files in sorted path order, updating the journal after each.
6. Detected write failure rolls back existing targets from backups and removes
   newly created targets (for example a canonical config that did not exist).
   After a crash, the next adopt/sync verifies the journal owner is dead and
   rolls forward from recorded temp/backup state when valid, otherwise refuses
   with manual recovery paths. `doctor` reports an interrupted journal and
   live/stale lock owner state.
7. `mcp-valet sync [--dry-run]` ignores stubs, imports/rewrites new entries,
   dedupes identical definitions, and aborts conflicts before writes. Same-name
   different definitions are `MCP_CONFLICT`.

Client entries are rewritten in place preserving entry key, unrelated
top-level fields, and enabled/disabled state. Rewriting a JSONC client file
normalizes its formatting and drops comments. Remote entries become scoped
local shims while canonical config keeps URL/headers. Adopted definitions are
self-contained in canonical config, so deleting or moving the source client
config does not prevent the daemon from starting the server.

### Client smoke verification

Recorded smoke test output (`test/smoke.test.mjs`):

- OpenCode, `opencode v2.5.1`: adopted scoped shim config loaded by
  `opencode --standalone debug config`; an isolated `opencode serve` instance
  registers the adopted `fixture` server through `GET /api/mcp` and starts the
  shim's upstream; scoped shim `initialize`/`tools/list`/`tools/call` verified
  directly. A single `opencode --standalone mcp list` call can report no
  configured servers on a cold location (an upstream OpenCode startup race,
  [anomalyco/opencode#54192](https://github.com/anomalyco/opencode/issues/54192)),
  so the smoke check uses the running server's API instead.
- Claude Code, not installed: adapter path/key fixture tests only;
  session-startup behavior remains an assumption.
- Cursor, not installed: adapter path/key fixture tests only; session-startup
  behavior remains an assumption.
- VS Code / GitHub Copilot, `code 1.151.1`: adapter path/key fixture tests only;
  session-startup behavior remains an assumption until a real client smoke test
  runs.

First-wave adapter paths and config keys are locked by fixture tests. Unavailable
or inconclusive client checks are recorded as limitations rather than treated
as verified startup behavior.

## Troubleshooting

- `mcp-valet doctor --json` flags config errors, insecure directory/file/socket
  modes, missing/unreachable socket, protocol mismatch, stale cache hashes,
  stale runtime metadata, interrupted write journals, live/stale onboarding
  locks, symlink/hardlink target problems, and backup retention/mode issues.
- Stale catalogs: `mcp-valet refresh <server>` or fix upstream tool changes;
  connected upstreams announcing `notifications/tools/list_changed` clear their
  own cache and notify shims.
- Parked server: inspect `status` `failures`/`parkedUntil`/`lastError`; wait for
  `parkedRetryMs`, fix the upstream, or restart the daemon with
  `mcp-valet shutdown`.
- Environment changes require `mcp-valet shutdown` so the next daemon inherits
  updated variables.
- Daemon handoff failures: check `daemon.json` identity fields and remove stale
  runtime files only after verifying the recorded process is dead.

## Releases (maintainers)

Publishing runs from GitHub Actions with npm trusted publishing (OpenID Connect
or OIDC) and no `NPM_TOKEN` secret. A merge to `main` that changes shipping
files (`src/**`, shipping `package.json` fields, `README.md`, `LICENSE`)
publishes the next patch to `latest` with provenance, then pushes a `vX.Y.Z`
tag and a GitHub release. The next version is the higher of the newest stable
tag and the registry `latest`, plus a patch; an intentional minor or major bump
in `package.json` is published as-is. Dev-only changes (`test/**`,
`package-lock.json`, `package.json` version and inert dev dependencies, or an
overrides block with no runtime dependencies) release nothing.

The `beta` dist-tag is advanced by three triggers:

- a push to a non-draft PR in this repository (including the ready-for-review
  transition), as `<version>-beta.<run_number>`
- a `vX.Y.Z-beta.N` tag push, which publishes that exact version with a
  prerelease GitHub release
- a manual run of **Actions → CI → Run workflow** on `main`, as the next
  `-beta.N`

`beta` therefore tracks whichever build ran last, not `main`. Use `latest` for
anything you rely on.

npm trusted publishing cannot bootstrap a new package name. For the first
publish, run `npm login` and `npm publish --access public` interactively from a
clean `main` checkout, then configure the trusted publisher at
`npmjs.com/package/mcp-valet/access` with repository
`singlebarrellabs/mcp-valet`, workflow name `ci.yml`, and **Allow npm publish**
ticked (new configurations allow staged publishing by default). npm validates
the calling workflow's filename, and an existing trusted publisher connection
cannot be edited, only deleted and recreated. A new configuration expires if it
does not complete its first successful publish within two days; trusted
publishing requires npm CLI 11.5.1 or newer and Node 22.14 or newer (npm Docs,
"Trusted publishing for npm packages", checked 2026-12-21:
<https://docs.npmjs.com/trusted-publishers/>). `package.json` carries the
matching `repository.url` required for publishing from GitHub.

## Remote OAuth

Remote servers with an `oauth` object use the Model Context Protocol (MCP)
OAuth 2.1 flow (MCP Authorization specification `2026-07-28`, checked
2026-12-22:
<https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization>).

- `mcp-valet auth <server>` probes the server without a token, reads the 401
  `WWW-Authenticate` `resource_metadata` URL and `scope`, and falls back to the
  well-known protected resource URLs on a 401 without that header or a 403
  rejection; it then loads authorization server metadata
  from `auth_server_metadata_url` or the RFC 8414 / OpenID Connect well-known
  URLs in priority order, rejects an issuer mismatch, and uses a pre-registered
  `client_id` when configured or Dynamic Client Registration (RFC 7591) with
  `application_type: "native"` otherwise. Token requests use
  `client_secret_post` when advertised, otherwise HTTP Basic
  `client_secret_basic` (the RFC 8414 default when metadata omits the method
  list). Discovered metadata and endpoint URLs must be `https://` and reject
  loopback and private-address literals; DNS names
  are resolved and every returned address must be public, and the connection is
  pinned to the validated address.
- The login flow binds a loopback callback listener when the redirect URI is
  loopback; with a pre-registered `https://` redirect URI it instead asks the
  operator to paste the redirect URL from the browser; the pasted URL must match the
  configured redirect URI origin and path and carry the original `state`.
  It uses Proof Key for Code Exchange (PKCE) with S256, random `state`, the
  RFC 8707 `resource` parameter, and RFC 9207 `iss` validation, then exchanges
  the code and stores tokens and the issuer-bound client registration
  atomically in `<stateDir>/oauth/<server>.json` (`0600` in a `0700`
  directory). State is bound to the server URL and normalized `oauth` config.
  Re-running `auth` reuses the stored registration; `logout` removes the file.
- HTTP upstreams send `Authorization: Bearer`, refresh 60 seconds before expiry
  or once after HTTP 401, and persist rotated tokens. Missing tokens, stale
  binding hashes, or failed refresh return `MCP_AUTH_REQUIRED` naming the
  `auth` command. Tokens and client secrets are never printed, logged, or put
  in config; pre-registered secrets stay in `{env:}` references and are not
  copied into the state file.
- Client ID Metadata Documents (CIMD), token revocation, insufficient-scope
  step-up re-authorization, headless remote login, and importing another
  client's tokens are not implemented.

## Deferred scope

Windows named pipes, Client ID Metadata Documents (CIMD), OAuth token
revocation and step-up re-authorization, resources/prompts, sampling, remote
wake/tunnels, tool-output
caching, container sandboxing, and an OpenCode-specific plugin UI are deferred
to later changes.
