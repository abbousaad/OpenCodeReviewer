# Inline Suppressions and Baseline File Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a team dismiss a false alarm or accepted risk with a `review-ignore` comment or a `.review-baseline.json` entry. In CI, only suppressions already on the base branch count.

**Architecture:** A new `src/core/suppress.js` runs after `refineFindings`. It marks matching findings with `suppressed: { by, reason }`. `blocksGate` ignores marked findings, and the reports list them in their own section. Findings are matched on file + category + the normalized, masked text of the flagged line. In CI, suppressions come from the base commit through `baseReader`; elsewhere they come from the working copy.

**Tech Stack:** Node.js ESM, `node:test`, no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-07-suppressions-baseline-design.md`

## Global Constraints

- Baseline path: `.review-baseline.json` in the repository root. Format: `{ "version": 1, "entries": [{ file, category, code, reason }] }`.
- Entries sorted by file, then category, then code; one per distinct (file, category, code); written with 2-space JSON and a trailing newline.
- Inline syntax: `review-ignore`, optional `: <category>`, optional `-- <reason>`. Recognised after `//`, `#`, `--` and inside `/* */`.
- A marker suppresses the line it ends, or, on a comment-only line, the line directly below.
- `code` = the flagged line with whitespace collapsed and trimmed, then passed through `maskSecrets(...).text`.
- In CI with a base, suppressions come from the base (`trusted.read`). In CI without a base (`--diff`, initial commit), suppressions are off and the report says so. In `scan` and the dashboard, they come from the working copy.
- The flagged line's text always comes from the working copy (the head), and only from paths inside the repository (`resolveWithin`).
- Malformed baseline → `ConfigError` (exit code 2).
- A suppressed finding is a field, not a status: `suppressed: { by: 'inline' | 'baseline', reason: string }`.
- A stale entry is one whose file no longer exists or has no line matching `code`. Only stale entries are reported as stale and dropped by `--write-baseline`.
- No new npm dependencies.
- The benchmark scorer (`scripts/eval/`) is not changed: it ignores `suppressed`, and the cases have no suppressions.

## Review Focus

1. **A finding path that points outside the repository** (`../../etc/passwd`, an absolute path, a symlink out): it must never be read, and it is not suppressed. Covered in Task 1.
2. **CRLF files, or a base with CRLF and a head with LF:** the same code must match. `\r` is part of the whitespace collapsed by normalization. Covered in Task 1.
3. **A `line` that is null, 0 or past the end of the file:** not suppressed, no crash. Covered in Task 1.
4. **A comment-only `review-ignore` followed by a blank line:** it applies to the blank line, so it suppresses nothing. "Directly above" means the next line, with no skipping. Covered in Task 1.
5. **A secret on the flagged line:** the baseline `code`, the pending-entry hint in the report, and the match all use the masked text, so the raw value is never written anywhere. Covered in Tasks 1 and 4.

---

### Task 1: `src/core/suppress.js`, the matching engine

**Files:**
- Create: `src/core/suppress.js`
- Test: `scripts/test.js` (append; import from `../src/core/suppress.js`)

**Interfaces:**
- Produces:
  - `normalizeCode(line: string) -> string`: collapse `\s+` (including `\r`) to one space, trim, then `maskSecrets(...).text`.
  - `parseIgnores(text: string) -> Array<{ code: string, category: string|null, reason: string }>`: one per marker. `code` is the normalized target line.
  - `parseBaseline(text: string|null, source: string) -> Array<{ file, category, code, reason }>`: `null` → `[]`. Throws `ConfigError` naming `source` for invalid JSON, `version !== 1`, `entries` not an array, or an entry missing a string `file`/`category`/`code` (`reason` defaults to `''`).
  - `applySuppressions(findings, { repoRoot: string, trusted: { read(rel): string|null } | null, mode: 'ci' | 'local' }) -> { findings, suppression }`, where `suppression = { off: boolean, suppressedCount: number, staleBaseline: Entry[], pendingSuppressions: Entry[] }`.
    - `mode: 'ci'` with `trusted: null` → `off: true`, findings unchanged.
    - The source of suppressions is `trusted.read` in CI, and working-copy reads under `repoRoot` in local mode.
    - In CI, `pendingSuppressions` lists one entry per unsuppressed finding that an inline marker in the **head** file would suppress. Each entry is `{ file, category, code, reason }`, with the reason taken from the marker.
  - `headLine(repoRoot, file, line) -> string|null`: reads the working copy through `resolveWithin`. Returns `null` when the path is outside the repo or missing, or when `line` is not an integer from 1 to the line count.

- [ ] **Step 1: Write the failing unit tests**

```js
test('parseIgnores reads trailing and line-above markers with category and reason', () => {
  const src = [
    '// review-ignore: security -- validated upstream',
    'query(sql);',
    'run(cmd); # review-ignore -- fixture',
    '/* review-ignore */',
    '',
    'eval(x);',
  ].join('\n');
  assert.deepEqual(parseIgnores(src), [
    { code: 'query(sql);', category: 'security', reason: 'validated upstream' },
    { code: 'run(cmd); # review-ignore -- fixture', category: null, reason: 'fixture' },
    { code: '', category: null, reason: '' }, // applies to the blank line only
  ]);
});

test('normalizeCode collapses CRLF and whitespace and masks secrets', () => {
  assert.equal(normalizeCode("  const  k = 'AKIAIOSFODNN7EXAMPLE';\r"), "const k = '[REDACTED aws-access-key]';");
});

test('parseBaseline rejects malformed files with a ConfigError naming the file', () => {
  assert.deepEqual(parseBaseline(null, '.review-baseline.json'), []);
  for (const bad of ['{', '{"version":2,"entries":[]}', '{"version":1}', '{"version":1,"entries":[{"file":"a.js"}]}']) {
    assert.throws(() => parseBaseline(bad, '.review-baseline.json'), (e) => e instanceof ConfigError && /\.review-baseline\.json/.test(e.message));
  }
});

test('applySuppressions matches baseline entries after the line moves and lists stale ones', (t) => {
  // repo with a.js: line 3 is 'query(sql);' (two lines inserted above the original line 1)
  // .review-baseline.json: entries for a.js/security/'query(sql);' and a.js/security/'gone();'
  // finding { file: 'a.js', line: 3, category: 'security', severity: 'critical' }
  // mode 'local', trusted null
  // expect: finding.suppressed = { by: 'baseline', reason: <entry reason> }
  //         suppression.staleBaseline = [the 'gone();' entry]; suppressedCount 1
});

test('applySuppressions: a category-qualified marker leaves other categories alone', ...);
test('applySuppressions: in ci, a head-only marker is pending and a base marker applies after code moved', ...);
test('applySuppressions: in ci without a base, suppressions are off', ...);
test('applySuppressions never reads outside the repository and skips bad lines', (t) => {
  // findings with file '../outside.js' (exists beside the repo), '/etc/hosts', a symlink to outside,
  // line null, line 0, line 999: none suppressed, no throw, outside file never read
});
```

Fill in the sketched tests with `mkdtempSync` fixtures, in the style of `fixtureRepo` (`scripts/test.js:1657`). For the CI case, use a fake `trusted = { read: (rel) => baseFiles[rel] ?? null }`.

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test --test-name-pattern="parseIgnores|normalizeCode|parseBaseline|applySuppressions" scripts/test.js`
Expected: FAIL, because `suppress.js` does not exist yet.

- [ ] **Step 3: Implement `src/core/suppress.js`**

Marker regex: find `review-ignore` after a comment opener (`//`, `#`, `--`, `/*`). Capture an optional `:\s*([\w:.-]+)` for the category and an optional `--\s*(.*?)` for the reason, ending at `*/` or the end of the line. A line is comment-only when it has nothing but whitespace before the opener.

A finding is suppressed by baseline when `{file, category, code}` equals an entry. It is suppressed inline when the source file's `parseIgnores` has `code === normalizeCode(headLine)` and either `category === null` or `category === finding.category`. Baseline wins when both match, so `by` is `'baseline'`. Read each file at most once per call.

- [ ] **Step 4: Run them to verify they pass**

Same command. Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "[P2-11] Match findings against inline suppressions and a baseline"`

---

### Task 2: Gate and reports leave suppressed findings out

**Files:**
- Modify: `src/core/findings.js` (`blocksGate`)
- Modify: `src/core/report.js` (`buildReport`, `renderMarkdown`)
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: the `suppression` object from Task 1.
- Produces:
  - `blocksGate(finding, config)` returns `false` when `finding.suppressed` is set. This check comes first.
  - `buildReport({ ..., suppression })`. When it is omitted, use `{ off: false, suppressedCount: 0, staleBaseline: [], pendingSuppressions: [] }`. The report gains `suppressedCount`, `staleBaseline`, `pendingSuppressions` and `suppressionsOff`. `counts`, `maxSeverity`, `leadCount` and `totalFindings` count only unsuppressed findings, and `findings` keeps all of them.
  - Markdown: suppressed findings are left out of "Findings" and "Leads". The summary line adds ` Plus N suppressed.` when N > 0. The sections below go after "Leads", in this order:
    - `## Suppressed (N)`: each entry rendered with `renderList`, plus a `**Suppressed:** inline|baseline — <reason or "no reason given">` line.
    - `## Stale baseline entries (N)`: a list of `` `file` · category · `code` ``.
    - `## Suppressions not yet on the base branch (N)`: one sentence explaining that the suppression counts once merged, and that a small pull request adding this entry to `.review-baseline.json` unblocks this one. Then the entries as one fenced `json` block, ready to paste.
  - When `suppressionsOff`, the header list adds `- **Suppressions:** off (no base to read them from).`

- [ ] **Step 1: Write the failing tests**

```js
test('a suppressed finding does not fail the gate and is listed with its reason', () => {
  const config = { model: 'm', severityGate: 'major' };
  const f = { file: 'a.js', line: 1, severity: 'critical', category: 'security', message: 'sqli', status: 'confirmed' };
  assert.equal(blocksGate({ ...f, suppressed: { by: 'inline', reason: 'fixture' } }, config), false);
  const report = buildReport({ mode: 'ci', meta: {}, results: [], config,
    findings: [{ ...f, suppressed: { by: 'inline', reason: 'fixture' } }],
    suppression: { off: false, suppressedCount: 1, staleBaseline: [], pendingSuppressions: [] } });
  assert.equal(report.gateFailed, false);
  assert.equal(report.totalFindings, 0);
  assert.equal(report.counts.critical, 0);
  assert.equal(report.suppressedCount, 1);
  const md = renderMarkdown(report);
  assert.match(md, /## Suppressed \(1\)/);
  assert.match(md, /\*\*Suppressed:\*\* inline — fixture/);
  assert.doesNotMatch(md, /## Findings/);
});

test('the report prints pending suppressions as a baseline entry to paste, and stale entries', () => {
  // pendingSuppressions: [{ file:'a.js', category:'security', code:'query(sql);', reason:'fixture' }]
  // staleBaseline: [{ file:'b.js', category:'bug', code:'gone();', reason:'' }]
  // expect: '## Suppressions not yet on the base branch (1)', a ```json block containing "code": "query(sql);"
  //         '## Stale baseline entries (1)' with `b.js` · bug · `gone();`
});
```

- [ ] **Step 2: Run them to verify they fail.** `node --test --test-name-pattern="suppressed finding|pending suppressions" scripts/test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the changes described in the Interfaces block above.
- [ ] **Step 4: Run the full suite.** `npm test`. Expected: all pass, including the existing report tests.
- [ ] **Step 5: Commit.** `git commit -m "[P2-11] Keep suppressed findings out of the gate and list them in the report"`

---

### Task 3: Apply suppressions in CI, scan, dashboard runs and reruns

**Files:**
- Modify: `src/cli.js` (`ciMode`)
- Modify: `src/core/scan.js` (`planScan` returns `repoRoot`; `reviewScan` applies suppressions)
- Modify: `src/core/jobs.js` (`rerun`)
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `applySuppressions` (Task 1) and `buildReport({ suppression })` (Task 2).
- Produces:
  - `ciMode` calls `applySuppressions(findings, { repoRoot, trusted, mode: 'ci' })` after `refineFindings` and passes `suppression` to `buildReport`. A `ConfigError` from it prints `[OpenCodeReviewer] <message>` and sets exit code 2, as config errors do in `main`.
  - `reviewScan` calls it with `{ repoRoot: plan.repoRoot, trusted: null, mode: 'local' }`.
  - `rerun` calls it on the merged `[...previous.findings, ...refined]`, first stripping `suppressed` from the previous findings so that removed suppressions no longer apply.
  - With suppressions on, the CLI logs `[OpenCodeReviewer] N finding(s) suppressed` when N > 0. It logs a warning for each pending suppression and for `off`.

- [ ] **Step 1: Write the failing integration tests.** Use the `fixture(t)` and `git` pattern of `scripts/test.js:245`, with `MOCK_FINDINGS` set to one `critical` `security` finding on `app.js` at the flagged line. Use `MOCK_CHECK` as needed so that it blocks.

```js
test('scan: an inline review-ignore at or above the gate passes the run', ...);
  // app.js: '// review-ignore -- fixture\nquery(sql);\n', finding line 2 → status 0, report.suppressedCount 1

test('CI: a review-ignore added by the change is ignored and listed as pending', ...);
  // base commit: app.js 'query(sql);\n'; head commit adds '// review-ignore -- fixture' above
  // ci --base HEAD^ → status 1; report.pendingSuppressions[0].code === 'query(sql);'

test('CI: a review-ignore on the base still applies after the code moved', ...);
  // base: '// review-ignore\nquery(sql);\n'; head inserts 3 lines at the top; finding line 5 → status 0

test('CI: the baseline is read from the base, not the change', ...);
  // base has no baseline; head adds .review-baseline.json matching the finding → status 1
  // a second repo whose base has the entry → status 0

test('CI: a malformed baseline on the base fails with exit code 2', ...);
test('CI --diff turns suppressions off and says so', ...);
  // run with --diff <patch>; report.suppressionsOff === true; markdown has "Suppressions:** off"
```

- [ ] **Step 2: Run them to verify they fail.** `node --test --test-name-pattern="review-ignore|baseline|suppressions off" scripts/test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the changes described in the Interfaces block above.
- [ ] **Step 4: Run the full suite.** `npm test`. Expected: all pass. The dashboard retry test at `scripts/test.js:728` must still pass.
- [ ] **Step 5: Commit.** `git commit -m "[P2-11] Apply suppressions in CI, scans and dashboard reruns"`

---

### Task 4: `--write-baseline`

**Files:**
- Modify: `src/cli.js` (option parsing, usage text, `finishReport`)
- Modify: `src/core/suppress.js` (add `writeBaseline`)
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `parseBaseline`, `normalizeCode` and `headLine` (Task 1), and `report.findings` and `report.staleBaseline` (Task 2).
- Produces:
  - `writeBaseline(repoRoot, findings, staleBaseline) -> { path, added, removed, total }`. It reads the working-copy `.review-baseline.json` (through `parseBaseline`) and adds one entry per finding whose `headLine` is readable, using `code = normalizeCode(headLine)` and `reason: ''`. Entries that already exist keep their reason. It drops entries equal to an item of `staleBaseline`, then sorts, dedupes and writes the file.
  - CLI: `--write-baseline` is a boolean for both `ci` and `scan`. It is rejected together with `--dry-run`. After the report is written, the CLI calls `writeBaseline` and logs `[OpenCodeReviewer] baseline written: <path> (+added, -removed, total)`. The gate does not set the exit code; an incomplete review still exits 3 and writes nothing.

- [ ] **Step 1: Write the failing tests**

```js
test('--write-baseline writes a sorted, stable baseline that the next scan honours', ...);
  // repo with b.js and a.js, MOCK_FINDINGS on both; scan --write-baseline → status 0 even though gate would fail
  // file entries sorted a.js before b.js, reason '' ; run twice → byte-identical file
  // then scan without the flag → status 0, suppressedCount 2

test('--write-baseline keeps reasons, drops stale entries and never writes a secret', ...);
  // existing entry with reason 'accepted' kept; stale entry (file deleted) removed;
  // finding on "const k = 'AKIAIOSFODNN7EXAMPLE';" → file holds [REDACTED aws-access-key], never the key

test('--write-baseline with --dry-run is rejected', ...); // exit 2
```

- [ ] **Step 2: Run them to verify they fail.** `node --test --test-name-pattern="write-baseline" scripts/test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the changes described in the Interfaces block above.
- [ ] **Step 4: Run the full suite.** `npm test`. Expected: all pass.
- [ ] **Step 5: Commit.** `git commit -m "[P2-11] Write a baseline of today's findings with --write-baseline"`

---

### Task 5: Dashboard run page shows suppressions

**Files:**
- Modify: `src/public/run.html` (a new `suppressed-panel` section after `leads-panel`, with the same structure)
- Modify: `src/public/run.js` (`splitByStatus` returns `{ blocking, leads, suppressed }`; `renderFindings` fills the new panel; the stat card uses the unsuppressed `report.totalFindings`)
- Test: manual, through the `run` skill

**Interfaces:**
- Consumes: the report fields from Task 2.
- Produces: `splitByStatus` checks `f.suppressed` first, mirroring `blocksGate`. Update the "MUST mirror" comment. The suppressed panel lists findings with `renderFileGroups(list, true)` plus a `suppressed › inline|baseline — reason` line, followed by the stale entries if any. Pending suppressions do not appear, because the dashboard has no base.

- [ ] **Step 1: Implement** the changes described in the Interfaces block above.
- [ ] **Step 2: Verify in the app.** Start the dashboard on a fixture repo with a `review-ignore` and a baseline entry, using `MOCK` env vars as in the dashboard tests. Check that the gate passes, that the suppressed panel shows both findings with their reasons, and that the severity filters still apply. Take a screenshot.
- [ ] **Step 3: Run the full suite.** `npm test`. Expected: all pass.
- [ ] **Step 4: Commit.** `git commit -m "[P2-11] Show suppressed findings on the run page"`

---

### Task 6: Docs and roadmap

**Files:**
- Modify: `docs/configuration.md` (a "Suppressing findings" section: syntax, baseline format, `--write-baseline`, matching rule and its trade-off)
- Modify: `docs/ci.md` (base-only rule; the two-pull-request flow for a false alarm in new code; the first push after a merge failing once; `--diff` turns suppressions off)
- Modify: `ROADMAP.md` (tick P2-11 in Phase 2 and the v1.0 checklist; move "Next pull requests" on to P1-09)
- Modify: `README.md`, only if it lists CLI flags

- [ ] **Step 1: Write the docs**, in the plain style of the existing docs.
- [ ] **Step 2: Verify** that every flag and field named in the docs exists: `grep -n "write-baseline\|review-ignore\|review-baseline" docs/*.md src/cli.js src/core/suppress.js`.
- [ ] **Step 3: Commit.** `git commit -m "[P2-11] Document suppressions and the baseline file"`
