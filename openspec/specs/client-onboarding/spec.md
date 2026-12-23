# client-onboarding Specification

## Purpose

Discover Model Context Protocol (MCP) server definitions from existing coding-tool configurations
and adopt or sync them into mcp-valet without requiring users to maintain a separate list of
supported server names.

## Requirements

### Requirement: Generic MCP server discovery

Client onboarding MUST scan supported client configurations and accept every MCP entry that
defines a local command or remote URL, without a hardcoded allowlist of server names or vendors.
Entries whose key is not a valid canonical server name and entries using unsupported transports
MUST be reported and left unchanged.

#### Scenario: Unknown server is discovered

- **WHEN** a client config contains a previously unseen server named `custom-tool` with a
  `command` array
- **THEN** adopt includes `custom-tool` with its command, environment, and working directory in
  the imported definitions

#### Scenario: Unsupported transport is skipped

- **WHEN** a client entry uses a transport not supported by the current scope
- **THEN** adopt reports it as unsupported, does not rewrite that entry, and leaves it untouched

#### Scenario: Invalid entry key is reported and untouched

- **WHEN** a mixed client file contains `valid-name` and `my.server` entries
- **THEN** adopt imports and rewrites `valid-name`, reports `my.server` as an invalid canonical
  name, and leaves `my.server` unchanged

#### Scenario: Disabled entry is preserved

- **WHEN** a client entry is disabled and has a valid name
- **THEN** adopt stores it with `enabled: false`, rewrites it to a scoped shim preserving disabled
  state, and never starts it while disabled

### Requirement: Discovery never executes or connects

Scanning, dry-run, adopt planning, sync planning, status, and doctor MUST perform file reads only
and MUST NOT spawn, connect to, or fetch any discovered upstream.

#### Scenario: Dry-run performs no upstream access

- **WHEN** dry-run scans a config whose server command would touch a marker file on startup
- **THEN** the report is produced and the marker file is never created

### Requirement: Dry-run adoption reports exact changes

`mcp-valet adopt --client <name> --dry-run` MUST report every detected server, every file to be
changed, and the exact shim rewrite or removal without modifying client files or valet config.

#### Scenario: Dry-run leaves files untouched

- **WHEN** the user runs adopt with `--dry-run`
- **THEN** the report lists planned changes and no client config or valet config file is written

### Requirement: Adoption rewrites each entry to a scoped shim

Adoption MUST replace each adopted client entry with a local stdio entry whose command is
`mcp-valet shim <server>`, preserving entry key and enabled/disabled state, and store the original
definition in canonical config; remote entries become the same scoped local shim.

#### Scenario: Adopted entry keeps its name and enabled state

- **WHEN** adoption imports an enabled server named `google` from a client config
- **THEN** the same `google` entry remains in that file with a local command
  `mcp-valet shim google` and its enabled state unchanged

### Requirement: Scoped shim stubs require matching server

Adopt and sync MUST treat an entry as a valet stub only when its command is exactly
`["mcp-valet","shim","<server>"]` and `<server>` equals the entry key. Rerunning adopt MUST report
stubs as already adopted with no writes; mismatched `mcp-valet shim` entries MUST be rejected as
invalid shim references and left unchanged, never imported into canonical config.

#### Scenario: Adopt rerun is idempotent

- **WHEN** adopt runs again on a client file whose entries were already rewritten to scoped shims
- **THEN** it reports them as already adopted and writes no files

#### Scenario: Mismatched or cyclic shim entries are rejected

- **WHEN** a client file has `alpha: ["mcp-valet","shim","beta"]` and
  `beta: ["mcp-valet","shim","alpha"]`
- **THEN** adopt reports both as invalid shim references, leaves them unchanged, imports neither,
  and no child shim is spawned

### Requirement: Adopting transactions are serialized

Adopt and sync MUST acquire a private onboarding lock before reading or planning, hold it through
commit or recovery, and revalidate inputs under the lock. A live lock owner MUST cause abort before
writes with retryable `MCP_ONBOARDING_BUSY`; stale-journal recovery MUST run only after verifying
the lock owner is dead.

#### Scenario: Concurrent transaction fails cleanly

- **WHEN** two adopt or sync processes add different servers at the same time
- **THEN** one holds the lock and commits while the other aborts before writes with
  `MCP_ONBOARDING_BUSY`, leaving no lost canonical definitions or stub missing from canonical
  config

### Requirement: Adoption writes are private and journaled

Applying adoption or sync MUST create private backups of modified existing files before writing,
MUST write a private transaction journal before writes, MUST record prior target existence, MUST
rename canonical config before client files, and MUST keep the latest 10 backup sets per target.
Detected failure MUST restore existing targets from backups and remove newly created targets
without backups.

#### Scenario: Adoption modifies only MCP entries

- **WHEN** adoption rewrites a client config containing theme, model, and MCP settings
- **THEN** backups exist, non-MCP settings remain unchanged, and adopted MCP entries point at
  `mcp-valet shim`

#### Scenario: Backup failure aborts before writes

- **WHEN** creating any required backup fails
- **THEN** no client or canonical config file is modified and the command reports the failed backup
  path

#### Scenario: Rollback removes newly created canonical config

- **WHEN** canonical config did not exist before adoption and a later client rename fails
- **THEN** rollback removes the newly created canonical file and leaves no partial stub committed

#### Scenario: Crash between canonical and client writes recovers

- **WHEN** the process stops after canonical config rename but before all client renames
- **THEN** the journal remains and the next adopt or sync rolls forward or reports exact manual
  recovery paths without leaving a stub missing from canonical config

#### Scenario: Old backups are pruned after success

- **WHEN** more than 10 successful backup sets exist for one resolved target and a new transaction
  succeeds
- **THEN** older sets beyond the latest 10 are removed while active journal backups are retained

### Requirement: Adoption preserves symlinks and rejects hardlinks

Adoption and sync MUST resolve a symlinked config path to its regular target, keep the symlink in
place, and update the target. Non-regular targets, unresolvable links, or regular targets with
hardlink count greater than 1 MUST be rejected and reported before any writes.

#### Scenario: Symlinked client config stays a symlink

- **WHEN** the client config path is a symlink to a regular target file
- **THEN** adoption updates the target file, preserves the symlink, and records the resolved target
  backup

#### Scenario: Hardlinked config is rejected

- **WHEN** a modified config target has link count greater than 1
- **THEN** adoption reports the target path and aborts before writing any file

### Requirement: Source definitions preserve unexpanded placeholders

Adopted canonical definitions MUST store normalized transport, command or URL, environment,
headers, and working directory without expanding daemon environment values. First-wave adapters
MUST translate `{env:NAME}` and `${NAME}` placeholders to canonical `{env:NAME}` and report
unsupported placeholder syntax rather than expanding it.

#### Scenario: Client config is unavailable at runtime

- **WHEN** the client config file is moved or unreadable after adoption
- **THEN** the daemon can still start the adopted server from the canonical valet config

### Requirement: Sync ignores valet stubs and imports new servers

`mcp-valet sync` MUST ignore valet stubs, import definitions for newly added non-stub entries,
rewrite those new entries to scoped shims, and report additions. Identical existing definitions
are unchanged; same-name different content MUST be reported as a conflict and abort before writes.

#### Scenario: New client server is synced

- **WHEN** a server is added to a supported client config after adoption and sync runs
- **THEN** the new server is imported into canonical config, its client entry is rewritten to a
  scoped shim, and the addition is reported

#### Scenario: Changed definition conflicts

- **WHEN** a newly added client entry has the same name as a canonical server but different
  normalized config
- **THEN** sync reports the conflict, writes no files, and leaves canonical and client configs
  unchanged

#### Scenario: Sync rerun is idempotent

- **WHEN** sync runs again with no new client entries
- **THEN** it reports no changes and performs no writes

### Requirement: OpenCode OAuth remote entries are adopted with OAuth config

OpenCode remote entries MUST be adopted when OAuth is enabled. `oauth: false` MUST keep the
URL and header-only mapping; absent `oauth` MUST import `oauth: {}`; an `oauth` object MUST
import the supported client, scope, callback, redirect, and metadata URL fields. Adoption MUST
NOT import tokens from any client's OAuth store.

#### Scenario: OpenCode default OAuth entry is adopted

- **WHEN** an OpenCode config has a remote entry with `url` and no `oauth` field
- **THEN** adopt stores the remote definition with `oauth: {}`, rewrites the entry to the scoped
  shim, and requires `mcp-valet auth <server>` before first use

#### Scenario: OpenCode pre-registered OAuth fields are adopted

- **WHEN** an OpenCode remote entry has an `oauth` object with client ID, client secret
  placeholder, scope, callback port, and redirect URI
- **THEN** adopt stores those normalized fields unexpanded in canonical config and rewrites the
  entry to the scoped shim

#### Scenario: OAuth disabled keeps plain remote mapping

- **WHEN** an OpenCode remote entry sets `oauth: false`
- **THEN** adopt stores the remote definition without `oauth` and keeps the existing header-only
  behavior

### Requirement: OpenCode OAuth field aliases warn on unknown fields

The OpenCode adapter MUST accept the documented camelCase OAuth aliases, MUST keep `{env:NAME}`
placeholders unexpanded on client credentials, and MUST report ignored unknown OAuth fields as
warnings. Non-OpenCode adapters MUST report OAuth remote entries as unsupported and leave them
unchanged.

#### Scenario: CamelCase alias and unknown field are handled

- **WHEN** an OpenCode remote entry sets `oauth.clientId` and an unknown OAuth field
- **THEN** adopt stores the normalized `client_id` and reports a warning naming the unknown field

#### Scenario: Non-OpenCode OAuth entry stays untouched

- **WHEN** a Cursor, Claude Code, or VS Code entry sets an OAuth object
- **THEN** adopt reports it unsupported and leaves the entry unchanged
