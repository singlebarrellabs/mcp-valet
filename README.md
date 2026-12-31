# mcp-valet

Cross-client lazy Model Context Protocol (MCP) gateway with a shared daemon
and stdio shim.

Status: 0.x. Released under the MIT license.

## Prerequisites and install

Requires Node.js 22 or newer.

`mcp-valet` is a command-line tool that client configurations invoke directly
as `mcp-valet`, so install it globally:

```sh
npm install -g mcp-valet
```

Confirm the install with `mcp-valet --version`.

## Quick start

Save this minimal config as `~/.config/mcp-valet/config.jsonc` (mode `0600`):

```jsonc config-example
{
  "servers": {
    "everything": {
      "command": ["npx", "--prefer-offline", "-y", "@modelcontextprotocol/server-everything@latest"]
    },
    "memory": {
      "command": ["npx", "--prefer-offline", "-y", "@modelcontextprotocol/server-memory@latest"]
    }
  }
}
```

The example upstreams are the
[`@modelcontextprotocol/server-everything`](https://www.npmjs.com/package/@modelcontextprotocol/server-everything)
and
[`@modelcontextprotocol/server-memory`](https://www.npmjs.com/package/@modelcontextprotocol/server-memory)
packages; both require Node.js 24 or newer. The commands use the
`npx --prefer-offline -y <package>@latest` form: `npx` resolves `@latest` from
the local npm cache and skips the staleness check, and a package missing from
the cache is still fetched from the registry.

Run the gateway shim:

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"ping"}' | mcp-valet shim
```

Success prints `{"jsonrpc":"2.0","id":1,"result":{}}`. The same shim with
`initialize` returns `serverInfo.name` `mcp-valet`; `tools/list` starts the
daemon and configured upstreams on first use and exposes each tool as
`<server>__<tool>` (for example `everything__echo`, the `echo` tool listed in
the [server-everything features](https://github.com/modelcontextprotocol/servers/blob/main/src/everything/docs/features.md#tools)).

Point an MCP client at the gateway shim:

```json
{
  "mcpServers": {
    "mcp-valet": {
      "command": "mcp-valet",
      "args": ["shim"]
    }
  }
}
```

OpenCode uses `mcp.servers`; VS Code uses `servers` with `"type": "stdio"`.
Existing client entries can be adopted behind scoped shims instead; see
[Client onboarding](#client-onboarding).

## Capabilities

- Gateway shim (`mcp-valet shim`): exposes every enabled configured server's
  tools as `<server>__<tool>`. Tool calls run with each upstream server's
  permissions and side effects.
- Scoped shim (`mcp-valet shim <server>`): exposes one server's native tool
  names unchanged.
- Shared daemon (`mcp-valet daemon`, auto-started by shims): owns upstream
  processes and connections, starts them on demand, caches tool catalogs by
  config hash, and stops idle entries.
- Remote servers: Streamable HTTP and legacy HTTP event-stream transports,
  with OAuth login through `mcp-valet auth <server>`.
- Client onboarding: `mcp-valet adopt --client <name>` rewrites existing
  OpenCode, Claude Code, Cursor, or VS Code entries behind scoped shims and
  writes the canonical config (with backups); `mcp-valet sync` imports new
  client entries. Preview changes with `--dry-run`.
- Inspection: `mcp-valet status`, `mcp-valet doctor`, `mcp-valet refresh
  [server]`, `mcp-valet stop [server]`, and `mcp-valet shutdown`.

## Client onboarding

Rewrite existing client entries behind scoped shims:

```sh
mcp-valet adopt --client opencode --dry-run
mcp-valet adopt --client opencode
```

`sync` imports client entries added later. Adapters read client files; they
never start or connect to discovered upstreams. Rewriting a JSON-with-comments
client file normalizes its formatting and drops comments. See
[docs/ONBOARDING.md](docs/ONBOARDING.md) for files, adapter mappings, and
backup/rollback behavior.

## Configuration and environment

Config defaults to `~/.config/mcp-valet/config.jsonc`; a missing file means
`{ "servers": {} }`. Server entries are local (`command`) or remote (`url`).
See [docs/CONFIG.md](docs/CONFIG.md) for every field, default, path-resolution
rule, and cache detail.

Environment variables:

- `MCP_VALET_CONFIG`: canonical config path.
- `MCP_VALET_STATE_DIR`: private state directory (default
  `~/.local/state/mcp-valet`).
- `MCP_VALET_SOCKET`: daemon socket path (default `<stateDir>/valet-v1.sock`).

Expanded `{env:NAME}` values in local `env` and remote `headers`/`oauth` are
redacted from daemon logs, status/doctor output, and errors. Environment
changes require `mcp-valet shutdown` so the next daemon inherits them.

## Security

- The daemon binds only a private Unix-domain socket (`0600` inside a `0700`
  state directory). Any same-user process that can connect is trusted to call
  all daemon operations, including tool calls, stop, and shutdown. There is no
  network listener.
- Configure only trusted upstream servers. Server instructions are untrusted
  provider text; the shim labels and JSON-escapes them, but a configured
  server can still attempt prompt injection.
- Remote OAuth state is stored under the private state directory (`0600` in
  `0700`); tokens and client secrets are never printed or logged. See
  [docs/OAUTH.md](docs/OAUTH.md).

## Deeper docs

- [docs/CONFIG.md](docs/CONFIG.md): config schema, defaults, env expansion,
  canonical hash, path resolution, state and cache locations.
- [docs/CLI.md](docs/CLI.md): command reference and status fields.
- [docs/PROTOCOL.md](docs/PROTOCOL.md): shim protocol, lifecycle, cache and
  failure semantics, error taxonomy, daemon control, security model.
- [docs/ONBOARDING.md](docs/ONBOARDING.md): client adapters and adopt/sync
  workflow.
- [docs/OAUTH.md](docs/OAUTH.md): remote OAuth flow and limits.
- [docs/TESTING.md](docs/TESTING.md): test commands and recorded client smoke
  checks.
- [docs/RELEASING.md](docs/RELEASING.md): release channels and npm trusted
  publishing setup.

## Troubleshooting

- Run `mcp-valet doctor --json` for config, mode, socket, protocol, cache-hash,
  stale runtime, journal, onboarding-lock, symlink/hardlink, and backup checks.
- Stale catalogs: `mcp-valet refresh <server>`, or fix upstream tool changes.
  Connected upstreams announcing `notifications/tools/list_changed` clear
  their own cache and notify shims.
- Parked server: inspect `status` fields `failures`, `parkedUntil`, and
  `lastError`; wait for `parkedRetryMs`, fix the upstream, or restart the
  daemon with `mcp-valet shutdown`.
- Daemon handoff failures: check `daemon.json` identity fields and remove stale
  runtime files only after verifying the recorded process is dead.
- Report issues at <https://github.com/singlebarrellabs/mcp-valet/issues>.

## Development and contributing

Requires Node.js 22 or newer. Runtime dependencies are empty; development uses
TypeScript, `@types/node`, Biome, markdownlint-cli2, and the official MCP
TypeScript SDK for interoperability fixtures.

```sh
npm ci
npm run build
npm test
npm run lint
npm run typecheck
npm run check
```

`npm test` builds `dist/` first, then runs the `node:test` suite. `npm run
check` runs typecheck, lint, and tests. Source layout and traps are in
[AGENTS.md](AGENTS.md); behavior changes update the `openspec/` specs.

Open an issue or draft pull request at
<https://github.com/singlebarrellabs/mcp-valet>.

## License

Released under the MIT license. See [LICENSE](LICENSE).
