# Design

All new settings live on each server entry and join the canonical config hash, so changing a
filter, lifetime, retry, or sanitization option invalidates the cached tool catalog for that
server.

- `sanitizeResults`: recursive string walk over a `tools/call` result removes `U+E0000` to
  `U+E007F` tag characters. Applies after the call succeeds and before the daemon replies.
- `toolInclude` / `toolExclude`: glob patterns with `*` and `?` anchored to the full tool name.
  An included tool bypasses exclusions. With `toolInclude` set, non-matching tools are hidden
  and rejected with `MCP_UNKNOWN_TOOL`. The catalog cache keeps the upstream tool list; filter
  application happens on list and call so the cached list stays the upstream truth.
- `maxLifetimeMs`: the entry records an expiry at creation. On expiry, an idle entry closes
  through the idle stop path with `lifetime stop` logged; a busy entry defers until in-flight
  calls and initialization finish, then closes. The next call creates a fresh entry.
- `maxRetries` / `retryBackoffMs`: only errors marked retryable at the transport layer that
  occur before request delivery (local process spawn errors) retry, up to `maxRetries`
  attempts with exponential backoff `retryBackoffMs * 2^attempt`. Timeouts, JSON-RPC errors,
  HTTP failures, and other non-retryable errors are never retried. Each attempt runs through
  the normal failure accounting, and success clears the failure state.

Defaults match the removed plugin: sanitization on, one retry, 200 ms backoff, lifetime off,
and four concurrent calls per server. Legacy SSE transport and elicitation/sampling remain
deferred; no configured server uses SSE, and the removed plugin release did not ship
elicitation relay either.
