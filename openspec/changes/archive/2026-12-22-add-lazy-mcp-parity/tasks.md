# Tasks

- [x] Add config fields, validation, defaults, and canonical hash entries.
- [x] Sanitize tool results by default; allow `sanitizeResults: false`.
- [x] Apply tool include/exclude filters to listings and calls.
- [x] Retire entries after `maxLifetimeMs` when in-flight calls finish.
- [x] Retry retryable transport failures with backoff; keep timeouts and JSON-RPC errors
      unretried.
- [x] Add tests for config defaults, filters, sanitization, lifetime, and retry.
- [x] Update README schema and canonical hash documentation.
- [x] Run typecheck, lint, and full test suite; review gate; pull request.
