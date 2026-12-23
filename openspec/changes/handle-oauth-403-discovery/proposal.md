# Proposal

## Why

Some remote MCP gateways reject an unauthenticated `initialize` with HTTP 403 instead of 401.
QuickBooks MCP answers 403 from its edge when no `Authorization` header is present while its
protected resource metadata is served at the well-known URL, so discovery fails before login.
See `evidence/intuit-probe.md` for the sanitized 2026-12-23 observations of the 403 response,
the well-known metadata, and the `client_secret_basic`/`none` auth method list.

## What Changes

- Treat an unauthenticated HTTP 403 probe like a 401 without `WWW-Authenticate`: fetch the
  path-specific then root protected resource metadata well-known URLs.
- Keep the existing `MCP_AUTH` 403 failure when no metadata is available.
- Authenticate token requests with HTTP Basic `client_secret_basic` when the authorization
  server advertises that method or omits `token_endpoint_auth_methods_supported` (the RFC 8414
  default); keep `client_secret_post` when advertised and allow DCR to request Basic.
- Leave 401 header handling, metadata validation, URL policy, and login unchanged.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `remote-oauth`: protected resource metadata discovery falls back to well-known URLs on an
  unauthenticated 403 probe, and token requests support `client_secret_basic` as well as
  `client_secret_post`.
