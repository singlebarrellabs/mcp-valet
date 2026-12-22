# Design

## Context

`mcp-valet` supports remote HTTP upstreams with static headers and rewrites client entries to
scoped shims. OpenCode remote entries use OAuth unless `oauth: false`; its config supports
pre-registered `client_id`/`client_secret`/`scope`/`callback_port`/`redirect_uri` and an
`auth_server_metadata_url` override (OpenCode MCP servers documentation, "OAuth", checked
2026-12-22: <https://opencode.ai/docs/mcp-servers/>). The current MCP authorization specification
requires Protected Resource Metadata discovery, authorization server metadata discovery with
issuer validation, PKCE, and the `resource` indicator; Dynamic Client Registration is deprecated
but retained for compatibility (MCP Authorization specification `2026-07-28`, checked 2026-12-22:
<https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization>).

## Decisions

- **mcp-valet owns OAuth tokens.** Client entries become stdio shims, so the client no longer
  talks to the remote server. Tokens are stored per server in `stateDir/oauth/<server>.json`
  with mode `0600` in a `0700` directory, alongside the dynamic client registration and the
  issuer/resource they belong to. Existing client tokens are never imported; the operator runs
  `mcp-valet auth <server>` once.
- **Config shape mirrors OpenCode.** Remote config accepts an optional `oauth` object with
  `client_id`, `client_secret` (allowed in `{env:NAME}` placeholders), `scope`, `callback_port`,
  `redirect_uri`, and `auth_server_metadata_url`. `oauth: {}` means discover everything and use
  Dynamic Client Registration when needed. A static `Authorization` header conflicts with
  `oauth` and is rejected at config parse time.
- **Discovery follows the specification.** An unauthenticated MCP `initialize` POST captures a
  401 `WWW-Authenticate` `resource_metadata` URL and optional `scope`; when absent, probing uses
  the path-specific then root `/.well-known/oauth-protected-resource` URLs. Protected Resource
  Metadata must name at least one HTTPS `authorization_servers` entry. Authorization server
  metadata tries the RFC 8414 and OpenID Connect well-known URLs in the specification's order
  (or the configured `auth_server_metadata_url`), and rejects metadata whose `issuer` differs
  from the issuer used to construct the URL. The `resource` indicator uses the Protected
  Resource Metadata `resource` value when present, else the configured URL without a fragment.
  All discovery and OAuth endpoint URLs must be HTTPS; loopback and private-address literals
  are rejected, and DNS names are resolved with every returned address required to be public,
  with the connection pinned to the validated addresses in order under one 15-second total
  deadline covering DNS resolution and response completion. Address fallback applies only to
  connection failures known to occur before request bytes are sent, so a token request is never
  replayed after ambiguous delivery. Endpoint calls never echo
  server-supplied error text; only an allowlist of standard OAuth error codes is included.
  Stored bearer tokens and client secrets join the daemon secret redactor when read and when
  rotated.
- **Client registration order:** pre-registered `client_id` first; otherwise Dynamic Client
  Registration (`application_type: "native"`, loopback redirect URI, authorization code and
  refresh token grants), choosing `none` when advertised or `client_secret_post` otherwise
  (requiring a returned `client_secret`), and persist the result. An omitted token endpoint
  auth method list takes the RFC 8414 `client_secret_basic` default, which is not supported and
  fails with a named error. Registration is bound to the issuer identifier; a changed issuer
  discards the stored registration and rejects a pre-registered client instead of reusing it.
  Client ID Metadata Documents need a hosted HTTPS metadata document and are deferred.
- **Login flow.** `mcp-valet auth <server>` binds a loopback HTTP listener on `callback_port`,
  the `redirect_uri` port, or an ephemeral port; prints the authorization URL and opens the
  system browser unless `--no-browser`; generates PKCE S256 and random `state`; sends the
  `resource` parameter; validates the callback path, `state`, and `iss` per RFC 9207; and
  exchanges the code at the token endpoint with `redirect_uri` and `resource`, adding
  `client_secret` only when configured. The listener answers one callback and closes; the
  command exits non-zero on error or timeout. `mcp-valet logout <server>` deletes the state
  file. On Windows the system browser opens through `rundll32.exe` with the URL as one
  argument, never through `cmd.exe`; other platforms use `open` or `xdg-open`.
- **Runtime token use.** A token provider reads the private state file, rejects tokens whose
  binding hash (server URL plus normalized OAuth config) or issuer no longer matches, and
  supplies `Authorization: Bearer` on every request. The HTTP upstream refreshes when the token
  is within 60 seconds of expiry or once after a 401, persists rotated tokens atomically, and
  never retries a timed-out call. Missing tokens or failed refresh return `MCP_AUTH_REQUIRED`
  naming the `auth` command. A static `Authorization` header is not combined with OAuth.
- **Onboarding mapping.** For OpenCode, `oauth: false` keeps the header-only mapping; an absent
  `oauth` stores `oauth: {}`; an `oauth` object maps the supported fields with placeholder
  translation on `client_id`/`client_secret` and reports ignored unknown fields as warnings.
  Other adapters keep URL/headers mapping and do not map OAuth config in this change.
- **Redaction and status.** OAuth client secrets and expanded `{env:}` values join the daemon
  redactor. Token values are never printed, logged, returned by status, or written to config.

## Risks / Trade-offs

- Deferred CIMD means authorization servers that support only CIMD (and not pre-registration or
  Dynamic Client Registration) cannot authenticate; the error names the missing capability.
- Token storage is file-based and local-user only, matching the daemon's same-user socket model.
  Another process running as the same user can read it; OS keychain storage is not added.
- A token rotated by a concurrent process can be overwritten by the daemon; login is expected
  outside active calls, and refresh writes are atomic.
- Discovery fetches URLs supplied by the remote server; HTTPS, private-address rejection, and
  pinned public DNS resolution limit server-side request forgery.
- `mcp-valet auth` is interactive and needs a browser on the same machine or a copied URL;
  headless remote login is out of scope.
