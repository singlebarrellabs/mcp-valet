# Spec Delta

## MODIFIED Requirements

### Requirement: Invalid OAuth config and conflicting headers are rejected

Config parsing MUST require `callback_port` to be an integer from 1 through 65535,
`redirect_uri` to be a loopback `http://127.0.0.1` or `http://localhost` URI or an `https://` URI
with no credentials or fragment when `oauth.client_id` is also set, and
`auth_server_metadata_url` to be an `https://` URL. A remote config with `oauth` and an
`Authorization` header MUST be rejected.

#### Scenario: Invalid OAuth config is rejected

- **WHEN** a remote config has an invalid callback port, a non-loopback redirect URI without a
  client ID or with a plain HTTP scheme, a non-HTTPS metadata URL, or both `oauth` and an
  `Authorization` header
- **THEN** config parsing fails with an explicit error naming the server and field

#### Scenario: Pre-registered non-loopback redirect URI is accepted

- **WHEN** a remote config sets `oauth.client_id` and an `https://` `oauth.redirect_uri`
- **THEN** config parsing keeps the redirect URI and pre-registered client fields

### Requirement: OAuth login completes PKCE authorization

`mcp-valet auth <server>` MUST use a configured `client_id` or Dynamic Client Registration
(`application_type: "native"`, loopback redirects) with authorization code and refresh token
grants, PKCE S256, random `state`, `resource`, and RFC 9207 `iss` and callback validation.
Loopback redirect URIs bind a listener; pre-registered `https://` URIs accept a pasted redirect
URL or query string matching the redirect URI and `state`.

#### Scenario: Authorization code exchange stores tokens

- **WHEN** the operator completes authorization for a remote OAuth server
- **THEN** the callback validates state and issuer, exchanges the code with PKCE and resource,
  writes private token state, and the command reports success without printing token values

#### Scenario: Callback state mismatch is rejected

- **WHEN** the callback request carries a state value that differs from the generated state
- **THEN** the command fails, does not exchange the code, and stores no tokens

#### Scenario: Pre-registered non-loopback redirect is completed by pasted response

- **WHEN** the server config uses a pre-registered `https://` redirect URI and the operator pastes
  the redirect URL with the authorization code and matching state
- **THEN** the command exchanges the code with the configured redirect URI, validates `iss` when
  required, and stores private token state

#### Scenario: Pasted response mismatches or omits state

- **WHEN** the pasted URL does not match the configured redirect URI origin and path, omits the
  state parameter, carries a different state, or is a raw code
- **THEN** the command fails with `MCP_AUTH` and stores no tokens
