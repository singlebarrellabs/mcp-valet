# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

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
