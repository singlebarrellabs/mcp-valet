# Configuration

mcp-valet reads one JSON-with-comments config file. The canonical path defaults
to `~/.config/mcp-valet/config.jsonc`; override it with `MCP_VALET_CONFIG`. A
missing file means `{ "servers": {} }`.

## Example

```jsonc
{
  // Local stdio server. Relative command paths and cwd resolve against this file.
  "servers": {
    "github": {
      "command": ["npx", "-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "{env:GITHUB_TOKEN}" },
      "timeoutMs": 120000,
      "idleTimeoutMs": 300000
    },
    // Remote Streamable HTTP server. Redirects are never followed.
    "docs": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer {env:DOCS_TOKEN}" },
      "transport": "http",
      "maxConcurrent": 2
    },
    // OAuth-gated remote server; run `mcp-valet auth oauth-docs` after adding it.
    "oauth-docs": {
      "url": "https://mcp.example.com/oauth",
      "oauth": {
        "client_id": "{env:OAUTH_CLIENT_ID}",
        "client_secret": "{env:OAUTH_CLIENT_SECRET}",
        "scope": "tools:read",
        "callback_port": 19876,
        "redirect_uri": "http://127.0.0.1:19876/callback"
      }
    },
    "local-disabled": {
      "command": ["node", "server.js"],
      "enabled": false
    }
  }
}
```

## Schema and defaults

The top-level object contains only `servers`. Unknown fields are rejected with
`MCP_CONFIG`. JSONC comments and trailing commas are supported with a
string-aware scanner. Server names must match `^[A-Za-z0-9][A-Za-z0-9_-]*$`
and must not contain `__`.

Common fields, accepted on both local and remote servers:

- `enabled` (default `true`): boolean; `false` skips listing and rejects calls
  with `MCP_DISABLED`.
- `type` (default inferred): `"local"` with `command` or `"remote"` with
  `url`; mismatch or ambiguity is `MCP_CONFIG`.
- `idleTimeoutMs` (default `300000`): integer >= 0; `0` disables idle stop.
- `timeoutMs` (default `300000`): integer >= 0; `0` disables execution
  timeout; covers only the MCP request, not queue or init wait.
- `initTimeoutMs` (default `60000`): integer >= 1; watchdog for one shared
  initialization attempt.
- `maxConcurrent` (default `4`): integer >= 1.
- `maxQueued` (default `16`): integer >= 0.
- `parkAfterFailures` (default `3`): integer >= 0; `0` disables parking.
- `parkedRetryMs` (default `300000`): integer >= 0.
- `maxLifetimeMs` (default `0`, disabled): integer 0 through 2147483647; a
  running entry is retired after this age once in-flight calls finish, and the
  next call starts a fresh entry.
- `maxRetries` (default `1`): integer >= 0; retryable transport failures
  (process spawn errors that occur before an upstream starts) retry up to this
  count. Timeouts, upstream JSON-RPC errors, and remote HTTP failures are never
  retried because a side-effecting call may already have run.
- `retryBackoffMs` (default `200`): integer 0 through 2147483647; exponential
  backoff base between retries.
- `sanitizeResults` (default `true`): removes Unicode tag characters (`U+E0000`
  through `U+E007F`) from tool result strings and object keys before returning
  them.
- `toolInclude`: optional non-empty array of glob patterns (`*`, `?`); when
  set, only matching tools are listed and callable.
- `toolExclude`: optional non-empty array of glob patterns; matching tools are
  hidden and rejected unless `toolInclude` also matches the tool name.

Local server fields:

- `command`: required; non-empty string array; commands resolving to
  `mcp-valet shim` are rejected.
- `cwd`: default canonical-config directory; string path; relative paths
  resolve against the canonical config directory.
- `env`: default `{}`; string map; `environment` accepted as an alias only when
  `env` is absent; both present is `MCP_CONFIG`.

Remote server fields:

- `url`: required; absolute `http://` or `https://` URL.
- `headers`: default `{}`; string map.
- `oauth`: optional object enabling OAuth; `{}` means discover the
  authorization server and register dynamically. Fields: `client_id`,
  `client_secret` (both accept `{env:NAME}` placeholders), `scope`,
  `callback_port` (integer 1 through 65535), `redirect_uri` (loopback
  `http://127.0.0.1` or `http://localhost` URI, or an `https://` URI when
  `client_id` is also set), and `auth_server_metadata_url` (`https://` URL).
  Cannot be combined with an `Authorization` header. See
  [OAUTH.md](OAUTH.md) for the login flow.
- `transport`: default `"http"`; `"http"` is Streamable HTTP and `"sse"` is the
  legacy HTTP event-stream transport whose endpoint must share the configured
  origin.

## Environment expansion and redaction

`{env:NAME}` expansion is allowed only in local `env` values and remote
`headers` values plus `oauth.client_id` and `oauth.client_secret`, never in
`command`, `cwd`, URLs, server names, or logs. Expansion is single-pass and
non-recursive, using the daemon environment inherited at daemon start; a
missing variable returns `MCP_CONFIG` naming the variable. Change ambient
environment variables with `mcp-valet shutdown` so the next daemon inherits
them.

Expanded env/header values are tracked as secrets and replaced with
`[redacted]` in daemon logs, status/doctor output, errors, CLI output, and IPC
errors. Adoption stores unexpanded placeholders and never adopts ambient
values.

## Canonical hash

The cache key is SHA-256 of `JSON.stringify` of a normalized server object:
`type`, `command`, `cwd`, sorted `env` entries, `url`, sorted `headers`
entries, `transport`, optional `oauth` fields, then common options (`enabled`,
`idleTimeoutMs`, `timeoutMs`, `initTimeoutMs`, `maxConcurrent`, `maxQueued`,
`parkAfterFailures`, `parkedRetryMs`, `maxLifetimeMs`, `maxRetries`,
`retryBackoffMs`, `sanitizeResults`, optional `toolInclude`, optional
`toolExclude`). Defaults are materialized and placeholders stay unexpanded.
Reordering object keys does not change the hash; changing config or env lines
does.

## Path resolution

- The auto-started daemon's working directory is the state directory, never the
  first shim's working directory.
- Relative `cwd` resolves against the directory containing the canonical config
  file; absolute `cwd` is used as written; omitted `cwd` is the config
  directory.
- If `command[0]` contains a path separator, relative paths resolve against
  resolved `cwd`; bare names resolve through `PATH` from the daemon environment.
- Adoption absolutizes project-local command paths and `cwd` relative to the
  source client config directory before writing canonical config.

## State and cache locations

- Config: `~/.config/mcp-valet/config.jsonc` (`MCP_VALET_CONFIG` overrides).
- State: `~/.local/state/mcp-valet/` (`MCP_VALET_STATE_DIR` overrides).
- Socket: `<stateDir>/valet-v1.sock` (`MCP_VALET_SOCKET` overrides).
- `catalog.json` shape:
  `{version:2, servers:{name:{hash, tools, instructions?, updatedAt}}}`. It is
  written atomically (`0600` temp file plus rename) under `0700` directories.
  `instructions` is the upstream server's `initialize` instructions text when
  provided. Catalogs saved by earlier releases (`version:1`) are discarded so
  the first fresh `tools/list` recaptures tools and instructions.
