# remote-oauth Specification

## Purpose

Authenticate OAuth-gated remote Model Context Protocol (MCP) servers behind `mcp-valet` using
the MCP authorization specification, with private token storage owned by the valet.

## Requirements

### Requirement: Remote OAuth configuration is validated and preserved

Remote server config MUST accept an optional `oauth` object with `client_id`, `client_secret`,
`scope`, `callback_port`, `redirect_uri`, and `auth_server_metadata_url` fields. `client_id` and
`client_secret` MUST support `{env:NAME}` placeholders and MUST stay unexpanded in stored config.

#### Scenario: OpenCode-style pre-registered client is preserved

- **WHEN** a remote config sets `oauth` with `client_id` and `client_secret` using
  `{env:NAME}` placeholders, `scope`, `callback_port`, and `redirect_uri`
- **THEN** parsing keeps the placeholders unexpanded and includes the normalized `oauth` object
  in the canonical config hash

### Requirement: Invalid OAuth config and conflicting headers are rejected

Config parsing MUST require `callback_port` to be an integer from 1 through 65535,
`redirect_uri` to be a loopback `http://127.0.0.1` or `http://localhost` URI, and
`auth_server_metadata_url` to be an `https://` URL. A remote config with `oauth` and an
`Authorization` header MUST be rejected.

#### Scenario: Invalid OAuth config is rejected

- **WHEN** a remote config has an invalid callback port, a non-loopback redirect URI, a
  non-HTTPS metadata URL, or both `oauth` and an `Authorization` header
- **THEN** config parsing fails with an explicit error naming the server and field

### Requirement: OAuth discovery resolves protected resource metadata

`mcp-valet auth <server>` MUST issue an unauthenticated `initialize` request and read a 401
`WWW-Authenticate` `resource_metadata` URL and `scope` when present, falling back to the
path-specific then root protected resource metadata well-known URLs. It MUST require at least
one HTTPS authorization server.

#### Scenario: Resource metadata header drives discovery

- **WHEN** the remote server rejects the unauthenticated request with a 401
  `WWW-Authenticate: Bearer resource_metadata="..."` header
- **THEN** discovery fetches that metadata URL, chooses an advertised authorization server, and
  loads its metadata with matching issuer

#### Scenario: Well-known fallback is used without a header

- **WHEN** the 401 response carries no `resource_metadata` parameter
- **THEN** discovery tries the path-specific then root `oauth-protected-resource` well-known URLs

### Requirement: OAuth authorization server metadata validates issuer and endpoints

Discovery MUST load authorization server metadata from the configured
`auth_server_metadata_url` or the RFC 8414 and OpenID Connect well-known URLs in the
specification's priority order. It MUST reject metadata whose `issuer` differs from the issuer
used to construct the URL. Metadata and endpoint URLs from server responses MUST be `https://`
and reject loopback and private-address literal hosts.

#### Scenario: Issuer mismatch is rejected

- **WHEN** fetched authorization server metadata declares an `issuer` different from the
  authorization server URL used to construct the well-known URL
- **THEN** discovery fails and the flow stops before registration or authorization

#### Scenario: Private or plain HTTP endpoint is rejected

- **WHEN** server-supplied metadata names a plain HTTP, loopback, or private-address endpoint
- **THEN** discovery fails before any request is sent to that endpoint

### Requirement: OAuth login completes PKCE authorization

`mcp-valet auth <server>` MUST use a pre-registered `client_id` when configured, otherwise
Dynamic Client Registration with `application_type: "native"`, loopback redirect URIs, and
authorization code and refresh token grants. It MUST bind a loopback callback listener, use PKCE
S256 and random `state`, include `resource` on authorization and token requests, and validate
the callback path, `state`, and `iss` per RFC 9207.

#### Scenario: Authorization code exchange stores tokens

- **WHEN** the operator completes authorization for a remote OAuth server
- **THEN** the callback validates state and issuer, exchanges the code with PKCE and resource,
  writes private token state, and the command reports success without printing token values

#### Scenario: Callback state mismatch is rejected

- **WHEN** the callback request carries a state value that differs from the generated state
- **THEN** the command fails, does not exchange the code, and stores no tokens

### Requirement: OAuth tokens and registration are stored privately

`mcp-valet auth` MUST persist tokens and dynamic client registration atomically in
`stateDir/oauth/<server>.json` with mode `0600` in a `0700` directory, bound to the server URL
and normalized OAuth config. It MUST reuse a stored registration for the same issuer, and
`mcp-valet logout <server>` MUST remove that file.

#### Scenario: Stored registration is reused

- **WHEN** `mcp-valet auth <server>` runs again for the same server and issuer
- **THEN** the stored dynamic client registration is reused instead of registering a new client

#### Scenario: Logout removes stored tokens

- **WHEN** `mcp-valet logout <server>` runs
- **THEN** the server's private OAuth state file is removed and later requests require
  `mcp-valet auth <server>` again

### Requirement: Remote HTTP upstreams use and refresh bearer tokens

Remote OAuth HTTP upstreams MUST send `Authorization: Bearer` from stored token state, refresh
before expiry or once on HTTP 401, and persist rotated tokens atomically. Stored state whose
binding hash no longer matches MUST NOT be sent. A missing token or failed refresh MUST fail
with `MCP_AUTH_REQUIRED` naming `mcp-valet auth <server>`. Tokens MUST NOT appear in config,
logs, status output, or errors.

#### Scenario: Stored token authenticates MCP requests

- **WHEN** a remote OAuth server has valid stored tokens and the daemon calls `initialize` or
  `tools/list`
- **THEN** the upstream sends `Authorization: Bearer` and completes the request without exposing
  the token value

#### Scenario: Expired token refreshes once

- **WHEN** a request receives HTTP 401 and a refresh token is available
- **THEN** the upstream refreshes the token once, persists the new tokens, and retries the
  request once with the new bearer token

#### Scenario: Missing authentication is explicit

- **WHEN** a remote OAuth server has no stored token or refresh fails
- **THEN** the request fails with `MCP_AUTH_REQUIRED` naming the `mcp-valet auth <server>`
  command

#### Scenario: Stale token binding is not sent

- **WHEN** the server URL or normalized OAuth config changed after tokens were stored
- **THEN** the upstream does not send the old token and fails with `MCP_AUTH_REQUIRED` until the
  operator authenticates again
