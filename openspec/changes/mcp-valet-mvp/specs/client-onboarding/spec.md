# Spec Delta

## Purpose

Discover MCP server definitions from existing coding-tool configurations and adopt or sync them into mcp-valet without requiring users to maintain a separate list of supported server names.

## ADDED Requirements

### Requirement: Generic MCP server discovery
Client onboarding MUST scan supported client configurations and accept every MCP entry that defines a local command or remote URL, without a hardcoded allowlist of server names or vendors.

#### Scenario: Unknown server is discovered
- **WHEN** a client config contains a previously unseen server named `custom-tool` with a `command` array
- **THEN** adopt includes `custom-tool` with its command, environment, and working directory in the imported definitions

### Requirement: Dry-run adoption reports exact changes
`mcp-valet adopt --client <name> --dry-run` MUST report every detected server, every file to be changed, and the exact shim rewrite or removal without modifying client files or valet config.

#### Scenario: Dry-run leaves files untouched
- **WHEN** the user runs adopt with `--dry-run`
- **THEN** the report lists planned changes and no client config or valet config file is written

### Requirement: Adoption backs up and preserves unrelated config
When applying adoption, `mcp-valet` MUST create a timestamped backup of each modified client config file before writing, MUST preserve unrelated settings, and MUST replace only the adopted MCP entries with valet shim entries or remove duplicated source entries as reported.

#### Scenario: Adoption modifies only MCP entries
- **WHEN** adoption rewrites a client config containing theme, model, and MCP settings
- **THEN** a backup exists, non-MCP settings remain unchanged, and adopted MCP entries point at `mcp-valet shim`

### Requirement: Sync discovers newly added servers
`mcp-valet sync` MUST re-scan configured client sources, import definitions not yet present in the canonical valet config, and leave existing matching definitions unchanged.

#### Scenario: New client server is synced
- **WHEN** a server is added to a supported client config after initial adoption and sync runs
- **THEN** the new server is imported into the valet config and reported as added

### Requirement: Source definitions remain inspectable
Adopted server definitions MUST be stored in the canonical valet config with enough normalized transport, command or URL, environment, headers, and working directory information to run without rereading the client config.

#### Scenario: Client config is unavailable at runtime
- **WHEN** the client config file is moved or unreadable after adoption
- **THEN** the daemon can still start the adopted server from the canonical valet config
