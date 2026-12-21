# daemon-control Specification

## Purpose

Provide a secure, automatically started singleton daemon that coordinates all mcp-valet clients for
Model Context Protocol (MCP) servers and exposes operational status and control commands.

## Requirements

### Requirement: First shim auto-starts the daemon

When a shim cannot connect to the daemon socket, it MUST acquire a transient launch lock, start a
detached daemon that acquires the lifetime daemon lock, wait up to a bounded timeout for the
socket, and retry or report `MCP_DAEMON_UNAVAILABLE` if the winner never listens.

#### Scenario: Shim starts missing daemon

- **WHEN** a client starts a shim and no daemon socket exists
- **THEN** one daemon process starts with working directory `<stateDir>`, the shim connects, and
  subsequent shims reuse that daemon

#### Scenario: Concurrent shims start one daemon

- **WHEN** several shims attempt to launch the daemon at the same time
- **THEN** exactly one daemon serves all shims and losing shims wait for and connect to it rather
  than exiting immediately

#### Scenario: Launch timeout is explicit

- **WHEN** the lock winner exits or fails before opening the socket
- **THEN** a waiting shim retries once and then returns `MCP_DAEMON_UNAVAILABLE`

### Requirement: Daemon files use private permissions

The daemon MUST create its config/state directories with mode `0700`, MUST create socket, lock,
PID, catalog, log, canonical config, and backup files with mode `0600`, and MUST apply a
restrictive umask before binding the socket so the socket is never reachable with broader
permissions. Creation MUST fail closed if the permissions cannot be established.

#### Scenario: Private runtime files are created

- **WHEN** the daemon starts on a fresh state directory
- **THEN** the socket, lock, PID, and log are owned by the user with `0600` and parent directories
  are `0700`

#### Scenario: Permission setup failure refuses start

- **WHEN** the daemon cannot establish private directory or socket permissions
- **THEN** it exits with an error and accepts no client request

### Requirement: Same-UID socket callers control the daemon

The daemon MUST bind only a Unix-domain socket with no network listener and MUST treat any process
that can connect to the `0600` socket as the same user trusted to call all daemon operations,
including `callTool`, `stop`, and `shutdown`.

#### Scenario: No TCP listener is opened

- **WHEN** the daemon starts
- **THEN** its only listening endpoint is the private Unix-domain socket

### Requirement: One daemon per state directory across versions

The daemon MUST hold a single state-directory lock independent of protocol version. A new-version
client MUST detect an older live daemon through the recorded PID/socket state, request graceful
shutdown where supported or terminate only that recorded same-user daemon after identity checks,
wait for exit, and then start the current daemon.

#### Scenario: Older daemon is replaced safely

- **WHEN** a client of the current version finds a live daemon from an older protocol version in
  the same state directory
- **THEN** it shuts down that recorded daemon, waits for its socket and upstreams to close, starts
  the current daemon, and never sends requests to the old protocol

### Requirement: Idle daemon exits after clients and entries

The daemon MUST exit after a configurable idle interval when no client connections remain and no
upstream runtime entries remain, removing its socket, PID, lock, and daemon metadata files.

#### Scenario: Idle daemon exits

- **WHEN** the last shim disconnects and all upstream entries have stopped
- **THEN** the daemon exits and removes its runtime files

### Requirement: Crash cleanup removes orphaned upstreams

The daemon MUST record owned upstream process groups in private runtime metadata. On startup, if
recorded entries belong to a dead daemon, the daemon MUST verify recorded PID/start/command
identity before sending SIGTERM/SIGKILL to those process groups and MUST log and skip entries that
cannot be verified.

#### Scenario: Orphaned upstream is cleaned after daemon crash

- **WHEN** the daemon dies while a recorded upstream child is still alive
- **THEN** the next daemon startup verifies the child identity, terminates its process group,
  removes the stale metadata, and starts cleanly

### Requirement: Operational commands report daemon and server state

The CLI MUST provide `status` and `doctor` commands reporting daemon PID/socket/protocol, each
configured server's type, cache freshness and tool count, loaded/running state, in-flight calls,
last error, failure count, park state, and gateway collision issues; `doctor` MUST also flag
config, permission, socket, and cache-hash problems.

#### Scenario: Status reports cached idle server

- **WHEN** a server has a fresh tool cache but no running process
- **THEN** status reports cached tool count, catalog freshness, and loaded as false

#### Scenario: Doctor reports insecure permissions

- **WHEN** the socket or state directory has broader permissions than required
- **THEN** `doctor` reports the insecure path and mode

### Requirement: Refresh, stop, and shutdown control runtime state

`mcp-valet refresh [server]` MUST invalidate catalog cache, `mcp-valet stop [server]` MUST stop
matching runtime entries without deleting server config, and `mcp-valet shutdown` MUST stop all
entries and shut down the daemon.

#### Scenario: Stop leaves config intact

- **WHEN** the user runs `mcp-valet stop google`
- **THEN** the google runtime entry stops, its config remains in the canonical config, and a later
  call can start it again
