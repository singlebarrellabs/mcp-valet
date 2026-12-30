# AGENTS.md

Lazy Model Context Protocol (MCP) lifecycle gateway: one per-user daemon owns
upstream MCP servers and each client runs a small stdio shim as gateway or a
scoped shim for one server. Global OpenCode rules apply in addition to this
file.

## Layout

- `src/daemon.ts`, `src/shim.ts`, `src/cli.ts`: daemon, stdio shim, command line.
- `src/config.ts`, `src/jsonc.ts`, `src/onboarding.ts`, `src/oauth.ts`: config,
  client adoption and sync, OAuth flows.
- `src/catalog.ts`, `src/daemon-control.ts`, `src/daemon-ipc.ts`, `src/upstream.ts`:
  catalog cache, daemon lifecycle, IPC, upstream children and HTTP.
- `test/*.test.mjs`: `node:test` suite with fixtures.
- `openspec/`: behavior specs and change proposals.

## Commands

Node 22 or newer (CI uses 24). CI runs:

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
node dist/cli.js --version
```

`npm test` builds first, then runs `node --test test/*.test.mjs`.
`npm run check` runs typecheck, lint, and tests. Build output goes to `dist/`,
which is what the package ships.

## Traps

- The daemon socket defaults to a private Unix socket under the state directory
  (`MCP_VALET_SOCKET` overrides the path); any same-UID process that connects
  is trusted to call every operation.
- Config defaults to `~/.config/mcp-valet/config.jsonc`; state defaults to
  `~/.local/state/mcp-valet/`. Both have environment overrides in README.
- Expanded `{env:NAME}` values are redacted from logs and output; never add a
  path that prints them.
- Behavior changes update `openspec/` specs. Sync approval is separate from
  archiving, per the shared OpenSpec workflow.
- Publishing uses npm trusted publishing from `.github/workflows/ci.yml`; that
  filename must stay.
