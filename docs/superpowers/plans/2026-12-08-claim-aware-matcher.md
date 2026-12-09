# Claim-Aware Matcher Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The eval matcher credits a finding to a planted bug only when it is near the bug and its cited rule or CWE fits it, and eval runs save what they scored so they can be re-scored.

**Architecture:** `matchReport` (`scripts/eval/match.js`) gains a claim check after the location window, driven by a shared `benchmark/cwe-classes.json`. `runEval` is split into scanning and a pure `scoreRuns`, which `scripts/eval/rescore.js` reuses on a saved results file. The shop eval is then re-run and scored with both matchers.

**Tech Stack:** Node.js ESM, `node --test` (`npm test` runs `scripts/test.js`).

**Spec:** `docs/superpowers/specs/2026-12-08-claim-aware-matcher-design.md`

## Global Constraints

- A finding is credited only when it is in the bug's location window **and** its claim fits the bug.
- A qualifying finding on a bug's line whose claim does not fit is a **false alarm**.
- Fit: when the bug and the finding both have a rule, the rule decides (they share an `R<number>` id). Otherwise the finding's `cwe` must map to the bug's `class` via the table; the bug's own `cwe` always maps to its class. A finding with neither does not fit.
- Rule ids are read as a list (`"R4, R5"`); CWE ids compare as numbers (`CWE-862`, `cwe-862`, `862` are equal).
- Several bugs in the window: the nearest bug whose claim fits is credited, ties on id.
- Decoys stay location-only.
- Rejection reasons, exact formats: `rule R3 ≠ R9`, `CWE-400 not in access-control`, `no rule or CWE`.
- A ground-truth `class` missing from `benchmark/cwe-classes.json` is an error when the eval starts.
- Saved findings are trimmed to: file, line, severity, category, status, rule, cwe, message, checkedReason.
- Scoring stays deterministic: the same findings always give the same numbers.

## Review Focus

1. A finding `rule` written loosely (`"r9"`, `"R9 (shipping)"`, `"R3, R9"`) — every `R<n>` id in it counts. Test in Task 1.
2. A `cwe` written as `"CWE-862: Missing Authorization"` or as a number — the leading number is used. Test in Task 1.
3. Paired recall on the fixed version uses the same claim check, so a wrong claim on the fixed version is a false alarm too. Test in Task 1.
4. `rescore.js` given a results file written before this change (no `findings`) — a clear error naming the file, exit 1, nothing written. Test in Task 2.
5. A rejected finding that is also on a decoy keeps both `rejectedFrom` and `decoy`. Test in Task 1.

---

### Task 1: Claim check in the matcher

**Files:**
- Create: `benchmark/cwe-classes.json`
- Modify: `scripts/eval/match.js`
- Modify: `scripts/eval/run.js` (`demotedFindings` only)
- Test: `scripts/test.js` (the "P1-03 eval: deterministic matcher" section and the `demotedFindings` test)

**Interfaces:**
- Produces: `matchReport(findings, groundTruth, { window = DEFAULT_WINDOW, version = 'vulnerable', claims = true, cweClasses = {} })` → same shape as today; `falseAlarms[i]` gains `rejectedFrom: string | null` and `rejectReason: string | null`.
- Produces: `checkCweClasses(groundTruth, cweClasses)` in `match.js` → throws `Error("benchmark/cwe-classes.json has no entry for class: <a>, <b>")` listing every missing class; returns nothing.
- Produces: `demotedFindings(findings, gt, { window, version, run, cweClasses })` — passes `cweClasses` through, so `vuln` is set only when the claim fits.

- [ ] **Step 1: Create `benchmark/cwe-classes.json`** with exactly these entries (a class → list of CWE ids):

```json
{
  "access-control": ["CWE-266", "CWE-269", "CWE-284", "CWE-285", "CWE-566", "CWE-639", "CWE-862", "CWE-863", "CWE-915"],
  "information-disclosure": ["CWE-200", "CWE-359", "CWE-524", "CWE-532", "CWE-538"],
  "authentication": ["CWE-287", "CWE-288", "CWE-290", "CWE-294", "CWE-306", "CWE-307", "CWE-384", "CWE-613", "CWE-620", "CWE-640"],
  "cryptography": ["CWE-208", "CWE-327", "CWE-328", "CWE-345", "CWE-347", "CWE-385", "CWE-916"],
  "race-condition": ["CWE-362", "CWE-366", "CWE-367", "CWE-820", "CWE-821"],
  "business-logic": ["CWE-20", "CWE-770", "CWE-799", "CWE-837", "CWE-840", "CWE-841", "CWE-1284"],
  "injection": ["CWE-74", "CWE-77", "CWE-89", "CWE-90", "CWE-116", "CWE-564", "CWE-943"],
  "path-traversal": ["CWE-22", "CWE-23", "CWE-35", "CWE-36", "CWE-73"],
  "ssrf": ["CWE-918"],
  "prototype-pollution": ["CWE-471", "CWE-1321"],
  "rce": ["CWE-78", "CWE-94", "CWE-95", "CWE-502", "CWE-913"],
  "chain": []
}
```

- [ ] **Step 2: Make the existing location tests explicit.** In the three `matchReport:` tests, `eval matcher does not credit a not_reproduced finding as a hit`, and the existing `demotedFindings` test, pass `claims: false` (they test location behaviour; their fixtures cite no rule or CWE).

- [ ] **Step 3: Write the failing tests** (in the matcher section; fixture bugs carry `rule`/`cwe` as below):

```js
const CLAIM_GT = {
  vulnerabilities: [
    { id: 'S20', class: 'business-logic', cwe: 'CWE-841', rule: 'R9', locations: [{ file: 'o.js', lines: [150, 153] }] },
    { id: 'S04', class: 'access-control', cwe: 'CWE-862', rule: 'R3', locations: [{ file: 'o.js', lines: [157, 158] }] },
    { id: 'S11', class: 'injection', cwe: 'CWE-89', locations: [{ file: 'p.js', lines: [20, 20] }] },
    { id: 'C1', class: 'chain', rule: 'R4, R5', locations: [{ file: 'q.js', lines: [5, 5] }] },
  ],
  decoys: [{ id: 'D1', locations: [{ file: 'o.js', lines: [149, 149] }] }],
};
const CWE = JSON.parse(readFileSync('benchmark/cwe-classes.json', 'utf8'));
const claim = (file, line, over) => find(file, line, { rule: null, cwe: null, ...over });
const opts = { cweClasses: CWE };
```

- `matchReport: a wrong rule on a bug's line is a false alarm` — `claim('o.js', 152, { rule: 'R3' })` alone (S04 at 157–158 is 5 lines away, outside the window): `caughtVulnIds` = `[]`, `hits` = 0, `qualifyingCount` = 1, `falseAlarms[0].rejectedFrom` = `'S20'`, `falseAlarms[0].rejectReason` = `'rule R3 ≠ R9'`.
- `matchReport: the bug's rule credits a finding whatever its CWE` — `claim('o.js', 151, { rule: 'R9', cwe: 'CWE-89' })` → `caughtVulnIds` = `['S20']`.
- `matchReport: without a bug rule the CWE class decides` — `claim('p.js', 20, { rule: 'R2', cwe: 'CWE-943' })` → `['S11']`; `claim('p.js', 20, { cwe: 'CWE-400' })` → `[]` with `rejectReason` = `'CWE-400 not in injection'`.
- `matchReport: a finding with no rule and no CWE does not fit` — `claim('o.js', 151, {})` → `[]`, `rejectReason` = `'no rule or CWE'`.
- `matchReport: the nearest bug that fits is credited` — `claim('o.js', 155, { rule: 'R3' })` (S20 is 2 away, S04 is 2 away; only S04 fits) → `['S04']`; `claim('o.js', 154, { rule: 'R12' })` → `[]` with `rejectedFrom` = `'S20'` (nearest, 1 away).
- `matchReport: a chain bug is credited from any of its rules` — `claim('q.js', 5, { rule: 'R5' })` → `['C1']`.
- `matchReport: loosely written rules and CWEs are parsed` — `claim('o.js', 151, { rule: 'r9 (shipping)' })` → `['S20']`; `claim('o.js', 151, { rule: 'R3, R9' })` → `['S20']`; `claim('p.js', 20, { cwe: 'CWE-89: SQL Injection' })` → `['S11']`; `claim('p.js', 20, { cwe: 89 })` → `['S11']`.
- `matchReport: a rejected finding on a decoy keeps both` — `claim('o.js', 149, { rule: 'R3' })` → `falseAlarms[0]` has `rejectedFrom: 'S20'` and `decoy: 'D1'`; `decoyHitIds` = `['D1']`.
- `matchReport: the fixed version uses the same claim check` — with `{ ...opts, version: 'fixed' }`, `claim('o.js', 152, { rule: 'R3' })` → `caughtVulnIds` = `[]`, one false alarm with `rejectedFrom: 'S20'`.
- `matchReport: claims: false matches on location alone` — `claim('o.js', 152, { rule: 'R3' })` with `{ claims: false }` → `['S20']`, and no false alarm has `rejectedFrom` set (it is `null`).
- `checkCweClasses names every class missing from the table` — `assert.throws(() => checkCweClasses({ vulnerabilities: [{ class: 'xss' }, { class: 'csrf' }, { class: 'ssrf' }] }, CWE), /no entry for class: csrf, xss/)` (sorted); `checkCweClasses(JSON.parse(readFileSync('benchmark/cases/shop/ground-truth.json','utf8')), CWE)` does not throw.
- `demotedFindings names a bug only when the claim fits` — a not_reproduced finding at S20's line citing R3 gives `vuln: null`; citing R9 gives `vuln: 'S20'`.

- [ ] **Step 4: Run to verify they fail**

Run: `npm test 2>&1 | grep -E "^not ok|^# (pass|fail)"`
Expected: the new tests fail (`checkCweClasses` is not exported; claims are ignored); the updated location tests pass.

- [ ] **Step 5: Implement in `scripts/eval/match.js`.** `nearest` becomes a scan that collects the in-window bugs sorted by distance then id; the first that fits is credited, else the first is `rejectedFrom` with its reason. `ranges` carries `rule`, `cwe`, `class` along. Helpers (unexported): `ruleIds(value) -> string[]` (every `/R(\d+)/gi` as `R<n>`), `cweNumber(value) -> number | null` (first integer in the string or the number). A rule mismatch reason lists the finding's ids and the bug's ids joined with `", "`. In the CWE branch, a finding with no CWE gives `no rule or CWE`; a CWE outside the class gives `CWE-<n> not in <class>`. With `claims: false`, behaviour is today's and `rejectedFrom`/`rejectReason` are `null`. Update the file's header comment ("by location and claim"). Pass `cweClasses` through `demotedFindings` in `run.js`.

- [ ] **Step 6: Run the suite**

Run: `npm test`
Expected: all tests pass.

- [ ] **Step 7: Commit**

```bash
git add benchmark/cwe-classes.json scripts/eval/match.js scripts/eval/run.js scripts/test.js
git commit -m "[P1-09] Credit a finding only when its claim fits the bug"
```

---

### Task 2: Save scored findings, report rejections, re-score saved runs

**Files:**
- Modify: `scripts/eval/run.js`
- Modify: `scripts/eval/results.js`
- Create: `scripts/eval/rescore.js`
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `matchReport(..., { claims, cweClasses })`, `checkCweClasses` from Task 1.
- Produces in `run.js`:
  - `loadCweClasses() -> object` — reads `benchmark/cwe-classes.json` under the repo root.
  - `trimFinding(f) -> object` — keeps exactly file, line, severity, category, status, rule, cwe, message, checkedReason.
  - `scoreRuns(scans, gt, { window, cweClasses, claims = true }) -> { aggregate, perVuln, falseAlarms, demoted, rejected, perRun }` where `scans` is `[{ timeMs, vulnerable: Report, fixed: Report }]` and `Report` is `{ findings, meta: { reviewedFiles, truncatedFiles }, usage }`. `rejected` is `{ [bugId]: count }` over vulnerable-version false alarms with `rejectedFrom`, keys sorted.
  - `runEval` calls `checkCweClasses` before scanning, then `scoreRuns`, and the results object gains `matcher: 'claim'`, `rejected`, and `findings: scans` with every finding passed through `trimFinding` (meta keeps `reviewedFiles`/`truncatedFiles`, `usage` kept whole).
- Produces in `rescore.js`: `rescore(results, gt, { cweClasses, claims = true }) -> results` — a new results object with the same `case`, `model`, `runs`, `window`, `generatedAt` and `findings`, freshly scored fields, `matcher: 'claim' | 'location'`, and `rescoredAt` (ISO time). Throws `Error("<label> has no saved findings; it was written before P1-09 and cannot be re-scored")` when `results.findings` is missing; the CLI passes the file path as label.
- CLI: `node scripts/eval/rescore.js <results.json> [--location-only] [--case-dir <dir>] [--out <dir>]`. Ground truth comes from `--case-dir`, else `benchmark/cases/<results.case>`. Prints `formatTable`; writes with `writeResults` only when `--out` is given. Errors print the message and exit 1.
- `formatTable` adds one line after "Fixed false alarms": `  Matcher:       claim (rejected on a bug's line: SHOP-20 ×3, SHOP-04 ×1)`, or `(none rejected)`, or `  Matcher:       location only`. A results object without `matcher` prints no Matcher line.

- [ ] **Step 1: Write the failing tests**

- `scoreRuns counts rejected findings per bug on the vulnerable version` — two scans, each with a vulnerable finding citing R3 on S20's line (use `CLAIM_GT` from Task 1) → `rejected` deep-equals `{ S20: 2 }`; a fixed-version rejection is not counted there.
- `trimFinding keeps only the scored fields` — an object with extra `suggestion`, `id`, `evidence` returns exactly the nine keys.
- `rescore reproduces the numbers of the run that saved the findings` — build `scans` by hand (a few findings, `meta: { reviewedFiles: ['o.js','p.js'], truncatedFiles: [] }`, `usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.01 }`), build a results object the way `runEval` does (`scoreRuns` plus `findings: scans`), round-trip it through `JSON.parse(JSON.stringify(...))`, then `rescore(it, CLAIM_GT, { cweClasses: CWE })`: `aggregate`, `perVuln`, `falseAlarms`, `demoted` and `rejected` deep-equal the original's.
- `rescore --location-only credits the wrong claim again` — the hand-built scans include a vulnerable finding citing R3 on S20's line and nothing else near S20; same object with `claims: false` → `aggregate.recall` is higher than the claim result's, `matcher` = `'location'`, `rejected` = `{}`.
- `rescore refuses a results file without saved findings` — `assert.throws(() => rescore({ case: 'shop' }, CLAIM_GT, { cweClasses: CWE }), /cannot be re-scored/)`; and the CLI on a temp copy of `benchmark/eval-results/2026-12-04T16-45-19-199Z.json` with `--out <tmp>/out` exits 1, prints that file's path in stderr, and `<tmp>/out` does not exist.
- `formatTable shows the matcher and rejections` — results with `matcher: 'claim', rejected: { 'SHOP-20': 3, 'SHOP-04': 1 }` include `Matcher:       claim (rejected on a bug's line: SHOP-04 ×1, SHOP-20 ×3)`; `rejected: {}` gives `(none rejected)`; `matcher: 'location'` gives `location only`; no `matcher` gives no `Matcher:` line.

- [ ] **Step 2: Run to verify they fail**

Run: `npm test 2>&1 | grep -E "^not ok|^# (pass|fail)"`
Expected: the new tests fail (missing exports / module).

- [ ] **Step 3: Implement** `loadCweClasses`, `trimFinding`, `scoreRuns` and the `runEval` changes in `run.js` (`runEval` collects `scans` in its loop, then scores once), `rescore.js` (pure `rescore` export plus the CLI guarded like `run.js`'s `main`), and the `formatTable` line in `results.js`. Rejections in the Matcher line are listed by bug id, sorted.

- [ ] **Step 4: Run the suite**

Run: `npm test`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add scripts/eval/run.js scripts/eval/results.js scripts/eval/rescore.js scripts/test.js
git commit -m "[P1-09] Save scored findings and re-score saved eval runs"
```

---

### Task 3: Re-run the shop eval and document the matcher (controller)

Runs the real model with the user's credentials (about $1.10), so the controller does this task itself.

**Files:**
- Modify: `benchmark/eval-results/README.md` ("How a finding is credited", baselines row and note)
- Create: `benchmark/eval-results/<timestamp>.json`, plus `latest.json` overwritten
- Modify: `ROADMAP.md` (tick P1-09 in Phase 1 and the v1.0 checklist; Next pull requests start at P10-06)

- [ ] **Step 1: Run** `node scripts/eval/run.js --case shop --runs 3 --model deepseek/deepseek-flash` (the model of the 2026-12-04 snapshot). Expected: a table with `Matcher:       claim (...)`, and new `latest.json` + timestamped file.
- [ ] **Step 2: Score the same runs location-only:** `node scripts/eval/rescore.js benchmark/eval-results/latest.json --location-only`. Record both tables.
- [ ] **Step 3: Update `benchmark/eval-results/README.md`:** rewrite "How a finding is credited" for the claim check (rule decides when both cite one, else CWE class from `benchmark/cwe-classes.json`, else no credit; a wrong claim on a bug's line is a false alarm with `rejectedFrom`/`rejectReason`; decoys location-only; `rescore.js` and `--location-only`). Add a baselines row for this run and a note with three columns of numbers: 2026-12-04 (location), this run location-only, this run claim-aware, naming which bugs lost credit and why.
- [ ] **Step 4: Tick P1-09** in `ROADMAP.md` (both places) and make P10-06 first under "Next pull requests".
- [ ] **Step 5: Run** `npm test`; expected all pass. **Commit**:

```bash
git add benchmark/eval-results ROADMAP.md
git commit -m "[P1-09] Re-score the shop eval with the claim-aware matcher"
```
