# Tasks

## 1. Implementation

- [x] 1.1 Capture bounded non-empty upstream `initialize` instructions in standard input/output
      (stdio) and Streamable Hypertext Transfer Protocol (HTTP) upstream clients and clear them on
      HTTP reset.
- [x] 1.2 Add optional `instructions` to catalog entries, validate it and its size cap on load,
      bump the catalog version to 2, and store captured instructions during cold-cache
      `tools/list`.
- [x] 1.3 Add cached-instructions lookup from config and catalog files and include matching
      instructions in scoped and gateway shim `initialize` results as labeled JavaScript Object
      Notation (JSON) objects without
      starting daemon or upstream, with per-server and aggregate size caps.
- [x] 1.4 Update README catalog, shim protocol, lifecycle, and deferred-scope documentation, and
      record this OpenSpec change.

## 2. Verification

- [x] 2.1 Add catalog, upstream, and daemon/shim tests covering capture, cached initialization,
      gateway joining and name ordering, heading spoofing, stale config hash, refresh invalidation,
      disabled and whitespace-only cases, aggregate limits, HTTP end-to-end, and no upstream start.
- [x] 2.2 Run typecheck, lint, tests, and `openspec validate --specs --strict`.
