# Command line reference

Run `mcp-valet --help` for the command list and `mcp-valet --version` for the
installed version. Human-readable output is the default; `--json` is supported
by `status`, `doctor`, `adopt`, `sync`, `auth`, and `logout`.

- `mcp-valet daemon`: run the daemon in the foreground.
- `mcp-valet shim [server]`: run a stdio MCP shim (gateway or scoped to one
  server).
- `mcp-valet status [--json]`: daemon PID/socket/protocol/version, per-server
  cache/runtime/failure/park state, gateway issues.
- `mcp-valet doctor [--json]`: config, permission, socket, protocol,
  cache-hash, stale runtime, journal, onboarding-lock, symlink/hardlink, and
  backup checks.
- `mcp-valet refresh [server]`: invalidate one or all catalog entries.
- `mcp-valet stop [server]`: stop matching runtime entries without deleting
  config.
- `mcp-valet shutdown`: stop all entries and shut down the daemon.
- `mcp-valet adopt --client <name> [--dry-run] [--json]`: adopt existing client
  MCP entries; clients: `opencode`, `claude-code`, `cursor`, `vscode`.
- `mcp-valet sync [--dry-run] [--json]`: import newly added non-stub client
  entries and report conflicts.
- `mcp-valet auth <server> [--no-browser] [--json]`: authorize an OAuth remote
  server and store its tokens; prints the authorization URL and opens the system
  browser unless `--no-browser`.
- `mcp-valet logout <server> [--json]`: remove stored OAuth tokens and
  registration for a server.

Status fields include
`daemon.{pid,socket,protocol,version,config,stateDir,catalog}`, per-server
fields `enabled`, `type`, `cachedTools`, `catalogFresh`, `loaded`,
`initialized`, `inFlight`, `lastError`, `failures`, and `parkedUntil`, and
`gatewayIssues` with affected server/tool/name/reason.

`status` and `doctor` work offline from config/catalog files when the daemon is
not running; offline doctor also reports daemon reachability and protocol match.
