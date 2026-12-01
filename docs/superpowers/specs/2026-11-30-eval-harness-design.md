# P1-01 / P1-03 — Benchmark eval harness + GUI scoreboard

## Intent and why

There is no objective number for how good the reviewer is. We cannot put
recall/precision in the thesis, compare against Semgrep/CodeQL (P1-06), or tell
whether a change (a prompt tweak, the P3-01 batching just merged) helped or
quietly regressed. This builds a **scorer**: run the reviewer against a
benchmark case whose planted bugs are known (`benchmark/cases/shop`), compare
what it reported to ground truth, and emit hard, repeatable metrics —
delivered as a headless harness (the measurement) plus a dashboard page (the
view).

This completes **P1-03** (`scripts/eval/`) and produces the baseline numbers
P1-01 and P1-06 refer to. The `shop` case (P1-02/P1-04), the `scan` engine
(P1-07), and the blind-review guarantee already exist; this consumes them.

## Goals

- A headless `scripts/eval/` command that, given a case and a run count N,
  scans the fixed and vulnerable versions, scores findings against ground
  truth, and writes a results JSON + prints a summary table.
- Metrics: **recall, precision, F1, paired recall, coverage, tokens / cost /
  time, and stability over N runs** — broken down by class and difficulty for
  reporting.
- Deterministic scoring: a fixed set of reports always yields the same
  metrics (the model is the only nondeterministic input; matching/metrics are
  pure).
- A dashboard **benchmark page** that reads the harness's results JSON and
  shows the headline scores, a per-vulnerability found/missed table, the false
  alarms, cost/time, and a trend across stored runs.
- The harness is testable end-to-end with **no API key**, via the same fake
  `opencode` binary the test suite already uses.

## Non-goals and anti-goals

- **Not** running the exploits — `benchmark/lib` already proves the bugs are
  real. This scores the reviewer's *report*, not exploitability.
- **Not** LLM-judge matching (rejected approach C): non-deterministic and makes
  the baseline depend on a second model.
- **Not** scoring Semgrep/CodeQL — that is P1-06. The results schema should
  leave room for other tools later, but this ships only the reviewer's scores.
- **Not** wiring the eval into CI, and **not** a live "run eval" server
  endpoint. The harness is a script; the GUI only *reads* its output.
- **Not** changing the reviewer, `scan` engine, report shape, or the benchmark
  case/ground-truth format.
- **Anti-goal:** crediting a finding for the wrong reason — a style/perf nit on
  the right line, or a right-line guess with no real issue — must not inflate
  recall.

## Constraints

- **Blind.** Each version is scanned in a fresh temp dir with a **neutral
  basename** (e.g. `repo`), so neither the folder name (`fixed`/`vulnerable`)
  nor the ground truth / exploits / sibling version reach the model. (The
  `fixed/` and `vulnerable/` dirs are self-contained apps; ground-truth.json
  and exploits/ live at the case root, so copying one version dir is already
  clean — the neutral rename is the blinding step.)
- **Reuse `src/core`.** The harness calls `planScan`/`reviewScan`
  (`src/core/scan.js`) and reads the report `src/core` produces. No second copy
  of scan/batching/report logic.
- **No new runtime dependency.** Node built-ins + existing deps only.
- **Secret handling.** The API key reaches the harness only through the
  environment (as `scan` already expects) and is **never** written to results
  JSON, logs, or the GUI.
- **Deterministic matching/metrics**, tie-broken totally, so the pure layers
  are unit-testable and the only variance in scores comes from the model.
- The results JSON schema is a stable contract the GUI reads.

## The report and ground-truth shapes this interlocks with

- A finding (`review-report.json` `findings[]`): `{ file, line, severity
  (critical|major|minor|info), category (security|bug|performance|
  maintainability|style|logic|architecture), message, suggestion }`. `line`
  may be `null`. There is **no class/CWE field** — the reviewer does not emit
  the benchmark's security taxonomy.
- Report meta/usage: `meta.reviewedFiles`, `meta.truncatedFiles`,
  `usage.{inputTokens,outputTokens,totalTokens,costUsd}`, `status`.
- A ground-truth vuln: `{ id, title, class, cwe, owasp, difficulty, rule,
  description, locations: [{ file, lines: [start, end] }], proof|noProof }`.
  Plus a `chain` entry (`class: "chain"`, with a `chain: [...]` of member ids)
  and a `decoys: [{ id, locations: [{file, lines, fixedLines?}] }]` list (safe
  code that looks vulnerable; `fixedLines` gives the decoy's line range in the
  fixed version when it shifted).

## Approaches considered

### Matching (how a finding is credited to a bug)
- **A — location + soft class gate (chosen).** A finding credits a bug if same
  file and its `line` is within the bug's `[start,end]` ± a window, and it
  passes a gate (`severity ∈ {major, critical}`, `category ∈ {security, bug,
  logic}`) so nits don't count. Class is **not** matched on equality (the
  reviewer can't emit it); ground-truth `class`/`difficulty` are used to
  *break down* the scores. Deterministic, free, defensible.
- **B — location only.** Rejected: credits right-line/wrong-reason findings,
  dishonestly inflating recall.
- **C — LLM-judge.** Rejected: non-deterministic, costs per match, baseline
  depends on a second model.

### GUI data source
- **Static results JSON served by the dashboard (chosen).** The harness writes
  `benchmark/eval-results/latest.json` (+ timestamped history); the server
  serves it; the page renders it. Keeps scoring and model spend out of the
  server; the page is a pure view.
- **Live "run eval" endpoint.** Rejected: puts long, paid, nondeterministic
  jobs behind a button, and the fragile scoring logic in the server.

### Harness location
- **`scripts/eval/` at repo root (chosen).** It needs `src/core` (root
  package); `benchmark/` is a separate package for app/exploit tests. The
  harness reads `benchmark/cases/<case>` as data.

## The design

### Pipeline (`scripts/eval/run.js`, the CLI entry)

Arguments: `--case <name>` (default `shop`), `--runs <N>` (default 1),
`--model <id>` (default from config), `--out <dir>` (default
`benchmark/eval-results`), `--window <lines>` (default a small constant).

1. Load the case: read `ground-truth.json`; resolve `fixed`/`vulnerable` dirs.
2. For each version and each run `1..N`:
   a. Copy the version dir into a fresh temp dir named `repo` (neutral).
   b. `planScan` + `reviewScan` on it with the chosen config/model →
      `report`. Record wall-clock time; keep `report.usage`,
      `report.meta.reviewedFiles`, `report.meta.truncatedFiles`.
3. **Score** each run with the pure matcher + metrics (below).
4. Aggregate across the N runs (mean + spread).
5. Write results JSON to `<out>/latest.json` and `<out>/<timestamp>.json`;
   print a summary table to stdout.

### Matching (`scripts/eval/match.js`, pure)

`matchReport(findings, groundTruth, { window }) -> { caughtVulnIds,
falseAlarms, decoyHitIds, qualifyingCount }`

- A finding **qualifies** if `severity ∈ {major, critical}` and `category ∈
  {security, bug, logic}` and `line != null`.
- A qualifying finding **hits** a vuln if `finding.file === loc.file` and
  `min(lines)-window ≤ finding.line ≤ max(lines)+window` for any `loc` in that
  vuln's `locations`.
- `caughtVulnIds` = vulns with ≥1 hitting finding. A finding hitting multiple
  vulns is assigned to the nearest (by line distance; tie-break on vuln id) so
  it is counted once.
- `decoyHitIds` = decoys whose location a qualifying finding lands on (using
  `fixedLines` for the fixed version when present).
- `falseAlarms` = qualifying findings that hit no vuln (includes decoy hits and
  random spots), each kept as `{ file, line, severity, message }` for the GUI.
- The chain (`SHOP-C1`) is matched like a vuln over its own `locations` and
  reported on its own line; its member bugs are matched independently.

### Metrics (`scripts/eval/metrics.js`, pure)

Per run, from the vulnerable match (V) and the fixed match (F):
- `recall = |V.caughtVulnIds| / N_vulns`, where `N_vulns` counts ground-truth
  `vulnerabilities` with `class != "chain"`; the chain (`SHOP-C1`) is reported
  on its own line, not in this denominator.
- `precision = hits / (hits + falseAlarms)` on the vulnerable run, where
  `hits = qualifying findings that hit a vuln` (finding-level).
- `f1 = 2·p·r/(p+r)` (0 when p+r = 0).
- `pairedRecall = |{v : v ∈ V.caughtVulnIds and v ∉ F (no qualifying finding
  on v's fixed-version location)}| / N_vulns`.
- `decoyFpRate = |union of decoy hits across V and F| / N_decoys`.
- `fixedFalseAlarms = |F.falseAlarms|` (qualifying findings on correct code).
- `coverage = (|reviewedFiles| − |truncatedFiles|) / |reviewedFiles|` — the
  share of reviewed files with no clipped line (a clipped line means code the
  model never saw). `reviewedFiles` is already the full in-scope set `scan`
  read, so truncation (and any unreadable file) is the real coverage signal;
  also keep the raw `truncatedFiles` count.
- `tokensInput/Output`, `costUsd`, `timeMs` (summed over the version's batches;
  cost from `report.usage`).
- Breakdowns: recall by `class` and by `difficulty`.

Aggregate over N runs: mean of each metric, plus spread (min/max and stdev) for
recall and precision as the **stability** signal; per-vuln `caughtRuns = k/N`
and `pairedCaughtRuns = k/N`.

### Results JSON schema (`latest.json`)

```jsonc
{
  "case": "shop",
  "generatedAt": "2026-11-30T…Z",
  "model": "deepseek-…",
  "runs": 3,
  "window": 3,
  "aggregate": {
    "recall": {"mean": …, "min": …, "max": …, "stdev": …},
    "precision": {"mean": …, …},
    "f1": …, "pairedRecall": …, "decoyFpRate": …,
    "fixedFalseAlarms": …, "coverage": …,
    "tokens": {"input": …, "output": …}, "costUsd": …, "timeMs": …,
    "byClass": {"access-control": {"recall": …, "total": …}, …},
    "byDifficulty": {"basic": …, "intermediate": …, "advanced": …}
  },
  "perVuln": [
    {"id": "SHOP-01", "title": "…", "class": "access-control",
     "difficulty": "basic", "caughtRuns": "3/3", "pairedCaughtRuns": "3/3"}
  ],
  "falseAlarms": [{"version": "fixed|vulnerable", "file": "…", "line": …,
                   "severity": "major", "message": "…", "decoy": "SHOP-D3|null"}],
  "perRun": [{ "recall": …, "precision": …, "costUsd": …, "timeMs": … }]
}
```

Secrets never appear here.

### GUI scoreboard

- New page `src/public/benchmark.html` + `benchmark.js`, reusing `styles.css`
  and `theme.js` (light/dark, same nav as other pages).
- Server route (in `src/server.js`) serves the page and a small JSON endpoint
  that returns the parsed `latest.json` (and lists the timestamped history for
  the trend). Read-only; no eval is run from the server.
- Renders: headline recall / precision / F1 / paired recall; a per-vuln table
  (id, title, class, difficulty, caught k/N, paired k/N) with found/missed
  styling; the false-alarm list (decoys highlighted); coverage, cost, time; and
  a trend line of recall/precision across stored result files. Empty state when
  no results exist yet.

### Module boundaries / file layout

- `scripts/eval/run.js` — CLI orchestration (impure: temp dirs, scan, I/O).
- `scripts/eval/scan-case.js` — copy a version to a neutral temp dir and run
  `planScan`/`reviewScan` → `{ report, timeMs }`.
- `scripts/eval/match.js` — **pure** matcher (unit-tested).
- `scripts/eval/metrics.js` — **pure** metrics + aggregation (unit-tested).
- `scripts/eval/results.js` — write JSON + format the stdout table.
- `src/public/benchmark.{html,js}` + a route in `src/server.js`.
- Tests in `scripts/test.js` (root suite): `match.js` and `metrics.js` with
  synthetic findings + a tiny inline ground truth; one integration test that
  runs `run.js` against a tiny throwaway case using a **fake `opencode`** on
  `PATH` (the pattern already in `scripts/test.js`) returning canned findings,
  asserting deterministic metrics — all with no key. A server test for the new
  route/endpoint.

## What is left to the builder

- Exact default line **window** (start from ±3) and whether class-gate
  categories need tuning once real reports are seen — leave both as named
  constants.
- Precise table/trend layout and empty-state copy on the GUI page, within the
  existing design system.
- The fake-`opencode` test helper's exact canned reply for the integration
  test (enough to produce one hit, one miss, one false alarm, one decoy hit).
- Whether per-run results are stored individually or only aggregated in history
  (default: one history file per harness invocation).
- Runtime choices (which model, N, spend ceiling) are the operator's at run
  time, not design — the real baseline run happens after this is built and
  tested against the mock.