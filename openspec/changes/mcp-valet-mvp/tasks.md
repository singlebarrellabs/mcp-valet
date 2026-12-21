# Tasks

## 1. Project Scaffold

- [ ] 1.1 Create MIT-licensed `package.json`, `tsconfig.json`, committed `package-lock.json`, `.gitignore`, `LICENSE`, `src/cli.ts`, and `README.md`; verify `npm ci`, `npm run build`, and `node dist/cli.js --help` succeed.
- [ ] 1.2 Add `test/` harness using `node:test`, a mock stdio Model Context Protocol (MCP) server, and dev-only official MCP SDK fixtures for independent client/server interoperability; verify `npm test` runs build and the baseline suite exits 0.
- [ ] 1.3 Configure continuous integration (CI) for Node 22 with repository contents permission read-only and no publish secrets, running `npm ci`, `npm run build`, and `npm test`; verify workflow matches scripts and document commands in `README.md`.

## 2. Config, Cache, and Generic Definitions

- [ ] 2.1 Implement JSON with comments (JSONC) config parsing/validation with defaults/ranges, server names `^[A-Za-z0-9][A-Za-z0-9_-]*$` without `__`, `environment` alias only when `env` is absent (both present is `MCP_CONFIG`), fixed-order canonical hash, and strict unknown-field errors; verify tests cover comments, trailing commas, missing config, malformed config, both-env alias rejection, each invalid field/range including `initTimeoutMs`, server-name rules, and key-order-stable hash.
- [ ] 2.2 Implement single-pass `{env:NAME}` expansion only for local `env` values and remote `headers` values with missing-variable `MCP_CONFIG` errors, unexpanded hash inputs, and secret redaction in logs/status/CLI/IPC errors; verify tests cover allowed/disallowed fields, missing variable, no recursion, unchanged hash with env values, and redaction of expanded values.
- [ ] 2.3 Implement JSONC catalog load/save with version check, config-hash matching, atomic `0600` temp+rename writes, and private `0700` directories; verify tests cover cache hit, mismatch, invalid cache fallback, resulting file modes, and atomic replacement failure safety.
- [ ] 2.4 Document canonical config schema, defaults, env expansion/redaction, hash behavior, path resolution, and cache location in `README.md`; verify documented examples parse in tests.

## 3. Upstream Transports and Protocol Fixtures

- [ ] 3.1 Implement generic stdio upstream with concurrent ids, initialize/`notifications/initialized`, tools/list, tools/call, signal cancellation, internal timeout disabled under daemon signal, `-32601` server-request replies, `tools/list_changed` callback, and bounded process-group SIGTERM/SIGKILL; verify tests cover all paths including concurrent requests and process-group termination.
- [ ] 3.2 Implement Streamable HTTP upstream with initialize/initialized, version negotiation (`2025-11-25`/`2025-06-18`) and negotiated header on later requests, unsupported/missing version `MCP_TRANSPORT`, session-id storage/clearing on 400/404, configured headers, JSON and SSE response parsing, `redirect:"error"`, 16 MiB body cap, AbortSignal without client poisoning, detected/ignored server-initiated requests, and unsupported legacy SSE error; verify tests cover each path including older-version server and malformed response.
- [ ] 3.3 Add interoperability tests using the official MCP SDK as an independent stdio upstream and independent Streamable HTTP upstream; verify `tools/list`, successful call, negotiated older-version HTTP, `isError:true` passthrough, server-request ignore/reply behavior, and upstream JSON-RPC error mapping against both fixtures.

## 4. Daemon Runtime, Lifecycle, and Tool Routing

- [ ] 4.1 Implement per-entry FIFO semaphore (`maxConcurrent` default 1, `maxQueued` default 16), shared `initPromise` with short init mutex and `initTimeoutMs` watchdog, runtime entry map, shared reuse by server+hash, retirement loop yielding one replacement entry, and idle timer with in-flight deferral; verify tests cover shared process, queue-full `MCP_BUSY`, concurrent calls within limit, slow init longer than `timeoutMs` succeeding with fresh execution budget, hung init failing by watchdog with one park increment and released slots, two queued callers sharing one replacement process, idle stop, and in-flight deferral.
- [ ] 4.2 Implement daemon-level failure/park registry keyed by `<server>\0<hash>` independent of entry retirement/idle removal, running-call failure classification, success clearing, config-change keying/pruning, and parked fast reject; verify tests cover repeated local timeouts parking, queued success clearing park, park surviving entry retirement/idle removal, busy/parked/config rejections not counting, cold-list display failure not counting, and `isError:true` not counting.
- [ ] 4.3 Implement cache-first `tools/list`, cold-cache fetch through the normal init/execution timeout/termination path without call-park counting, config/refresh/list_changed invalidation, shim notification broadcast, gateway `<server>__<tool>` naming/validation/collision omission/status issues, scoped native names, and explicit unknown/disabled errors; verify tests cover cache hit starting no upstream, cold list, collisions/invalid names, config change, list_changed broadcast, scoped/gateway routing, and unknown/disabled errors.
- [ ] 4.4 Implement execution deadline after slot acquisition and after shared initialization (queue/init wait excluded), local timeout terminate/retire before slot release, remote unknown-outcome suffix, no automatic timeout retry, and other-inflight-call failure on retirement; verify tests cover queued call behind slow call, local marker not written, remote suffix, no retry count, and post-timeout continuation.
- [ ] 4.5 Implement documented error-code taxonomy and mapping for config, request, busy, parked, timeout, transport, daemon, internal errors, plus status/doctor fields (`lastError`, failures, park, inFlight, gateway issues); verify tests assert each daemon code and client JSON-RPC mapping.
- [ ] 4.6 Document lifecycle, concurrency/timeout/park semantics, failure taxonomy, cache, and gateway/scoped behavior in `README.md`; verify documented defaults and error codes match code/tests.

## 5. Daemon Control, Shim, and CLI Operations

- [ ] 5.1 Implement daemon socket with restrictive umask before bind, verified `0600` socket and `0700` directories, `0600` lock/PID/metadata/catalog/log/runtime files, fail-closed permission setup, protocol ping (`protocol:1`), transient `launch.lock`, and daemon-lifetime `daemon.lock` ownership; verify tests assert modes, refuse-start failure, and protocol response.
- [ ] 5.2 Implement shim auto-start with transient exclusive launch lock, detached daemon `cwd=stateDir`, inherited environment, losing-shim bounded wait/connect, one retry on winner failure, and `MCP_DAEMON_UNAVAILABLE`; verify concurrent shim test leaves one daemon PID and a failing winner returns the error.
- [ ] 5.3 Implement old-version handoff via `daemon.json` identity verification (PID, command, process group where applicable, OS start time), graceful legacy shutdown or verified SIGTERM, bounded wait, and `MCP_DAEMON_INCOMPATIBLE`; verify tests with a simulated old daemon prove handoff and refusal when it cannot exit or identity mismatches.
- [ ] 5.4 Implement `runtime.json` tracking and startup crash cleanup with PID/process-group/command/start-time verification, terminating verified orphans and skipping unverifiable entries; verify tests simulate daemon death with live mock child and assert cleanup plus skip on identity mismatch.
- [ ] 5.5 Implement idle daemon exit and stale socket/lock/PID cleanup; verify tests cover idle exit removing files and stale-state recovery.
- [ ] 5.6 Implement stdio shim protocol matrix: version negotiation (`2025-11-25`/`2025-06-18`), tools-only initialize, local ping, tools/list/call, notifications ignored, unsupported `-32601`, malformed `-32700`, invalid `-32600`, persistent daemon connection, and list_changed forwarding; verify tests cover each method class and concurrent requests.
- [ ] 5.7 Implement CLI `daemon`, `shim [server]`, `status [--json]`, `doctor [--json]`, `refresh [server]`, `stop [server]`, and `shutdown`; verify tests cover status fields including gateway issues, doctor config/mode/socket/protocol/cache/journal/symlink/backup checks, refresh invalidation, stop retaining config, and shutdown cleanup.
- [ ] 5.8 Document CLI commands, cwd/path resolution, client shim examples, status/doctor fields, security/trust model, and troubleshooting in `README.md`; verify every documented command exists in `--help`.

## 6. Client Onboarding and Adoption

- [ ] 6.1 Implement adapter registry and first-wave JSON/JSONC adapters for OpenCode, Claude Code, Cursor, and VS Code paths/keys, command+args/env/cwd mapping, remote URL/header mapping, enabled/disabled-state preservation, invalid-key reporting, placeholder translation, and unsupported-transport skip reporting; verify fixture tests cover every table row, disabled entries, invalid-key mixed file (valid entry adopted, invalid unchanged), placeholders, and unsupported transports.
- [ ] 6.2 Implement read-only scan/dry-run/adopt planner proving no spawn/connect/fetch and idempotent stub recognition; verify tests use a marker-writing upstream command and assert no marker and no files changed on dry-run, and adopt rerun on scoped stubs reports already adopted with no writes.
- [ ] 6.3 Implement adoption writing: scoped shim rewrite per entry, canonical definition storage with unexpanded placeholders, absolute project-local paths, symlink-target preservation, `0700/0600` backups with timestamp+counter collision handling and latest-10 retention, `write-journal.json`, abort on backup failure, canonical-first atomic temp+rename, rollback on detected failure, crash roll-forward/recovery reporting, and unrelated-field preservation; verify tests cover success, backup modes/names/retention, backup failure abort, write-failure rollback, symlink config, injected crash at each write boundary with next-run recovery/doctor report, and client config removed after adoption still runs from canonical config.
- [ ] 6.4 Implement `sync [--dry-run] [--json]` ignoring scoped valet stubs, importing/rewriting new entries, deduping identical definitions, conflict abort before writes, idempotent rerun, canonical/client backups, and same symlink/journal/retention write protocol; verify tests cover adopt→add server→sync end-to-end, crash recovery during sync, conflict abort, idempotent rerun, invalid-key entries unchanged, and malformed source reporting.
- [ ] 6.5 Add real-client smoke verification for installed first-wave clients: launch OpenCode (record installed version) against an adopted fixture config and verify initialize/tools/list/tools/call through the scoped shim; for other first-wave clients, run available CLI/config-load checks and record version or fixture-only limitation in test output/docs.
- [ ] 6.6 Document onboarding, dry-run, backup/rollback, sync conflicts, adapter table/extension, and placeholder translation in `README.md`; verify documented examples match fixture tests.

## 7. Integration Verification

- [ ] 7.1 Run a test-verified end-to-end isolated flow: adopt fixture client config, start shim, confirm cached list starts no upstream, call tool to start it, verify timeout/park semantics with `maxConcurrent:1`, stop by idle timeout, confirm `status`/`doctor`; verify by automated test output.
- [ ] 7.2 Run `npm ci`, `npm run build`, `npm test`, and `node --check dist/*.js`, fix failures, and record exact passing output and client/upstream versions in the PR handoff; verify worktree contains no generated artifacts outside `.gitignore`.

## Workflow follow-up

Plain bullets below are post-implementation process notes, not tracked implementation verification.

- Run the repository review gate on the implementation diff before integration.
- Archive the OpenSpec change only after implementation, verification, and the required sync approval.
