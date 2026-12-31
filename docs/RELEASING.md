# Releasing

Publishing runs from GitHub Actions with npm trusted publishing (OpenID Connect
or OIDC) and no `NPM_TOKEN` secret. A merge to `main` publishes the next patch
to `latest` with provenance, then pushes a `vX.Y.Z` tag and a GitHub release,
unless every path changed since the newest stable `vX.Y.Z` tag is non-shipping.
The non-shipping paths are `package-lock.json`, `.github/*`, and `test/*`, plus
`package.json` when its only changes are `version`, an inert devDependency
(`@biomejs/biome`, `@modelcontextprotocol/sdk`, `@types/node`,
`markdownlint-cli2`), or `overrides` while the package has no runtime
dependencies. Everything else ships, including `src/**`, `docs/**`,
`README.md`, `LICENSE`, and any `package.json` field outside that rule (the
TypeScript compiler devDependency is not inert). The next version is the higher
of the newest stable tag and the registry `latest`, plus a patch; an intentional
minor or major bump in `package.json` is published as-is.

The `beta` dist-tag is advanced by three triggers:

- a push to a non-draft pull request (opened, synchronize, reopened, or
  ready_for_review) whose head is in this repository and whose actor is not
  `dependabot[bot]`, as `<version>-beta.<run_number>`
- a `vX.Y.Z-beta.N` tag push, which publishes that exact version with a
  prerelease GitHub release
- a manual run of **Actions → CI → Run workflow** on `main`, as the next
  `-beta.N`

`beta` therefore tracks whichever build ran last, not `main`. Use `latest` for
anything you rely on.

npm trusted publishing cannot bootstrap a new package name. For the first
publish, run `npm login` and `npm publish --access public` interactively from a
clean `main` checkout, then configure the trusted publisher at
`npmjs.com/package/mcp-valet/access` with repository
`singlebarrellabs/mcp-valet`, workflow name `ci.yml`, and **Allow npm publish**
ticked (new configurations allow staged publishing by default). npm validates
the calling workflow's filename, and an existing trusted publisher connection
cannot be edited, only deleted and recreated. A new configuration expires if it
does not complete its first successful publish within two days; trusted
publishing requires npm CLI 11.5.1 or newer and Node 22.14.0 or newer (npm Docs,
"Trusted publishing for npm packages", checked 2026-12-31:
<https://docs.npmjs.com/trusted-publishers/>). `package.json` carries the
matching `repository.url` required for publishing from GitHub.
