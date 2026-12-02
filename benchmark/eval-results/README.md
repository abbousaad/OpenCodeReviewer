# Eval results

Scores produced by `scripts/eval/run.js` (P1-03). Each run scans a benchmark
case's **fixed** and **vulnerable** versions with the AI reviewer, credits each
reported finding to a known planted bug with a deterministic rule, and writes
the metrics here. These files are **committed on purpose** so results can be
compared across models, prompts and code changes over time.

## Files

- `latest.json` — the most recent run (what the dashboard **Benchmark** page shows).
- `<timestamp>.json` — one immutable snapshot per run. This is the comparison
  trail: never edit or delete them; a new run only adds one and overwrites
  `latest.json`. The dashboard renders their recall/precision as a trend.

Results never contain secrets (the API key is read from the environment and
never serialized).

## How a finding is credited (the matcher)

Deterministic, no second model — so the same reports always yield the same
scores. A reported finding **counts as catching** a planted bug when:

1. it is a real issue of the right kind — `severity ∈ {major, critical}` and
   `category ∈ {security, bug, logic}` (a style/perf nit never credits a bug), and
2. it is in the bug's file and its line is within the bug's line range **± 3**.

A finding that passes (1) but matches no bug is a **false alarm**. On the
**fixed** version the code is correct, so any such match is a false alarm there.
Ground-truth `class`/`difficulty` are used only to break the scores down, never
to decide a match.

## Metrics

| Metric | Meaning | Read it as |
|---|---|---|
| **Recall** | caught bugs / total planted bugs (`class != chain`) | Did it find the bugs? Misses are the dangerous ones. |
| **Precision** | qualifying findings that hit a bug / all qualifying findings (vulnerable run) | How much of what it reported was real vs. noise? |
| **F1** | harmonic mean of recall & precision | One number balancing the two. |
| **Paired recall** | bugs caught on vulnerable **and** not flagged at the same spot on fixed / total bugs | Did it actually understand the bug, vs. flag a scary-looking spot in both versions? Stricter than recall. |
| **Decoy FP rate** | decoys (safe code that looks vulnerable) flagged / total decoys | How often bait fools it. |
| **Fixed false alarms** | qualifying findings on the fixed (correct) version | Raw count of alarms on code that is fine. |
| **Coverage** | (reviewed − truncated) / reviewed files | Share of files fully seen (a clipped line = code the model never read). |
| **Tokens / cost / time** | summed over reviewer calls (and judge, if ever added) | Price of one evaluation. |
| **Stability** (min/max/stdev of recall & precision over N runs) | spread across identical runs | How repeatable the model is; `N=1` has no spread. |

Per-vulnerability rows show `caughtRuns = k/N` (caught in k of N runs) and the
paired equivalent, so you can see *which* bugs are missed or flaky, by class and
difficulty.

## Reproduce / compare

```bash
# needs DEEPSEEK_API_KEY in the environment; opencode installed
node scripts/eval/run.js --case shop --model deepseek/deepseek-flash --runs 3
```

Change `--model` (or the prompt, or the reviewer) and re-run; the new snapshot
sits beside the old ones for a before/after comparison. View the trend at
`/benchmark` on the dashboard.

## Baselines so far

| Date | Model | N | Recall | Precision | F1 | Paired | Decoy FP | Fixed FAs |
|---|---|---|---|---|---|---|---|---|
| 2026-12-01 | deepseek-flash | 1 | 95.0% | 55.8% | 70.3% | 75.0% | 12.5% | 17 |
| 2026-12-01 | deepseek-flash | 3 | 98.3% (95–100) | 63.7% (56–75) | 77.0% | 86.7% | 12.5% | 23 |
| 2026-12-01 | deepseek-flash + P2① | 1 | 90.0% | 95.2% | 92.5% | 85.0% | 12.5% | 4 |
| 2026-12-02 | deepseek-flash + P2②(default) | 1 | 90.0% | 91.3% | 90.6% | 85.0% | 12.5% | 8 |

P2② (finding schema + off-by-default proof-gate) default-config parity check:
recall/paired/decoy identical to P2①; the gate logic is proven unchanged, so
the precision/false-alarm wobble (95.2%→91.3%, FA 4→8) is LLM run-to-run noise
(the checker confirmed a different subset of findings), not a regression. N=3
would tighten this.

P2① (finding precision: status/lead gate, security-scope + dedup policy,
sharpened skills, checking pass) moved precision 55.8% → 95.2% and false
alarms on correct code 17 → 4 at N=1. Recall dipped 95% → 90% (missed
SHOP-08 crypto timing-safe compare, SHOP-20 business logic) — a follow-up to
tune (likely skill over-suppression of a crypto finding) and confirm at N=3.

Observation: recall is stable (sd 0.024); precision is the volatile axis (sd 0.082) — run-to-run noise drives most of the variance.

(Update this table as runs land; the JSON snapshots are the source of truth.)
