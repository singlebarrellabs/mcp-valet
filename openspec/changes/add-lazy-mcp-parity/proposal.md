# Proposal

## Why

`opencode-lazy-mcp` was removed from the OpenCode configuration and its MCP servers now run
through `mcp-valet`. A few options of the removed plugin have no equivalent in `mcp-valet`:
result tag-character sanitization, tool allow/deny filters, a maximum client lifetime, and a
single retry of retryable transport failures.

## What Changes

- Add `sanitizeResults` (default `true`) to strip Unicode tag characters from tool results.
- Add optional `toolInclude` and `toolExclude` glob filters per server; filtered tools are
  omitted from listings and rejected on call.
- Add `maxLifetimeMs` (default `0`) to retire a running entry after its lifetime once in-flight
  calls finish.
- Add `maxRetries` (default `1`) and `retryBackoffMs` (default `200`) to retry retryable
  local process spawn failures against a fresh entry. Timeouts, HTTP failures, and upstream
  JSON-RPC errors stay unretried.
- Raise the default `maxConcurrent` from `1` to `4` to match the removed plugin.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `server-lifecycle`: result sanitization, lifetime retirement, and retry policy.
- `transport-proxy`: tool allow/deny filters on listing and calls.
