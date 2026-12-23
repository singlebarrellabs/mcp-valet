# QuickBooks MCP OAuth probe

First-party observations made by the mcp-valet maintainer on 2026-12-23 with
`curl` against the public endpoints during QuickBooks adoption. Request bodies carried no
credentials. Values are copied from the responses; header dates and edge request identifiers
are omitted.

## Unauthenticated initialize

`POST https://mcp.quickbooks.intuit.com/mcp` with a JSON-RPC `initialize`
body and no `Authorization` header:

- status `403`
- `content-type: text/html`
- HTML body: `Access Denied`

## Authorized-header initialize with an invalid token

The same `POST` with `Authorization: Bearer invalid`:

- status `401`
- `content-type: application/json`
- `www-authenticate: Bearer realm="Intuit", error="invalid_token"`
- no `resource_metadata` parameter

## Protected resource metadata

`GET https://mcp.quickbooks.intuit.com/.well-known/oauth-protected-resource`:

- status `200`
- `resource`: `https://mcp.quickbooks.intuit.com?resource_query=mcp`
- `authorization_servers`: `["https://oauth.platform.intuit.com/v1/assets/1447924873533568060"]`
- `bearer_methods_supported`: `["header"]`
- `scopes_supported`: 53 entries

`GET https://mcp.quickbooks.intuit.com/.well-known/oauth-protected-resource/mcp`:

- status `403`, `content-type: text/html`

## Authorization server metadata

`GET https://oauth.platform.intuit.com/.well-known/oauth-authorization-server/v1/assets/1447924873533568060`:

- status `200`
- `issuer`: `https://oauth.platform.intuit.com/v1/assets/1447924873533568060`
- `authorization_endpoint`: `https://appcenter.intuit.com/connect/oauth2`
- `token_endpoint`: `https://oauth.platform.intuit.com/v1/oauth2/token`
- `registration_endpoint`: `https://accounts.intuit.com/oauth/register/1447924873533568060`
- `code_challenge_methods_supported`: `["S256"]`
- `token_endpoint_auth_methods_supported`: `["client_secret_basic", "none"]`
- `authorization_response_iss_parameter_supported`: absent/null
