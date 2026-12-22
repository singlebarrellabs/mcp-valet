# Tasks

## 1. Implementation

- [x] 1.1 Extend remote config with validated optional `oauth` fields, canonical hash and
      serialization, placeholder preservation, and the static `Authorization` conflict check.
- [x] 1.2 Add the OAuth client module: discovery, issuer validation, pre-registered and Dynamic
      Client Registration, PKCE/state/issuer login flow with loopback callback, private token
      storage, binding checks, refresh, and logout.
- [x] 1.3 Add `mcp-valet auth <server> [--no-browser]` and `mcp-valet logout <server>` commands
      with redacted output and no token printing.
- [x] 1.4 Wire bearer tokens and single 401 refresh into the HTTP upstream and daemon redaction,
      returning `MCP_AUTH_REQUIRED` with the `auth` command when authentication is missing.
- [x] 1.5 Map OpenCode OAuth remote entries in onboarding, including `oauth: false`, absent
      `oauth`, supported fields, camelCase aliases, placeholder translation, and unknown-field
      warnings.
- [x] 1.6 Update README configuration, CLI, onboarding, security/limits, and deferred-scope
      documentation, and record this OpenSpec change.

## 2. Verification

- [x] 2.1 Add config, onboarding, OAuth flow, upstream, daemon, and CLI tests covering discovery,
      issuer mismatch, registration reuse, PKCE exchange, state and issuer rejection, private
      file modes, binding invalidation, refresh-and-retry, missing auth errors, logout, and
      token redaction.
- [x] 2.2 Run typecheck, lint, tests, and `openspec validate --specs --strict`.
