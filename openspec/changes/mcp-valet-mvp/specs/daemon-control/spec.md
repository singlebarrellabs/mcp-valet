# Spec Delta

## Purpose

Provide a secure, automatically started singleton daemon that coordinates all mcp-valet clients and exposes operational status and control commands.

## ADDED Requirements

### Requirement: First shim auto-starts the daemon
When a shim cannot connect to the daemon socket, it MUST acquire a launch lock, start a detached daemon using the same environment, wait for the socket to accept connections, and connect without requiring a system service.

#### Scenario: Shim starts missing daemon
- **WHEN** a client starts a shim and no daemon socket exists
- **THEN** one daemon process starts, the shim connects, and subsequent shims reuse that daemon

#### Scenario: Concurrent shims start one daemon
- **WHEN** several shims attempt to launch the daemon at the same time
- **THEN** the launch lock and socket check leave exactly one daemon serving all shims

### Requirement: Daemon is a singleton with a private socket
The daemon MUST use a per-user Unix socket protected with mode `0600`, a PID/lock file, and a versioned socket path or protocol handshake so a new client never reuses an incompatible older daemon.

#### Scenario: Older daemon is not reused
- **WHEN** an older process listens on the previous socket path
- **THEN** the new client launches or connects to the current versioned daemon and does not send requests to the older socket

### Requirement: Daemon exits after idle with no clients
The daemon MUST exit after a configurable idle interval when no client connections remain and no upstream runtime entries remain, removing its socket, PID, and lock files.

#### Scenario: Idle daemon exits
- **WHEN** the last shim disconnects and all upstream entries have stopped
- **THEN** the daemon exits and removes its runtime files

### Requirement: Operational commands report daemon and server state
The CLI MUST provide `status` and `doctor` commands reporting daemon PID/socket, each configured server's type, cache freshness and tool count, loaded/running state, in-flight calls, last error, failure count, and park state; `doctor` MUST also flag config or socket problems.

#### Scenario: Status reports cached idle server
- **WHEN** a server has a fresh tool cache but no running process
- **THEN** status reports cached tool count, catalog freshness, and loaded as false

### Requirement: Refresh, stop, and shutdown control runtime state
`mcp-valet refresh [server]` MUST invalidate catalog cache, `mcp-valet stop [server]` MUST stop matching runtime entries without deleting server config, and `mcp-valet shutdown` MUST stop all entries and shut down the daemon.

#### Scenario: Stop leaves config intact
- **WHEN** the user runs `mcp-valet stop google`
- **THEN** the google runtime entry stops, its config remains in the canonical config, and a later call can start it again
