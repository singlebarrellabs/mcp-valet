# Spec Delta

## Purpose

Discover Model Context Protocol (MCP) server definitions from existing coding-tool configurations
and adopt or sync them into mcp-valet without requiring users to maintain a separate list of
supported server names.

## ADDED Requirements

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
