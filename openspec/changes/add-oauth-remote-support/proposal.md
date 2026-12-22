# Proposal

## Why

OpenCode enables OAuth for remote MCP entries unless `oauth: false`, and its config carries the
OAuth client fields for servers such as QuickBooks. `mcp-valet adopt` currently reports any such
entry as unsupported and leaves it direct in the client, so OAuth-gated remote servers cannot run
behind shims, the daemon, or shared catalogs. OpenCode also has a documented bug where repeated
`mcp auth` runs re-register a dynamic client instead of reusing the stored one (anomalyco/opencode
issue 35625, checked 2026-12-22: <https://github.com/anomalyco/opencode/issues/35625>).

## What Changes

- Add an optional `oauth` object to canonical remote server config with `client_id`,
  `client_secret`, `scope`, `callback_port`, `redirect_uri`, and `auth_server_metadata_url`,
  preserving `{env:NAME}` placeholders.
- Implementation follows the Model Context Protocol (MCP) OAuth 2.1 client flow:
  Protected Resource Metadata discovery from the 401 challenge or well-known fallbacks,
  authorization server metadata discovery (OAuth 2.0 Authorization Server Metadata and OpenID
  Connect Discovery), pre-registered or Dynamic Client Registration (RFC 7591) clients,
  Proof Key for Code Exchange (PKCE) S256, `state`, RFC 8707 `resource` indicator, RFC 9207
  `iss` validation, loopback callback, and token exchange.
- Add `mcp-valet auth <server>` and `mcp-valet logout <server>`. Tokens and dynamic client
  registration live in per-server private state files (`0600` in a `0700` directory), never in
  config, client files, or logs, and are bound to the server URL and OAuth config.
- Have the HTTP upstream send `Authorization: Bearer` from stored tokens, refresh before expiry
  or once on HTTP 401, and return an explicit `MCP_AUTH_REQUIRED` error naming `mcp-valet auth
  <server>` when authentication is missing or refresh fails.
- Map OpenCode remote OAuth entries in onboarding: an `oauth` object imports the supported
  fields; an absent `oauth` means OAuth enabled with defaults; `oauth: false` keeps the existing
  header-only remote mapping. Existing OpenCode tokens are not imported.
- Document configuration, the login flow, security limits, and deferred OAuth features.
- Client ID Metadata Documents, token revocation, step-up scope re-authorization, OAuth remote
  adoption for Claude Code, Cursor, and VS Code, legacy SSE transport, and importing another
  client's tokens remain deferred.

## Capabilities

### New Capabilities

- `remote-oauth`: OAuth-gated remote upstream configuration, discovery, login, private token
  storage, refresh, and authenticated HTTP requests.

### Modified Capabilities

- `client-onboarding`: OpenCode remote entries that use OAuth are adopted with their OAuth config
  instead of reported unsupported.

## Impact

- `mcp-valet` source, tests, and README.
- Live OpenCode entries like `huggingface` and `quickbooks` become adoptable; each needs one
  `mcp-valet auth <server>` run after adoption.
- Canonical config gains an optional `oauth` field on remote servers; existing remote and local
  configs are unchanged.
