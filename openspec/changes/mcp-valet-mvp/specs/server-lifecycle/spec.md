# Spec Delta

## Purpose

Manage upstream MCP server lifecycle lazily and safely across clients, including shared reuse, idle shutdown, concurrency queues, timeouts, process replacement, and failure parking.

## ADDED Requirements

### Requirement: Servers start lazily on tool calls
The daemon MUST NOT start a local stdio server or open a remote connection solely because a shim initialized or listed cached tools; it MUST start or connect on the first tool call that needs the upstream.

#### Scenario: First call starts upstream
- **WHEN** a client invokes a tool whose upstream is not running and no process is alive
- **THEN** the daemon starts or connects to the upstream, initializes MCP, and performs the tool call

### Requirement: Idle servers stop automatically
A running upstream MUST stop after its configured idle timeout with no in-flight operations, and an in-flight operation MUST delay idle shutdown until it finishes.

#### Scenario: Idle timeout stops server
- **WHEN** no operations run for the configured idle timeout
- **THEN** the daemon closes the upstream process or connection and removes its runtime entry

#### Scenario: In-flight call blocks idle stop
- **WHEN** the idle timer fires while an operation is in flight
- **THEN** the daemon reschedules idle checking and does not close the upstream mid-call

### Requirement: One runtime entry serves matching clients
Clients using the same server name and config hash MUST share one daemon runtime entry, one concurrency semaphore, and one per-server lock.

#### Scenario: Two clients share one process
- **WHEN** two shims on the same daemon call tools from the same configured server
- **THEN** only one upstream process is started for that server and config hash

### Requirement: Operation timeout excludes queue wait
The operation deadline MUST start only after the semaphore and per-server lock are acquired; waiting for queue capacity or another call MUST NOT consume the caller's timeout.

#### Scenario: Queued call does not inherit slow call clock
- **WHEN** call A runs slowly and call B with a shorter timeout queues behind it
- **THEN** call B times out only if its own execution exceeds its timeout after A finishes

### Requirement: Timed-out local server is terminated before lock release
When a local stdio operation exceeds its timeout, the daemon MUST abort the client operation, terminate the upstream process group, retire the runtime entry, and only then release the per-server lock so queued calls run on a fresh process.

#### Scenario: Local timeout kills late side effects
- **WHEN** a local tool exceeds its timeout and would write a marker after the deadline
- **THEN** the timeout error is returned, the process is terminated, the marker is never written, and a queued call succeeds on a replacement process

### Requirement: Remote timeout reports unknown outcome
When a remote HTTP operation exceeds its timeout, the daemon MUST abort the client request and return an error stating that the remote operation may still be running; the daemon MUST NOT claim the remote operation stopped.

#### Scenario: Remote timeout message is explicit
- **WHEN** an HTTP tool call exceeds its timeout
- **THEN** the error contains `MCP_TIMEOUT` semantics and states that the remote operation may still be running

### Requirement: Timed-out calls are not retried
The daemon and plugin shims MUST NOT automatically retry a call that failed with a timeout error.

#### Scenario: Timeout does not duplicate side effects
- **WHEN** a tool call times out
- **THEN** the daemon reports the timeout without sending a second upstream call for the same request

### Requirement: Failures park only running-call failures
Only failures of calls that actually executed on the upstream MAY increment the server's consecutive failure count toward parking; queued, busy, or parked rejections MUST NOT increment it, and a successful call MUST clear the failure count and parked state.

#### Scenario: Queued success clears parked state
- **WHEN** a timed-out call reaches the park threshold and a queued call then succeeds
- **THEN** the next call is allowed because the success cleared the failure count and parked state

#### Scenario: Parked server rejects calls fast
- **WHEN** a server is parked and a client calls it before the park deadline
- **THEN** the daemon rejects the call without starting or contacting the upstream
