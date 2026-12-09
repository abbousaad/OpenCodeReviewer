# Pinned OpenCode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** OpenCodeReviewer always runs the OpenCode 1.19.6 it ships with, never whichever `opencode` is on `PATH`.

**Architecture:** `src/core/opencodeClient.js` resolves the binary from the `opencode-ai` dependency (overridable with `OPENCODE_BIN`) and uses it for all three OpenCode calls. The test fakes switch from prepending `PATH` to setting `OPENCODE_BIN`. Docs and ROADMAP state the one-version-per-release rule.

**Tech Stack:** Node ESM, `node:test`, `node:module` `createRequire`.

**Spec:** `docs/superpowers/specs/2026-12-09-pinned-opencode-design.md`

## Global Constraints

- The pinned version is the `opencode-ai` dependency in `package.json`: `1.19.6`. Do not change it.
- No GitHub workflow changes; no test reaches a real OpenCode or a model.
- The 2.x handling (`--standalone` detection, `session export` usage) stays as is.
- Docs wording: "OpenCodeReviewer runs the OpenCode it ships with (1.19.6); a newer OpenCode comes with a new release."

## Review Focus

- `npm install --global .` or a hoisted dependency: the binary must resolve through Node's module resolution, not a hard-coded `ROOT/node_modules` path.
- An `opencode` on `PATH` (e.g. Homebrew 2.x) must be ignored when `OPENCODE_BIN` is unset.
- A missing binary must not be retried as a transient failure, and its error must say to run `npm install`.
- `OPENCODE_BIN` set through the dashboard's extra env (`setExtraEnv`) or `process.env` must both work, since the client merges them.
- Docker keeps working: the image's `PATH` order no longer matters, but the resolved path must exist there (`npm ci --omit=dev` installs `opencode-ai` as a dependency).

---

### Task 1: Run the bundled OpenCode

**Files:**
- Modify: `src/core/opencodeClient.js` (the three `execFileP('opencode', …)` calls, lines ~36, ~46, ~142)
- Modify: `scripts/test.js` (fakes injected at lines ~134, ~2373, ~2570, ~2626 and any other `PATH` prepend for a fake `opencode`)

**Interfaces:**
- Produces: `export function opencodeBin(env = process.env): string` in `src/core/opencodeClient.js` — `env.OPENCODE_BIN` when set and non-empty, else the absolute path of `opencode-ai`'s `bin.opencode` resolved with `createRequire(import.meta.url).resolve('opencode-ai/package.json')`.

- [ ] **Step 1: Write the failing tests** in `scripts/test.js`

```js
test('opencodeBin uses the bundled opencode-ai, not PATH', () => {
  const bin = opencodeBin({ PATH: '/opt/homebrew/bin' });
  assert.ok(path.isAbsolute(bin));
  assert.match(bin, /opencode-ai[\\/]bin[\\/]opencode/);
  assert.ok(existsSync(bin));
});

test('opencodeBin honours OPENCODE_BIN', () => {
  assert.equal(opencodeBin({ OPENCODE_BIN: '/x/opencode' }), '/x/opencode');
  assert.notEqual(opencodeBin({ OPENCODE_BIN: '' }), '');
});

test('a missing OpenCode binary says to run npm install and is not retryable', async () => {
  const saved = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = path.join(os.tmpdir(), 'no-such-opencode');
  try {
    const result = await runOpenCode('hi', 'x/y', { timeoutSeconds: 5 });
    assert.match(result.error, /npm install/);
    assert.equal(result.retryable, false);
  } finally {
    if (saved === undefined) delete process.env.OPENCODE_BIN; else process.env.OPENCODE_BIN = saved;
  }
});
```

Import `opencodeBin` and `runOpenCode` from `../src/core/opencodeClient.js` (add `existsSync` to the `node:fs` import if missing). The cached `--help` check (`runOptions`) is module state: the missing-binary test must not leave it set; it is reset on failure already.

- [ ] **Step 2: Run to verify they fail**

Run: `npm test 2>&1 | grep -E "^not ok|opencodeBin|npm install"`
Expected: FAIL — `opencodeBin` is not exported.

- [ ] **Step 3: Implement `opencodeBin` and use it**

Use `opencodeBin(env)` (the merged env already built in `runOpenCode`) for the `--help`, `run` and `session export` calls. When the call fails with `ENOENT`, the error reads `opencode run failed: OpenCode not found at <path>; run npm install`. Keep `retryable` false for `ENOENT`.

- [ ] **Step 4: Switch the test fakes to `OPENCODE_BIN`**

Every place that prepends a fake's directory to `PATH` instead sets `OPENCODE_BIN` to `path.join(bin, 'opencode')` (in the spawned `env` objects, or on `process.env` with save/restore for in-process tests).

- [ ] **Step 5: Run the whole suite**

Run: `npm test 2>&1 | grep -E "^ℹ (tests|pass|fail)"`
Expected: `fail 0`, tests = 143.

- [ ] **Step 6: Commit**

```bash
git add src/core/opencodeClient.js scripts/test.js
git commit -m "[P10-06] Always run the bundled OpenCode"
```

### Task 2: State the pinned-version rule

**Files:**
- Modify: `docs/configuration.md` (env table near line 141; "Local dev" near lines 155-160)
- Modify: `README.md` (near the OpenCode mention, line ~28)
- Modify: `ROADMAP.md` (P10-06 in the phase list and the v1.0 checklist; "Next pull requests")

- [ ] **Step 1: Docs**

`docs/configuration.md`: add an `OPENCODE_BIN` row ("OpenCode binary to run instead of the bundled one", default "the `opencode-ai` dependency (1.19.6)"); replace "Other commands use the `opencode` CLI on PATH." with the Global Constraints wording plus "Every command uses it; an `opencode` on PATH is ignored." `README.md`: one sentence with the Global Constraints wording.

- [ ] **Step 2: ROADMAP**

Reword P10-06 in both places to "One pinned OpenCode version per release (1.19.6); the reviewer always runs the bundled binary, and a newer OpenCode comes with a new release." and tick it. "Next pull requests" becomes 1. P1-08 (also re-runs the shop baseline on 1.19.6), 2. P10-07.

- [ ] **Step 3: Verify and commit**

Run: `npm test 2>&1 | grep -E "^ℹ (pass|fail)"`
Expected: `fail 0`.

```bash
git add docs/configuration.md README.md ROADMAP.md
git commit -m "[P10-06] Document the pinned OpenCode version"
```
