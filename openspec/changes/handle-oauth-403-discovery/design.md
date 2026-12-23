# Design

## Context

OAuth discovery probes the remote server with an unauthenticated `initialize` and requires a
401. Intuit's QuickBooks MCP gateway returns 403 HTML for that request and 401 JSON when an
`Authorization` header is present, while its protected resource metadata is served at
`/.well-known/oauth-protected-resource` (`evidence/intuit-probe.md`, observed 2026-12-23).

## Decision

Accept an HTTP 403 probe only as a signal to try the existing well-known protected resource
metadata fallback. Do not parse `WWW-Authenticate` on a 403, because the 403 may come from an
edge gateway rather than the resource server. Keep URL policy, issuer checks, and resource
metadata validation unchanged. If no metadata resolves, return the existing
`HTTP 403 before authentication` `MCP_AUTH` error.

## Client authentication

RFC 8414 makes `client_secret_basic` the default when
`token_endpoint_auth_methods_supported` is omitted, and Intuit advertises only
`client_secret_basic` and `none` (`evidence/intuit-probe.md`,
2026-12-23). Prefer `client_secret_post` when advertised
to preserve existing behavior, otherwise use `client_secret_basic` with the
client ID and secret form-encoded in the HTTP Basic header and left out of the
token request body. Dynamic Client Registration requests `none`, then
`client_secret_post`, then `client_secret_basic`, and requires a returned
secret for either secret method.
