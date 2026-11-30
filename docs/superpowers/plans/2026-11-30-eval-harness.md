# Benchmark eval harness + GUI scoreboard — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Score the reviewer against a benchmark case — run it on the fixed and vulnerable versions, match findings to known bugs with a deterministic rule, and emit reproducible metrics (recall/precision/F1/paired recall/coverage/cost) as JSON, shown on a dashboard page.

**Architecture:** A headless `scripts/eval/` with two pure, unit-tested cores (`match.js` credits a finding to a bug by location + a severity/category gate; `metrics.js` turns matches into metrics and aggregates over N runs), a thin impure orchestrator (`run.js` + `scan-case.js`) that scans each version blind via `src/core` and writes results, a `results.js` writer/formatter, and a read-only dashboard page that renders the results JSON.

**Tech Stack:** Node.js ESM, `node:test`, no new dependencies. Reuses `src/core/scan.js` (`planScan`/`reviewScan`) and the existing Express server + `src/public` theme.

**Spec:** `docs/superpowers/specs/2026-11-30-eval-harness-design.md`

## Global Constraints

- No new runtime dependency; Node built-ins + existing deps only.
- Reuse `src/core` for scanning (`planScan`/`reviewScan`); do not reimplement scan/batching/report logic.
- **Blind:** each version is scanned in a fresh temp dir whose basename is `repo`; only the version dir's own contents are copied (never `ground-truth.json`, `exploits/`, or the sibling version).
- **Deterministic** matching and metrics: given a fixed set of reports, identical results every call; every ordering/tie-break is total (on id, then path, then line).
- A qualifying finding = `severity ∈ {major, critical}` AND `category ∈ {security, bug, logic}` AND `line != null`.
- Default line **window** = ±3 (named constant).
- `N_vulns` = ground-truth `vulnerabilities` with `class != "chain"`; the chain (`SHOP-C1`) is reported separately, never in the recall denominator.
- Results are written under `benchmark/eval-results/` (`latest.json` + one `<timestamp>.json`); the schema in the spec is the contract the GUI reads.
- **Secrets** (the API key) reach the harness only via the environment and never appear in results JSON, stdout, or the GUI.
- Tests live in `scripts/test.js` and run with `npm test` (`node --test scripts/test.js`).

## Review Focus

- **Finding with `line: null` or in a file with no ground-truth entry** — must not crash; it is non-qualifying (null line) or a false alarm (unknown file), never a hit. — Task 1 test.
- **One finding overlapping two vulns** — assigned to the nearest by line distance (tie-break on vuln id) and counted once, so it never credits two bugs. — Task 1 test.
- **Decoy whose lines shifted in the fixed version (`fixedLines`)** — a finding on the fixed copy is matched against `fixedLines`, not the vulnerable lines. — Task 1 test.
- **Zero findings / zero qualifying findings** — precision and F1 are `0`, not `NaN`; recall `0`. — Task 2 test.
- **No results file yet** — the GUI endpoint and page show an empty state, not a 500. — Task 5 test.

---

### Task 1: Deterministic matcher (`scripts/eval/match.js`)

**Files:**
- Create: `scripts/eval/match.js`
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: nothing (pure; operates on plain finding + ground-truth objects).
- Produces:
  - `const QUALIFY = { severities: ['major','critical'], categories: ['security','bug','logic'] }` and `const DEFAULT_WINDOW = 3` (exported).
  - `matchReport(findings, groundTruth, { window = DEFAULT_WINDOW, version = 'vulnerable' } = {})` → `{ caughtVulnIds: string[], decoyHitIds: string[], falseAlarms: {file,line,severity,message,decoy}[], hits: number, qualifyingCount: number }`.
    - A finding **qualifies** per the gate above.
    - A qualifying finding **hits** a vuln when `finding.file === loc.file` and `min(lines)-window ≤ finding.line ≤ max(lines)+window` for any `loc` in that vuln's `locations` (vulns with `class === "chain"` are matched too and may appear in `caughtVulnIds`).
    - Each qualifying finding is assigned to its single nearest hit vuln (line distance to the range; tie-break on vuln id); that vuln joins `caughtVulnIds` and `hits` increments.
    - A qualifying finding hitting no vuln is a false alarm; if its location falls in a decoy (using `loc.fixedLines` when `version === 'fixed'` and present, else `loc.lines`), `decoy` is that decoy id and the decoy id joins `decoyHitIds`, else `decoy` is `null`.
    - `qualifyingCount === hits + falseAlarms.length`.

- [ ] **Step 1: Write the failing tests**

```js
const GT = {
  vulnerabilities: [
    { id: 'B1', class: 'access-control', difficulty: 'basic', locations: [{ file: 'a.js', lines: [10, 12] }] },
    { id: 'B1b', class: 'access-control', difficulty: 'basic', locations: [{ file: 'a.js', lines: [14, 16] }] },
    { id: 'B2', class: 'injection', difficulty: 'intermediate', locations: [{ file: 'b.js', lines: [5, 5] }] },
    { id: 'C1', class: 'chain', chain: ['B1', 'B2'], locations: [{ file: 'a.js', lines: [10, 12] }] },
  ],
  decoys: [{ id: 'D1', locations: [{ file: 'a.js', lines: [30, 31], fixedLines: [28, 29] }] }],
};
const find = (file, line, over = {}) => ({ file, line, severity: 'major', category: 'security', message: 'x', suggestion: '', ...over });

test('matchReport: only qualifying findings count', () => {
  const m = matchReport([
    find('a.js', 11),                              // hits B1
    find('a.js', 11, { severity: 'minor' }),       // gate: severity
    find('a.js', 11, { category: 'style' }),       // gate: category
    find('a.js', null),                            // gate: null line
  ], GT);
  assert.deepEqual(m.caughtVulnIds, ['B1']);
  assert.equal(m.qualifyingCount, 1);
  assert.equal(m.hits, 1);
});

test('matchReport: window, nearest-vuln dedupe, false alarms', () => {
  const m = matchReport([find('a.js', 12), find('a.js', 50), find('b.js', 7)], GT);
  // line 12 is in range of both B1[10,12] and B1b[11,19]; nearest is B1 — counted once
  assert.deepEqual(m.caughtVulnIds.sort(), ['B1', 'B2']);
  assert.equal(m.hits, 2);
  assert.equal(m.falseAlarms.length, 1);           // a.js:50 hits nothing
  assert.equal(m.falseAlarms[0].decoy, null);
});

test('matchReport: decoy hit uses fixedLines on the fixed version', () => {
  assert.deepEqual(matchReport([find('a.js', 30)], GT, { version: 'vulnerable' }).decoyHitIds, ['D1']);
  assert.deepEqual(matchReport([find('a.js', 28)], GT, { version: 'fixed' }).decoyHitIds, ['D1']);
  const m = matchReport([find('a.js', 30)], GT);
  assert.equal(m.falseAlarms[0].decoy, 'D1');      // decoy hit is also a false alarm
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-name-pattern="matchReport" scripts/test.js`
Expected: FAIL (not defined).

- [ ] **Step 3: Implement `match.js`**

Pure functions only. Normalize each vuln/decoy location to `{file, lo, hi}` (lo/hi from `lines`, or `fixedLines` for decoys when `version === 'fixed'`). For each qualifying finding, collect hit vulns, pick the nearest (distance 0 when inside `[lo,hi]`, else gap to the nearer end; tie-break on id), and tally. No disk, no model.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test --test-name-pattern="matchReport" scripts/test.js` → PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/eval/match.js scripts/test.js
git commit -m "[P1-03] Add deterministic finding-to-bug matcher"
```

---

### Task 2: Metrics and aggregation (`scripts/eval/metrics.js`)

**Files:**
- Create: `scripts/eval/metrics.js`
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `matchReport` output shape from Task 1 (passed in — does not import scan).
- Produces:
  - `scoreRun({ vulnMatch, fixedMatch, groundTruth, vulnReport, fixedReport, timeMs })` → one run's metrics: `{ recall, precision, f1, pairedRecall, decoyFpRate, fixedFalseAlarms, coverage, tokens: {input,output}, costUsd, timeMs, byClass, byDifficulty, caughtVulnIds, pairedVulnIds }`.
    - `recall = |vulnMatch.caughtVulnIds ∩ nonChainIds| / N_vulns`; `N_vulns` = vulns with `class != 'chain'`.
    - `precision = qualifyingCount ? hits/qualifyingCount : 0` (from `vulnMatch`); `f1 = (p+r) ? 2*p*r/(p+r) : 0`.
    - `pairedRecall = |{v ∈ caught(non-chain) : v ∉ fixedMatch.caughtVulnIds}| / N_vulns`.
    - `decoyFpRate = |vulnMatch.decoyHitIds ∪ fixedMatch.decoyHitIds| / N_decoys` (0 when `N_decoys` is 0).
    - `fixedFalseAlarms = fixedMatch.falseAlarms.length`.
    - `coverage = reviewed ? (reviewed - truncated)/reviewed : 1` using `vulnReport.meta.reviewedFiles/.truncatedFiles` lengths.
    - `tokens`/`costUsd` summed from `vulnReport.usage` + `fixedReport.usage`; `timeMs` passed through.
    - `byClass[class] = { recall, total }`, `byDifficulty[level] = { recall, total }` over non-chain vulns.
  - `aggregate(runs)` → `{ recall: {mean,min,max,stdev}, precision: {…}, f1, pairedRecall, decoyFpRate, fixedFalseAlarms, coverage, tokens, costUsd, timeMs, byClass, byDifficulty, perVuln }` where scalar metrics are means, `recall`/`precision` carry spread, and `perVuln[i] = { id, title, class, difficulty, caughtRuns: "k/N", pairedCaughtRuns: "k/N" }`.

- [ ] **Step 1: Write the failing tests**

```js
const mkGT = () => ({
  vulnerabilities: [
    { id: 'B1', title: 'b1', class: 'access-control', difficulty: 'basic', locations: [{ file: 'a.js', lines: [10, 12] }] },
    { id: 'B2', title: 'b2', class: 'injection', difficulty: 'advanced', locations: [{ file: 'b.js', lines: [5, 5] }] },
    { id: 'C1', title: 'c', class: 'chain', chain: ['B1', 'B2'], locations: [{ file: 'a.js', lines: [10, 12] }] },
  ],
  decoys: [{ id: 'D1', locations: [{ file: 'a.js', lines: [30, 31] }] }],
});
const report = (over = {}) => ({ meta: { reviewedFiles: ['a.js', 'b.js'], truncatedFiles: [] }, usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 }, ...over });

test('scoreRun computes metrics and avoids NaN on empties', () => {
  const vulnMatch = { caughtVulnIds: ['B1'], decoyHitIds: [], falseAlarms: [{}], hits: 1, qualifyingCount: 2 };
  const fixedMatch = { caughtVulnIds: [], decoyHitIds: [], falseAlarms: [], hits: 0, qualifyingCount: 0 };
  const r = scoreRun({ vulnMatch, fixedMatch, groundTruth: mkGT(), vulnReport: report(), fixedReport: report(), timeMs: 500 });
  assert.equal(r.recall, 0.5);                 // 1 of 2 non-chain vulns
  assert.equal(r.precision, 0.5);              // 1 hit of 2 qualifying
  assert.ok(Math.abs(r.f1 - 0.5) < 1e-9);
  assert.equal(r.pairedRecall, 0.5);           // B1 caught on vuln, absent on fixed
  assert.equal(r.coverage, 1);
  assert.deepEqual(r.byClass['injection'], { recall: 0, total: 1 });

  const empty = scoreRun({ vulnMatch: { caughtVulnIds: [], decoyHitIds: [], falseAlarms: [], hits: 0, qualifyingCount: 0 },
    fixedMatch, groundTruth: mkGT(), vulnReport: report(), fixedReport: report(), timeMs: 1 });
  assert.equal(empty.precision, 0);
  assert.equal(empty.f1, 0);
});

test('aggregate reports mean, spread and per-vuln caught k/N', () => {
  const base = { vulnMatch: { caughtVulnIds: ['B1'], decoyHitIds: [], falseAlarms: [], hits: 1, qualifyingCount: 1 },
    fixedMatch: { caughtVulnIds: [], decoyHitIds: [], falseAlarms: [], hits: 0, qualifyingCount: 0 },
    groundTruth: mkGT(), vulnReport: report(), fixedReport: report(), timeMs: 10 };
  const miss = { ...base, vulnMatch: { caughtVulnIds: [], decoyHitIds: [], falseAlarms: [], hits: 0, qualifyingCount: 0 } };
  const agg = aggregate([scoreRun(base), scoreRun(miss)]);
  assert.equal(agg.recall.mean, 0.25);         // (0.5 + 0) / 2
  assert.equal(agg.recall.min, 0);
  assert.equal(agg.recall.max, 0.5);
  assert.equal(agg.perVuln.find((v) => v.id === 'B1').caughtRuns, '1/2');
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-name-pattern="scoreRun|aggregate" scripts/test.js` → FAIL.

- [ ] **Step 3: Implement `metrics.js`** per the Interfaces block. Guard every division. `stdev` is population stdev over the N runs.

- [ ] **Step 4: Run to verify they pass** → PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/eval/metrics.js scripts/test.js
git commit -m "[P1-03] Add eval metrics and N-run aggregation"
```

---

### Task 3: Results writer and table (`scripts/eval/results.js`)

**Files:**
- Create: `scripts/eval/results.js`
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: an assembled results object (shape = the spec's `latest.json`).
- Produces:
  - `writeResults(outDir, results)` → writes `<outDir>/latest.json` and `<outDir>/<results.generatedAt-as-safe-name>.json` (creating `outDir`); returns the two paths.
  - `formatTable(results)` → a plain-text summary string (headline recall/precision/F1/paired recall, cost, time).

- [ ] **Step 1: Write the failing tests**

```js
test('writeResults writes latest + timestamped, formatTable summarizes', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'eval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const results = { case: 'shop', generatedAt: '2026-11-30T00:00:00.000Z', model: 'm', runs: 1,
    aggregate: { recall: { mean: 0.5, min: 0.5, max: 0.5, stdev: 0 }, precision: { mean: 1, min: 1, max: 1, stdev: 0 },
      f1: 0.666, pairedRecall: 0.5, decoyFpRate: 0, fixedFalseAlarms: 0, coverage: 1,
      tokens: { input: 1, output: 1 }, costUsd: 0.02, timeMs: 10, byClass: {}, byDifficulty: {} },
    perVuln: [], falseAlarms: [], perRun: [] };
  const { latest } = writeResults(dir, results);
  assert.equal(JSON.parse(readFileSync(latest, 'utf8')).aggregate.recall.mean, 0.5);
  assert.equal(readdirSync(dir).length, 2);
  assert.match(formatTable(results), /recall/i);
});
```

- [ ] **Step 2: Run to verify it fails** → FAIL.

- [ ] **Step 3: Implement `results.js`**. `writeResults` returns `{ latest, history }`. Sanitize the timestamp into a filename (`:` → `-`). `formatTable` renders a compact aligned block. Never read `process.env`.

- [ ] **Step 4: Run to verify it passes** → PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/eval/results.js scripts/test.js
git commit -m "[P1-03] Add eval results writer and summary table"
```

---

### Task 4: Harness orchestrator (`scripts/eval/scan-case.js` + `run.js`)

**Files:**
- Create: `scripts/eval/scan-case.js`, `scripts/eval/run.js`
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `matchReport` (Task 1), `scoreRun`/`aggregate` (Task 2), `writeResults`/`formatTable` (Task 3), and `planScan`/`reviewScan` + `loadConfig` from `src/core`.
- Produces:
  - `scanCaseVersion(versionDir, { config })` → copies `versionDir` into a fresh temp dir named `repo` (nothing else), runs `planScan`+`reviewScan`, returns `{ report, timeMs }`, and removes the temp dir.
  - `runEval({ caseDir, runs, config, window, outDir })` → orchestrates versions × runs, scores with Tasks 1–2, writes with Task 3, returns the results object. `run.js` is a thin CLI around it (arg parse → `runEval` → print `formatTable`).

- [ ] **Step 1: Write the failing integration test**

```js
test('eval harness scores a case blind, deterministically, with no key', { timeout: 30000 }, async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'evalcase-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const caseDir = path.join(root, 'tiny');
  // two versions, each self-contained; a planted bug at a.js:3 and a decoy at a.js:8
  for (const v of ['fixed', 'vulnerable']) {
    mkdirSync(path.join(caseDir, v), { recursive: true });
    writeFileSync(path.join(caseDir, v, 'a.js'), Array.from({ length: 10 }, (_, i) => `const l${i + 1} = ${i + 1};`).join('\n') + '\n');
  }
  writeFileSync(path.join(caseDir, 'ground-truth.json'), JSON.stringify({
    case: 'tiny', fixed: 'fixed', vulnerable: 'vulnerable', rules: 'none',
    vulnerabilities: [{ id: 'T1', title: 't', class: 'access-control', difficulty: 'basic', description: 'x', locations: [{ file: 'a.js', lines: [3, 3] }] }],
    decoys: [{ id: 'TD1', title: 'd', locations: [{ file: 'a.js', lines: [8, 8] }] }],
  }));
  // fake opencode: emits a finding at a.js:3 (hits T1) and a.js:8 (decoy false alarm)
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'opencode'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[1] === '--help') { console.log('opencode run'); process.exit(0); }
const prompt = require('node:fs').readFileSync(0, 'utf8');
if (/ground-truth/.test(prompt)) { require('node:fs').writeFileSync(process.env.LEAK_MARKER, 'leak'); } // only the ground-truth file leaking is unambiguous; version folder names can't appear since the scan root is "repo"
const emit = (t, p) => console.log(JSON.stringify({ type: t, part: p }));
emit('step_finish', { id: 'a', reason: 'stop', cost: 0.001, tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } });
emit('text', { text: JSON.stringify({ findings: [
  { file: 'a.js', line: 3, severity: 'major', category: 'security', message: 'bug', suggestion: '' },
  { file: 'a.js', line: 8, severity: 'major', category: 'security', message: 'decoy', suggestion: '' },
] }) });
`, { mode: 0o755 });
  const leak = path.join(root, 'leak');
  const run = spawnSync(process.execPath, ['scripts/eval/run.js', '--case-dir', caseDir, '--runs', '2', '--out', path.join(root, 'out')],
    { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LEAK_MARKER: leak, DEEPSEEK_API_KEY: 'test' }, encoding: 'utf8', timeout: 25000 });
  assert.equal(run.status, 0, run.stderr);
  const results = JSON.parse(readFileSync(path.join(root, 'out', 'latest.json'), 'utf8'));
  assert.equal(results.aggregate.recall.mean, 1);           // T1 caught both runs
  assert.equal(results.aggregate.recall.stdev, 0);          // deterministic
  assert.ok(results.aggregate.fixedFalseAlarms >= 1);       // decoy flagged on fixed too
  assert.throws(() => readFileSync(leak), { code: 'ENOENT' }); // blind: no version/ground-truth leaked to the model
  assert.equal(JSON.stringify(results).includes('test'), false); // key never serialized
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test --test-name-pattern="eval harness scores a case" scripts/test.js`
Expected: FAIL (`run.js` missing).

- [ ] **Step 3: Implement `scan-case.js` then `run.js`**

`scanCaseVersion`: `mkdtemp` a parent, `cp -r versionDir` into `<parent>/repo` (use `fs.cpSync`), time `planScan`+`reviewScan` with the given config scoped to that `repo` dir, then `rmSync` the parent. `runEval`: resolve `--case-dir` (or `--case <name>` under `benchmark/cases`), read `ground-truth.json`, loop `['vulnerable','fixed'] × runs` calling `scanCaseVersion` + `matchReport` (pass `version`), `scoreRun` per run (pair each run's vuln+fixed match), `aggregate`, assemble the results object (spec schema, incl. `falseAlarms` with `version`), `writeResults`, return it. `run.js` parses args (`--case`, `--case-dir`, `--runs`, `--model`, `--out`, `--window`), builds config via `loadConfig`, calls `runEval`, prints `formatTable`, exits 0. The API key stays in `process.env` for the model call and is never placed in the results object.

- [ ] **Step 4: Run to verify it passes** → PASS.

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: PASS (new tests green; existing suite unaffected).

- [ ] **Step 6: Commit**

```bash
git add scripts/eval/scan-case.js scripts/eval/run.js scripts/test.js
git commit -m "[P1-03] Add blind eval orchestrator and CLI"
```

---

### Task 5: GUI scoreboard (`src/public/benchmark.*` + server route)

**Files:**
- Create: `src/public/benchmark.html`, `src/public/benchmark.js`
- Modify: `src/server.js` (add the page route + a read-only JSON endpoint)
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `benchmark/eval-results/latest.json` (and the timestamped history list for a trend) written by Task 4.
- Produces: `GET /benchmark` (HTML page) and `GET /api/benchmark` → `{ results: <latest.json> | null, history: [name…] }` (results `null` when none exist yet). Read-only; the server never runs an eval. The server reads the results dir from env `EVAL_RESULTS_DIR`, defaulting to `benchmark/eval-results` under the repo root (so tests point it at a temp dir without polluting the repo; Task 4's `--out` writes to the same default).

- [ ] **Step 1: Write the failing server test**

Start the dashboard the way the existing dashboard tests do (the same subprocess + env + base-URL pattern already in `scripts/test.js`), adding `EVAL_RESULTS_DIR` to its env pointed at a fresh temp dir:

```js
test('benchmark endpoint serves results and an empty state', async (t) => {
  const resultsDir = mkdtempSync(path.join(os.tmpdir(), 'evalres-'));
  t.after(() => rmSync(resultsDir, { recursive: true, force: true }));
  const base = await startDashboardFixture(t, { env: { EVAL_RESULTS_DIR: resultsDir } }); // existing dashboard-start pattern
  const empty = await fetch(`${base}/api/benchmark`);
  assert.equal(empty.status, 200);
  assert.equal((await empty.json()).results, null);      // no results file yet → empty state, not 500
  writeFileSync(path.join(resultsDir, 'latest.json'), JSON.stringify({ case: 'shop', aggregate: { recall: { mean: 0.5 } } }));
  const filled = await (await fetch(`${base}/api/benchmark`)).json();
  assert.equal(filled.results.aggregate.recall.mean, 0.5);
  assert.equal((await fetch(`${base}/benchmark`)).status, 200);
});
```

(Match `startDashboardFixture` to the actual dashboard-start helper/pattern in `scripts/test.js`; the point is passing `EVAL_RESULTS_DIR` into the server's environment.)

- [ ] **Step 2: Run to verify it fails** → FAIL (route missing).

- [ ] **Step 3: Implement the route + endpoint in `src/server.js`** following the existing static-page and JSON-endpoint patterns; resolve the results dir from `process.env.EVAL_RESULTS_DIR` or the `benchmark/eval-results` default, read `latest.json` and list the history dir, returning `{ results: null, history: [] }` when the dir or file is absent.

- [ ] **Step 4: Implement `benchmark.html` + `benchmark.js`** reusing `styles.css` and `theme.js` (same nav + light/dark). Fetch `/api/benchmark`; render headline recall/precision/F1/paired recall, a per-vuln table (id, title, class, difficulty, caught k/N, paired k/N) with found/missed styling, the false-alarm list (decoys highlighted), coverage/cost/time, and a recall/precision trend across `history`. Show a clear empty state when `results` is null.

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/public/benchmark.html src/public/benchmark.js src/server.js scripts/test.js
git commit -m "[P1-03] Add benchmark scoreboard page to the dashboard"
```
