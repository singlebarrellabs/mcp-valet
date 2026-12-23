# Spec Delta

## MODIFIED Requirements

### Requirement: OAuth discovery resolves protected resource metadata

`mcp-valet auth <server>` MUST issue an unauthenticated `initialize` request and read a 401
`WWW-Authenticate` `resource_metadata` URL and `scope` when present, falling back to the
path-specific then root protected resource metadata well-known URLs. A 403 probe response MUST
use the same well-known fallback without reading `WWW-Authenticate`. Discovery MUST require at
least one HTTPS authorization server.

#### Scenario: Resource metadata header drives discovery

- **WHEN** the remote server rejects the unauthenticated request with a 401
  `WWW-Authenticate: Bearer resource_metadata="..."` header
- **THEN** discovery fetches that metadata URL, chooses an advertised authorization server, and
  loads its metadata with matching issuer

#### Scenario: Well-known fallback is used without a header

- **WHEN** the 401 response carries no `resource_metadata` parameter
- **THEN** discovery tries the path-specific then root `oauth-protected-resource` well-known URLs

#### Scenario: 403 probe uses well-known fallback

- **WHEN** the remote server rejects the unauthenticated request with HTTP 403
- **THEN** discovery ignores `WWW-Authenticate` and tries the path-specific then root
  `oauth-protected-resource` well-known URLs

#### Scenario: 403 probe without metadata fails

- **WHEN** the remote server rejects the unauthenticated request with HTTP 403 and no well-known
  protected resource metadata resolves
- **THEN** discovery fails with `MCP_AUTH` reporting HTTP 403 before authentication

## ADDED Requirements

### Requirement: Token endpoint client authentication follows advertised methods

`mcp-valet auth` and token refresh MUST authenticate to the token endpoint with an advertised
method, or RFC 8414 `client_secret_basic` when metadata omits the method list. For a configured
`client_secret`, use `client_secret_post` when advertised, otherwise `client_secret_basic`.
Dynamic client registration MUST request an advertised `none`, `client_secret_post`, or
`client_secret_basic` method.

#### Scenario: Pre-registered client uses Basic authentication

- **WHEN** the authorization server advertises `client_secret_basic` or omits the method list for
  a configured client secret
- **THEN** the token request sends the client credentials in an HTTP Basic `Authorization`
  header and omits them from the form body

#### Scenario: Client secret method is unsupported

- **WHEN** the authorization server advertises neither `client_secret_post` nor
  `client_secret_basic` for a configured client secret
- **THEN** login fails before the token request
