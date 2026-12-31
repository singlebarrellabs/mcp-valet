# Remote OAuth

Remote servers with an `oauth` object use the OAuth 2.1 flow defined by the
Model Context Protocol (MCP) specification revision `2026-07-28`,
"Authorization" (checked 2026-12-31:
<https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization>).

- `mcp-valet auth <server>` probes the server without a token, reads the 401
  `WWW-Authenticate` `resource_metadata` URL and `scope`, and falls back to the
  well-known protected resource URLs on a 401 without that header or a 403
  rejection; it then loads authorization server metadata
  from `auth_server_metadata_url` or the RFC 8414 / OpenID Connect well-known
  URLs in priority order, rejects an issuer mismatch, and uses a pre-registered
  `client_id` when configured or Dynamic Client Registration (RFC 7591) with
  `application_type: "native"` otherwise. Token requests use
  `client_secret_post` when advertised, otherwise HTTP Basic
  `client_secret_basic` (the RFC 8414 default when metadata omits the method
  list). Discovered metadata and endpoint URLs must be `https://` and reject
  loopback and private-address literals; DNS names are resolved and every
  returned address must be public, and the connection is pinned to the
  validated address.
- The login flow binds a loopback callback listener when the redirect URI is
  loopback; with a pre-registered `https://` redirect URI it instead asks the
  operator to paste the redirect URL from the browser; the pasted URL must match
  the configured redirect URI origin and path and carry the original `state`.
  It uses Proof Key for Code Exchange (PKCE) with S256, random `state`, the
  RFC 8707 `resource` parameter, and RFC 9207 `iss` validation, then exchanges
  the code and stores tokens and the issuer-bound client registration atomically
  in `<stateDir>/oauth/<server>.json` (`0600` in a `0700` directory). State is
  bound to the server URL and normalized `oauth` config. Re-running `auth`
  reuses the stored registration; `logout` removes the file.
- HTTP upstreams send `Authorization: Bearer`, refresh 60 seconds before expiry
  or once after HTTP 401, and persist rotated tokens. Missing tokens, stale
  binding hashes, or failed refresh return `MCP_AUTH_REQUIRED` naming the
  `auth` command. Tokens and client secrets are never printed, logged, or put
  in config; pre-registered secrets stay in `{env:}` references and are not
  copied into the state file.
- Client ID Metadata Documents (CIMD), token revocation, insufficient-scope
  step-up re-authorization, headless remote login, and importing another
  client's tokens are not implemented.
