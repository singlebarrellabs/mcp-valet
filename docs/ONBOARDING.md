# Client onboarding

Adapters perform file reads only; scanning/dry-run/planning/status/doctor never
spawn, connect to, or fetch discovered upstreams.

## Adapters

- OpenCode (`opencode`): entries under `mcp.servers`, with legacy flat `mcp`
  entries read and rewritten in place; files are project
  `opencode.json`/`.jsonc`, `~/.config/opencode/opencode.json`/`.jsonc`, and
  `OPENCODE_CONFIG` if set; entry mapping accepts local `command` array or
  string+`args`, `environment`/`env`, `cwd`, `enabled`, and remote `url`,
  `headers`. OpenCode enables OAuth for remote entries unless `oauth` is
  `false`; vanilla remote entries without `oauth: false` import `oauth: {}`,
  and an `oauth` object imports `client_id`, `client_secret`, `scope`,
  `callback_port`, `redirect_uri`, and `auth_server_metadata_url` (camelCase
  aliases accepted), keeping `{env:NAME}` placeholders and warning on unknown
  fields. Other adapters treat OAuth remote entries as unsupported. Client
  OAuth tokens are never imported; run `mcp-valet auth <server>` after adoption.
- Claude Code (`claude-code`): top-level `mcpServers`; files are project
  `.mcp.json` and home `~/.claude.json`; entry mapping accepts `command` string
  plus `args` array, `env`, `cwd`, and remote `url`, `headers`.
- Cursor (`cursor`): top-level `mcpServers`; files are project
  `.cursor/mcp.json` and home `~/.cursor/mcp.json`; entry mapping accepts
  `command` plus `args`, `env`, `cwd`, and remote `url`, `headers`.
- VS Code / GitHub Copilot (`vscode`): top-level `servers`; file is project
  `.vscode/mcp.json`; entry mapping accepts `type:"stdio"` `command`+`args`,
  `env`, `cwd`, and `type:"http"` `url`, `headers`; `sse` is unsupported and
  unchanged.

## Validation and rewriting rules

- Entry keys failing canonical server-name validation are reported as invalid
  and left unchanged without aborting valid entries in the same file.
- Disabled entries are stored with `enabled:false`, rewritten to scoped shims
  preserving disabled state, and never started until enabled.
- Placeholder translation maps `{env:NAME}` and `${NAME}` to canonical
  `{env:NAME}`; unsupported syntax such as `${NAME:-default}` or `$NAME` is
  reported and left unexpanded.
- A scoped stub is recognized only when its command is exactly
  `["mcp-valet","shim","<server>"]` and `<server>` equals the entry key.
  Rerunning adopt reports stubs as already adopted with no writes. Mismatched,
  cyclic, or absolute-path `mcp-valet shim` references are reported invalid,
  left unchanged, and never imported. Unsupported SSE and non-OpenCode OAuth
  remote entries are reported and untouched.

## Adopt and sync workflow

1. `mcp-valet adopt --client opencode --dry-run` reports every server, planned
   file rewrite, and exact changes without writing.
2. `mcp-valet adopt --client opencode` acquires `stateDir/onboarding.lock`
   (`0600`, owner PID/process-start), revalidates under the lock, and rejects a
   live owner with retryable `MCP_ONBOARDING_BUSY`.
3. All modified targets are validated before writes: symlinks resolve to their
   regular target and stay symlinks; non-regular targets, unresolvable links,
   and modified regular targets with link count > 1 (hardlinks) abort before
   any write.
4. Existing canonical/client files are backed up under `stateDir/backups/`
   (`0700` dir, `0600` files,
   `<basename>.<target-hash8>.<UTC timestamp>.<counter>.bak`, exclusive create,
   latest 10 per resolved target retained, pruned only after success).
5. `write-journal.json` records transaction id, owner, resolved targets,
   backups, prior-existence flags, temp paths, and pending/renamed phases. Temp
   files are `0600` in target directories; canonical config is renamed first,
   then client files in sorted path order, updating the journal after each.
6. Detected write failure rolls back existing targets from backups and removes
   newly created targets (for example a canonical config that did not exist).
   After a crash, the next adopt/sync verifies the journal owner is dead and
   rolls forward from recorded temp/backup state when valid, otherwise refuses
   with manual recovery paths. `doctor` reports an interrupted journal and
   live/stale lock owner state.
7. `mcp-valet sync [--dry-run]` ignores stubs, imports/rewrites new entries,
   dedupes identical definitions, and aborts conflicts before writes. Same-name
   different definitions are `MCP_CONFLICT`.

Client entries are rewritten in place preserving entry key, unrelated
top-level fields, and enabled/disabled state. Rewriting a JSONC client file
normalizes its formatting and drops comments. Remote entries become scoped
local shims while canonical config keeps URL/headers. Adopted definitions are
self-contained in canonical config, so deleting or moving the source client
config does not prevent the daemon from starting the server.
