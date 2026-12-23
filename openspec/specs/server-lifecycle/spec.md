# server-lifecycle Specification

## Purpose

Manage upstream Model Context Protocol (MCP) server lifecycle lazily and safely across clients,
including shared reuse, idle shutdown, concurrency queues, timeouts, process replacement, and
failure parking.

## Requirements

### Requirement: Servers start lazily except cold-cache discovery

Shim initialization and a cached `tools/list` MUST NOT start or connect to an upstream. A
cache-miss `tools/list` MAY start or connect once to fetch the catalog, and the first tool call
MUST start or connect the upstream when it is not running.

#### Scenario: First call starts upstream

- **WHEN** a client invokes a tool whose upstream is not running and no initialized runtime entry
  exists
- **THEN** the daemon starts or connects to the upstream, initializes MCP, and performs the tool
  call

#### Scenario: Cached list starts no upstream

- **WHEN** a client initializes a shim and lists tools with a fresh matching catalog
- **THEN** no upstream process is spawned and no remote connect is attempted

### Requirement: Idle servers stop automatically

A running upstream MUST stop after its configured idle timeout with no in-flight operations, and an
in-flight operation MUST delay idle shutdown until it finishes. Idle removal MUST NOT clear failure
count or parked state.

#### Scenario: Idle timeout stops server

- **WHEN** no operations run for the configured idle timeout
- **THEN** the daemon closes the upstream process or connection and removes its runtime entry

#### Scenario: In-flight call blocks idle stop

- **WHEN** the idle timer fires while an operation is in flight
- **THEN** the daemon reschedules idle checking and does not close the upstream mid-call

#### Scenario: Idle removal preserves park state

- **WHEN** a parked server's idle entry is removed and a call arrives before the park deadline
- **THEN** the call is still rejected as parked without starting the upstream

### Requirement: One runtime entry serves matching clients

Clients using the same server name and config hash MUST share one daemon runtime entry, one FIFO
concurrency queue, and at most one replacement process after retirement.

#### Scenario: Two clients share one process

- **WHEN** two shims on the same daemon call tools from the same configured server
- **THEN** only one upstream process is started for that server and config hash

#### Scenario: Concurrent calls after retirement share replacement

- **WHEN** a retired entry has multiple queued callers waiting and they retry against a fresh entry
- **THEN** exactly one replacement upstream process is created for that server and config hash

### Requirement: Concurrency follows configured limits

The daemon MUST limit in-flight operations per entry to `maxConcurrent` (default 4), queue up to
`maxQueued` (default 16) in FIFO order, and reject further calls with `MCP_BUSY` without counting
them as execution failures. Initialization is serialized separately from operation concurrency.

#### Scenario: Concurrent calls within limit execute together

- **WHEN** `maxConcurrent` is 2 and two calls start on one entry
- **THEN** both calls may execute without waiting for each other and initialization runs once
  before both

#### Scenario: Queue full fails fast

- **WHEN** all concurrency slots are active and the queue already holds `maxQueued` waiters
- **THEN** a new call fails with `MCP_BUSY` without starting an upstream or incrementing failure
  state

### Requirement: Operation timeout excludes queue wait

The operation deadline MUST start only after a concurrency slot is acquired and shared
initialization has resolved; waiting in the FIFO queue or for shared initialization MUST NOT
consume the caller's timeout.

#### Scenario: Queued call does not inherit slow call clock

- **WHEN** call A runs slowly and call B with a shorter timeout queues behind it with
  `maxConcurrent: 1`
- **THEN** call B times out only if its own execution exceeds its timeout after A finishes

### Requirement: Shared initialization has its own watchdog

One shared initialization attempt per entry MUST run under an `initTimeoutMs` watchdog (default
60000, minimum 1) independent of `timeoutMs`. On expiry or failure, local stdio is terminated and
retired, remote initialization is aborted and reset for a fresh attempt, and failure/park state
increments once per attempt if any tool call depends on it, including the initiating call.

#### Scenario: Slow initialization gets fresh execution budget

- **WHEN** shared initialization takes longer than `timeoutMs` but less than `initTimeoutMs`, then
  the tool call executes within its own `timeoutMs`
- **THEN** initialization succeeds and the call returns its result without timing out due to
  initialization time

#### Scenario: Hung initialization fails without hanging slots

- **WHEN** shared initialization exceeds `initTimeoutMs` with two tool calls waiting
- **THEN** the watchdog terminates the local process, both callers fail with the same
  `MCP_TIMEOUT`, slots are released, and the park counter increments once

#### Scenario: Sole caller reaches park threshold after init failures

- **WHEN** one tool call repeatedly initiates a failing initialization with `parkAfterFailures: 2`
- **THEN** the second failed init attempt parks the server because the initiating call counts for
  failure/park state

#### Scenario: Hung remote initialization resets for a fresh attempt

- **WHEN** HTTP `initialize` exceeds `initTimeoutMs`
- **THEN** the HTTP request is aborted, the shared init promise and session/initialized state are
  cleared, the call fails, and the next call starts a fresh initialization attempt

### Requirement: Timed-out local server is terminated before slot release

When a local stdio operation exceeds its timeout, the daemon MUST abort the client operation,
terminate the upstream process group, retire the runtime entry, and only then release its
concurrency slot so queued calls run on a fresh process. Other already-running calls on the retired
entry fail without automatic retry.

#### Scenario: Local timeout kills late side effects

- **WHEN** a local tool exceeds its timeout and would write a marker after the deadline
- **THEN** the timeout error is returned, the process is terminated, the marker is never written,
  and a queued call succeeds on a replacement process

### Requirement: Remote timeout reports unknown outcome

When a remote HTTP operation exceeds its timeout, the daemon MUST abort the client request and
return an error stating that the remote operation may still be running; the daemon MUST NOT claim
the remote operation stopped.

#### Scenario: Remote timeout message is explicit

- **WHEN** an HTTP tool call exceeds its timeout
- **THEN** the error contains `MCP_TIMEOUT` semantics and states that the remote operation may
  still be running

### Requirement: Timed-out calls are not retried

The daemon and shims MUST NOT automatically retry a call that failed with a timeout error.

#### Scenario: Timeout does not duplicate side effects

- **WHEN** a tool call times out
- **THEN** the daemon reports the timeout without sending a second upstream call for the same
  request

### Requirement: Failure and park state is daemon-scoped

Consecutive failure counts and `parkedUntil` MUST live in a daemon-level registry keyed by server
name and config hash, independent of runtime-entry retirement or idle removal. Tool call execution
failures and shared-init failures that a tool call depends on (including the initiator) increment
the count; queued, busy, parked, config, and cold-list-only failures do not. Success clears both;
config-hash change uses a new key; daemon restart resets the registry.

#### Scenario: Repeated local timeouts can park

- **WHEN** a server with `parkAfterFailures: 2` times out twice, retiring its entry each time
- **THEN** the second timeout parks the server until `parkedRetryMs` elapses

#### Scenario: Queued success clears parked state

- **WHEN** a timed-out call reaches the park threshold and a queued call then succeeds
- **THEN** the next call is allowed because the success cleared the failure count and parked state

#### Scenario: Parked server rejects calls fast

- **WHEN** a server is parked and a client calls it before the park deadline
- **THEN** the daemon rejects the call with `MCP_PARKED` without starting or contacting the
  upstream and without incrementing failures

### Requirement: Tool results are sanitized of Unicode tag characters

The daemon SHALL remove Unicode tag characters (`U+E0000` through `U+E007F`) from every string
value and object key in a successful `tools/call` result before returning it. A server config
MAY set `sanitizeResults: false` to return the upstream result unchanged.

#### Scenario: Tag characters are stripped by default

- **WHEN** an upstream tool returns text containing Unicode tag characters and `sanitizeResults`
  is not configured
- **THEN** the daemon returns the text without those characters

#### Scenario: Sanitization can be disabled

- **WHEN** the server config sets `sanitizeResults: false`
- **THEN** the tool result text keeps its Unicode tag characters

### Requirement: Entries retire after a configured maximum lifetime

A server config MAY set `maxLifetimeMs` (default `0`, disabled). When set, an entry SHALL
retire after that age once its in-flight calls and initialization finish, and the next call
SHALL start a fresh entry.

#### Scenario: Idle entry retires at maxLifetimeMs

- **WHEN** an entry reaches `maxLifetimeMs` with no calls in flight
- **THEN** the daemon stops the upstream and reports the server as not loaded

#### Scenario: Next call starts a fresh process

- **WHEN** a call runs after the previous entry retired at its lifetime
- **THEN** a new upstream process starts and serves the call

### Requirement: Retryable transport failures retry once with backoff

A server config MAY set `maxRetries` (default `1`) and `retryBackoffMs` (default `200`).
Transport failures marked retryable that occur before request delivery, such as local process
spawn errors, SHALL retry up to `maxRetries` times against the normal failure accounting with
exponential backoff. Timeouts, remote HTTP failures, and upstream JSON-RPC errors MUST NOT be
retried because a side-effecting call may already have run.

#### Scenario: Spawn failure retries

- **WHEN** a local upstream command fails to spawn and `maxRetries` is `2`
- **THEN** the daemon makes the initial attempt plus two retries before returning
  `MCP_TRANSPORT`

#### Scenario: Remote failure is not retried

- **WHEN** a remote upstream HTTP request fails
- **THEN** the daemon returns the error without another attempt
