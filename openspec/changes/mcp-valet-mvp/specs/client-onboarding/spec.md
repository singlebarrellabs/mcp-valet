# Spec Delta

## Purpose

Discover Model Context Protocol (MCP) server definitions from existing coding-tool configurations and adopt or sync them into mcp-valet without requiring users to maintain a separate list of supported server names.

## ADDED Requirements

### Requirement: Generic MCP server discovery
Client onboarding MUST scan supported client configurations and accept every MCP entry that defines a local command or remote URL, without a hardcoded allowlist of server names or vendors. Entries whose key is not a valid canonical server name and entries using unsupported transports MUST be reported and left unchanged.

#### Scenario: Unknown server is discovered
- **WHEN** a client config contains a previously unseen server named `custom-tool` with a `command` array
- **THEN** adopt includes `custom-tool` with its command, environment, and working directory in the imported definitions

#### Scenario: Unsupported transport is skipped
- **WHEN** a client entry uses a transport not supported by the current scope
- **THEN** adopt reports it as unsupported, does not rewrite that entry, and leaves it untouched

#### Scenario: Invalid entry key is reported and untouched
- **WHEN** a mixed client file contains `valid-name` and `my.server` entries
- **THEN** adopt imports and rewrites `valid-name`, reports `my.server` as an invalid canonical name, and leaves `my.server` unchanged

#### Scenario: Disabled entry is preserved
- **WHEN** a client entry is disabled and has a valid name
- **THEN** adopt stores it with `enabled: false`, rewrites it to a scoped shim preserving disabled state, and never starts it while disabled

### Requirement: Discovery never executes or connects
Scanning, dry-run, adopt planning, sync planning, status, and doctor MUST perform file reads only and MUST NOT spawn, connect to, or fetch any discovered upstream.

#### Scenario: Dry-run performs no upstream access
- **WHEN** dry-run scans a config whose server command would touch a marker file on startup
- **THEN** the report is produced and the marker file is never created

### Requirement: Dry-run adoption reports exact changes
`mcp-valet adopt --client <name> --dry-run` MUST report every detected server, every file to be changed, and the exact shim rewrite or removal without modifying client files or valet config.

#### Scenario: Dry-run leaves files untouched
- **WHEN** the user runs adopt with `--dry-run`
- **THEN** the report lists planned changes and no client config or valet config file is written

### Requirement: Adoption rewrites each entry to a scoped shim
Adoption MUST replace each adopted client MCP entry with a local stdio entry whose command is `mcp-valet shim <server>`, preserving the entry key and enabled/disabled state, and MUST store the original definition in canonical config. Remote source entries are converted to the same scoped local shim form. Rerunning adopt MUST recognize existing scoped shim entries, report them as already adopted, and make no writes for them.

#### Scenario: Adopted entry keeps its name and enabled state
- **WHEN** adoption imports an enabled server named `google` from a client config
- **THEN** the same `google` entry remains in that file with a local command `mcp-valet shim google` and its enabled state unchanged

#### Scenario: Adopt rerun is idempotent
- **WHEN** adopt runs again on a client file whose entries were already rewritten to scoped shims
- **THEN** it reports them as already adopted and writes no files

### Requirement: Adoption writes are private and journaled
Applying adoption or sync MUST create private backups of modified existing files before writing, MUST write a private transaction journal before writes, MUST rename canonical config before client files, and MUST keep the latest 10 backup sets per target. A detected write failure MUST restore written files; a crash MUST be recoverable by the next adopt, sync, or doctor, or report manual rollback paths.

#### Scenario: Adoption modifies only MCP entries
- **WHEN** adoption rewrites a client config containing theme, model, and MCP settings
- **THEN** backups exist, non-MCP settings remain unchanged, and adopted MCP entries point at `mcp-valet shim`

#### Scenario: Backup failure aborts before writes
- **WHEN** creating any required backup fails
- **THEN** no client or canonical config file is modified and the command reports the failed backup path

#### Scenario: Crash between canonical and client writes recovers
- **WHEN** the process stops after canonical config rename but before all client renames
- **THEN** the journal remains and the next adopt or sync rolls forward or reports exact manual recovery paths without leaving a stub missing from canonical config

#### Scenario: Old backups are pruned after success
- **WHEN** more than 10 successful backup sets exist for one resolved target and a new transaction succeeds
- **THEN** older sets beyond the latest 10 are removed while active journal backups are retained

### Requirement: Adoption preserves symlinked configs
Adoption and sync MUST resolve a symlinked config path to its regular target, keep the symlink in place, and update the target. Non-regular targets or unresolvable links MUST be rejected and reported before any writes.

#### Scenario: Symlinked client config stays a symlink
- **WHEN** the client config path is a symlink to a regular target file
- **THEN** adoption updates the target file, preserves the symlink, and records the resolved target backup

### Requirement: Source definitions preserve unexpanded placeholders
Adopted canonical definitions MUST store normalized transport, command or URL, environment, headers, and working directory without expanding daemon environment values. First-wave adapters MUST translate `{env:NAME}` and `${NAME}` placeholders to canonical `{env:NAME}` and report unsupported placeholder syntax rather than expanding it.

#### Scenario: Client config is unavailable at runtime
- **WHEN** the client config file is moved or unreadable after adoption
- **THEN** the daemon can still start the adopted server from the canonical valet config

### Requirement: Sync ignores valet stubs and imports new servers
`mcp-valet sync` MUST ignore client entries already rewritten to `mcp-valet shim <server>`, import definitions for newly added non-stub entries, rewrite those new entries to scoped shims, and report additions. Identical existing definitions are unchanged; a same-name definition with different normalized content MUST be reported as a conflict and MUST abort before any writes.

#### Scenario: New client server is synced
- **WHEN** a server is added to a supported client config after adoption and sync runs
- **THEN** the new server is imported into canonical config, its client entry is rewritten to a scoped shim, and the addition is reported

#### Scenario: Changed definition conflicts
- **WHEN** a newly added client entry has the same name as a canonical server but different normalized config
- **THEN** sync reports the conflict, writes no files, and leaves canonical and client configs unchanged

#### Scenario: Sync rerun is idempotent
- **WHEN** sync runs again with no new client entries
- **THEN** it reports no changes and performs no writes
