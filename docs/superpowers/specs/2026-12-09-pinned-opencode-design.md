# P10-06: One pinned OpenCode version per release

## Why

OpenCode 2.x changed `run --format json` and silently broke cost tracking
(#48). The user decided against testing a range of OpenCode versions: each
OpenCodeReviewer release supports exactly one OpenCode version, and moving to
a newer OpenCode is a new OpenCodeReviewer release.

Today the pin is only enforced in Docker. `package.json` pins `opencode-ai`
1.19.6 and the image puts `node_modules/.bin` first on `PATH`, but outside
Docker `runOpenCode` runs whichever `opencode` is first on `PATH` (on the
maintainer's Mac, a Homebrew v2.0.20).

## Goals

- OpenCodeReviewer always runs the OpenCode it ships with: 1.19.6, the
  `opencode-ai` dependency, on every entry point (CLI, dashboard, eval, smoke)
  and with or without Docker.
- The docs and ROADMAP state the rule: one pinned version per release, a newer
  OpenCode comes with a new release.

## Non-goals

- No CI job and no GitHub workflow (decided by the user).
- No testing against several OpenCode versions.
- The 2.x handling from #48 (`--standalone`, usage from `session export`)
  stays: it is harmless on 1.19.6 and is what a later move to 2.x will use.
- Re-running the eval baseline on 1.19.6 is not part of this change; it goes
  with P1-08 so the 1.0 numbers match what users run.

## Anti-goals

- A user's own `opencode` on `PATH` silently replacing the pinned one.
- Tests that reach a real OpenCode or a model.

## Approaches

1. **Test against a fake model server in CI.** Dropped: no CI job.
2. **Test against real DeepSeek in CI, pinned 2.x plus weekly latest.**
   Dropped by the user: no CI job on GitHub.
3. **Pin one version and always run the bundled binary (picked).** Nothing
   to test across versions; the version can only change in a release.

## Design

- `src/core/opencodeClient.js` runs the binary resolved from the `opencode-ai`
  package (`require.resolve('opencode-ai/package.json')` plus its `bin.opencode`
  entry), so it works from a checkout and from an npm install where the
  dependency is hoisted. All three `execFile('opencode', …)` calls use it.
- `OPENCODE_BIN`, when set, overrides that path. The tests point it at their
  fake `opencode` instead of prepending it to `PATH`. (My call: an explicit
  override keeps the fakes working and gives a documented escape hatch.)
- A missing bundled binary (dependencies not installed) gives the existing
  "opencode run failed" error with a hint to run `npm install`. (My call.)
- Docs: `README.md` and `docs/configuration.md` state "OpenCodeReviewer runs
  the OpenCode it ships with (1.19.6); a newer OpenCode comes with a new
  release" and document `OPENCODE_BIN`. ROADMAP P10-06 is reworded to the
  pinned-version rule and ticked.

## Left to the builder

- Where the resolved path is cached, and the exact wording of the docs.
