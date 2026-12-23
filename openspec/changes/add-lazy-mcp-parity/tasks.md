# Tasks

- [ ] Add config fields, validation, defaults, and canonical hash entries.
- [ ] Sanitize tool results by default; allow `sanitizeResults: false`.
- [ ] Apply tool include/exclude filters to listings and calls.
- [ ] Retire entries after `maxLifetimeMs` when in-flight calls finish.
- [ ] Retry retryable transport failures with backoff; keep timeouts and JSON-RPC errors
      unretried.
- [ ] Add tests for config defaults, filters, sanitization, lifetime, and retry.
- [ ] Update README schema and canonical hash documentation.
- [ ] Run typecheck, lint, and full test suite; review gate; pull request.
