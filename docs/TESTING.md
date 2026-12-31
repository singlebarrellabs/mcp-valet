# Testing

`npm test` builds `dist/` and runs `node --test test/*.test.mjs`. `npm run
check` runs typecheck, lint, and tests.

## Recorded client smoke verification

Recorded smoke test output from `test/smoke.test.mjs`, with client versions
from the local `opencode --version` and `code --version` output checked
2026-12-31; Claude Code and Cursor were checked as not installed:

- OpenCode, `opencode v2.5.1`: adopted scoped shim config loaded by
  `opencode --standalone debug config`; an isolated `opencode serve` instance
  registers the adopted `fixture` server through `GET /api/mcp` and starts the
  shim's upstream; scoped shim `initialize`/`tools/list`/`tools/call` verified
  directly. A single `opencode --standalone mcp list` call can report no
  configured servers on a cold location (an upstream OpenCode registry race,
  [anomalyco/opencode#54192](https://github.com/anomalyco/opencode/issues/54192),
  checked 2026-12-31), so the smoke check uses the running server's API
  instead.
- Claude Code, not installed: adapter path/key fixture tests only;
  session-startup behavior remains an assumption.
- Cursor, not installed: adapter path/key fixture tests only; session-startup
  behavior remains an assumption.
- VS Code / GitHub Copilot, `code 1.151.1`: adapter path/key fixture tests only;
  session-startup behavior remains an assumption until a real client smoke test
  runs.

First-wave adapter paths and config keys are locked by fixture tests. Unavailable
or inconclusive client checks are recorded as limitations rather than treated
as verified startup behavior.
