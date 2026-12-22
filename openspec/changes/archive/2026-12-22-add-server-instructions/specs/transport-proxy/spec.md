# Spec Delta

## Purpose

Expose configured Model Context Protocol (MCP) tools to coding tools through a standard
input/output (stdio) MCP shim
backed by the valet daemon, using cached catalogs and generic upstream forwarding instead of
vendor-specific server lists.

## ADDED Requirements

### Requirement: Daemon caches bounded upstream server instructions

The daemon MUST store a non-empty upstream `initialize` `instructions` string of at most 32
kibibytes (KiB) in
the server's catalog entry alongside cached tools, keyed by the normalized config hash. Oversized
or whitespace-only instructions MUST NOT be stored.

#### Scenario: Cold-cache list captures instructions

- **WHEN** a cold-cache `tools/list` starts an upstream whose `initialize` result contains
  non-empty `instructions` of at most 32 KiB
- **THEN** the daemon stores that string in the server's catalog entry with the cached tools

#### Scenario: Missing, whitespace-only, or oversized instructions are not stored

- **WHEN** an upstream `initialize` result omits `instructions`, provides whitespace only, or
  exceeds 32 KiB
- **THEN** the catalog entry carries no `instructions` field

### Requirement: Shim initialization answers labeled cached instructions

Shim initialization MUST include cached `instructions` for enabled servers whose cached config hash
matches, without starting the daemon or an upstream. The result MUST label the payload as untrusted
provider text and encode it as a JavaScript Object Notation (JSON) object mapping server name to
instructions text.

#### Scenario: Cached instructions answer later initialization

- **WHEN** a scoped shim initializes with an enabled server and a matching catalog entry carrying
  instructions
- **THEN** the shim `initialize` result includes `instructions` with a provider-text label and a
  JSON object whose key is the server name and value equals the cached string, without starting the
  daemon or upstream

#### Scenario: Gateway joins enabled servers in name order

- **WHEN** a gateway shim initializes with multiple enabled matching servers carrying cached
  instructions
- **THEN** scoped mode returns its server only and gateway mode returns a JSON object whose keys
  are the enabled server names in sorted order with values equal to each cached string

#### Scenario: Gateway preserves attribution

- **WHEN** one server's instructions contain text resembling another server's heading or name
- **THEN** the JSON string escaping keeps the text inside that server's value and the JSON object
  carries only actual configured server names

### Requirement: Shim instructions honor size and lifecycle gates

Rendered instructions exceeding 64 KiB MUST be omitted. Instructions MUST also be omitted when the
catalog entry is missing, stale, disabled, lacks instructions, exceeds the 32 KiB per-server cap,
or is invalidated by refresh, config hash change, or a stdio upstream `tools/list_changed`
notification.

#### Scenario: Stale, refreshed, or disabled instructions are omitted

- **WHEN** the server config hash changes, the catalog entry is refreshed or disabled, or a stdio
  upstream `tools/list_changed` notification invalidates the entry
- **THEN** shim initialization omits `instructions` until a cold-cache `tools/list` repopulates the
  catalog

#### Scenario: Gateway omits instructions above the total limit

- **WHEN** the rendered gateway instructions payload exceeds 64 KiB
- **THEN** `instructions` is omitted
