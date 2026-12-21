# Tasks

## 1. Project Scaffold

- [ ] 1.1 Create `package.json`, `tsconfig.json`, `src/cli.ts`, `README.md`, and `LICENSE` for Node 22 ESM `mcp-valet`; verify `npm run build` succeeds and `node dist/cli.js --help` prints commands.
- [ ] 1.2 Add `test/` harness with `node:test` and a mock stdio MCP server; verify `npm test` runs build and the baseline test suite exits 0.
- [ ] 1.3 Configure CI to run Node 22 `npm ci`, `npm run build`, and `npm test`; verify the workflow matches the package scripts and document the commands in `README.md`.

## 2. Config, Cache, and Generic Definitions

- [ ] 2.1 Implement JSONC config loading, validation, normalization, defaults, and `{env:NAME}` expansion for local stdio and remote HTTP server entries; verify tests cover missing config, comments, trailing commas, local/remote normalization, invalid config, and config hash changes.
- [ ] 2.2 Implement versioned catalog load/save with atomic writes and per-server config-hash matching; verify tests cover cache hit, config mismatch, invalid cache fallback, and atomic replacement.
- [ ] 2.3 Document canonical config schema, defaults, environment overrides, and cache location in `README.md`; verify documented examples parse with the config loader test.

## 3. Upstream Transports and Process Safety

- [ ] 3.1 Implement the generic stdio upstream client with newline JSON-RPC, initialize, tools/list, tools/call, concurrent request ids, signal cancellation, process-group SIGTERM/SIGKILL, and bounded termination waits; verify tests cover echo/list/call, abort without internal timeout, direct internal timeout, and process-group termination.
- [ ] 3.2 Implement the Streamable HTTP upstream client with `mcp-session-id`, JSON and SSE response parsing, configured/expanded headers, AbortSignal fetch cancellation without poisoning the client, and explicit rejection of legacy SSE; verify tests cover JSON response, SSE response, headers, timeout abort, and unsupported legacy SSE.
- [ ] 3.3 Handle upstream `notifications/tools/list_changed` by clearing the affected catalog cache, and reject unsupported server-to-client requests with `-32601` without confusing them with pending responses; verify tests cover notification invalidation and server-request rejection.

## 4. Daemon Runtime, Lifecycle, and Tool Routing

- [ ] 4.1 Implement the semaphore, per-entry lock, runtime entry map, lazy start on first tool call, shared entry reuse by server+config hash, and idle timer that reschedules while work is in flight; verify tests cover one process across two clients, idle stop, and in-flight idle deferral.
- [ ] 4.2 Implement cache-first `tools/list`, cold-cache population, gateway tool namespacing `server__tool`, collision logging/skipping, scoped native tool names, and explicit unknown/disabled tool errors; verify tests cover cached list starting no upstream, cold list caching, gateway and scoped names, collision, and unknown tool.
- [ ] 4.3 Implement operation deadline inside the lock after queue wait, abort signal propagation, local timeout termination/retirement before lock release with queued retry on a fresh entry, remote unknown-outcome suffix, and no automatic timeout retry; verify tests cover queued call behind slow call, local marker not written, remote suffix, and post-timeout continuation.
- [ ] 4.4 Implement running-call failure counting, park threshold and parked fast-reject without starting upstream, success clearing failures/park, and exclusion of busy/parked/config rejections from failure counts; verify tests cover park threshold, queued success clearing park, parked rejection, and busy rejection not incrementing.
- [ ] 4.5 Document lifecycle, timeout, park, cache, and transport behavior in `README.md`; verify documented defaults match config/tests.

## 5. Daemon Control, Shim, and CLI Operations

- [ ] 5.1 Implement daemon socket server, newline daemon IPC, singleton lock/PID stale detection, versioned `valet-v1.sock` path, `0600` permissions, protocol/version ping, idle daemon exit, and stale socket cleanup; verify tests cover singleton race, old-socket avoidance, permissions, and idle exit.
- [ ] 5.2 Implement daemon auto-start from the shim with launch lock, detached spawn, same-environment inheritance, and connection wait; verify a shim spawned with no daemon starts one and a second shim reuses the same PID.
- [ ] 5.3 Implement stdio MCP shim local `initialize`, `ping`, `tools/list` mapping, `tools/call` response/error mapping, notification handling, and persistent daemon connection; verify end-to-end tests drive the shim over stdin/stdout for initialize, list, success call, error call, and concurrent calls.
- [ ] 5.4 Implement CLI commands `daemon`, `shim [server]`, `status [--json]`, `doctor [--json]`, `refresh [server]`, `stop [server]`, and `shutdown`; verify tests cover status fields for cached idle/running/error states, doctor config/socket diagnosis, refresh invalidation, stop retaining config, and shutdown cleanup.
- [ ] 5.5 Document CLI commands, client shim config examples, status fields, and troubleshooting in `README.md`; verify every documented command exists in `--help`.

## 6. Client Onboarding and Adoption

- [ ] 6.1 Define the client adapter registry with detection/read/dry-run/write interfaces and implement JSON/JSONC adapters for OpenCode, Claude Code, Cursor, and VS Code config paths and entry formats; verify fixture tests cover each format and unknown files.
- [ ] 6.2 Implement `mcp-valet adopt --client <name> [--dry-run] [--json]` with generic entry discovery, canonical config writes, timestamped backups, atomic client rewrites to shim entries/or reported removals, and preservation of unrelated settings; verify tests cover dry-run no writes, backup creation, unrelated field preservation, and adopted config remains runnable without client config.
- [ ] 6.3 Implement `mcp-valet sync [--json]` to rescan sources, import newly added definitions, report additions, and leave matching definitions unchanged; verify tests cover new server addition, unchanged rerun, and malformed source reporting.
- [ ] 6.4 Document onboarding, dry-run, backup/rollback, sync, and adapter extension in `README.md`; verify documented OpenCode/Claude/Cursor/VS Code examples match fixture tests.

## 7. Integration Verification

- [ ] 7.1 Run a real end-to-end flow with isolated state: adopt a fixture client config, start a shim, confirm cached tool list starts no upstream, invoke a tool to start it, stop it by idle timeout, then verify `status` and `doctor`; verify by test or documented command output.
- [ ] 7.2 Run `npm run build`, `npm test`, and the repository's syntax/type checks, fix failures, and record the exact passing output in the PR handoff; verify working tree contains no generated artifacts outside `.gitignore`.
