# P1-09: The matcher credits a finding only when its claim fits the bug

## Why

The benchmark matcher (`scripts/eval/match.js`) gives a planted bug credit for
any qualifying finding within 3 lines of it, whatever the finding says. In
the saved shop runs, SHOP-20 ("unpaid orders can be shipped", R9) was credited
in all 3 runs to findings about a missing ownership check (R3), and SHOP-04
(an access-control bypass) to a finding about an ignored return value (#50).
Recall is overstated, and v1.0 publishes precision and recall as its evidence.

## Goals

- A finding is credited to a planted bug only when it is in the bug's location
  window **and** its claim fits the bug.
- A qualifying finding on a bug's line whose claim does not fit counts as a
  **false alarm** (decided by the user): it fails CI like any other blocking
  finding and matches no real bug.
- Each eval run saves the findings it scored, so later matcher changes can
  re-score old runs without running the model again.
- The shop eval is re-run and re-scored, and the delta caused by the matcher
  alone is reported.

## Non-goals

- A model judging whether a claim fits (approach 2 below). It may come later
  as an extra check, never as the score.
- Changing how decoys are matched. A finding on a decoy is wrong whatever it
  claims, so decoys stay location-only.
- Changing the qualify gate (severity major+, blocking categories).

## Anti-goals

- A score that can differ between two scorings of the same findings.
- Rejections nobody can see: every finding rejected on a bug's line is listed
  with the reason, so a rule check that is too strict is noticed.

## Approaches

1. **Compare the cited rule and CWE (picked by the user).** Deterministic and
   free. Cost: a model citing a nearby but wrong rule loses a catch; the list
   of rejected findings makes that visible.
2. **A model judges each match.** Handles wording well, but costs money every
   run, two scorings can disagree, and the benchmark would rest on an LLM
   grading an LLM. Dropped.
3. **Keywords from the message.** Breaks as the model's wording drifts.
   Dropped.

## Design

### When a claim fits

For a finding within the window of a planted bug:

1. **Rule.** When the bug has a `rule` and the finding has a `rule`, the rule
   decides: the claim fits when they share an id. Both sides are read as a list
   of `R<number>` ids (a chain bug has `"R4, R5"`).
2. **CWE.** Otherwise the finding's `cwe` must map to the bug's `class`, using
   a CWE-to-class table. The bug's own `cwe` always maps to its class. CWE ids
   are compared as numbers, so `CWE-862`, `cwe-862` and `862` are the same.
3. **Neither.** A finding with no usable rule and no mapped CWE does not fit.

When several bugs are within the window, the nearest bug whose claim fits is
credited (ties on id, as today). A finding that fits no bug in its window is a
false alarm, with the nearest bug it was rejected from.

The table lives in `benchmark/cwe-classes.json`, shared by every case, with one
entry per `class` used in ground truth (access-control, information-disclosure,
authentication, cryptography, race-condition, business-logic, injection,
path-traversal, ssrf, prototype-pollution, rce, chain). A ground-truth `class`
missing from the table is an error when the eval starts, not a silent
zero. (My call: one shared file, because classes are generic and P1-08 adds a
second case.)

### Results

- `falseAlarms` entries gain `rejectedFrom: "<bug id>"` and `rejectReason`
  (`"rule R3 ≠ R9"`, `"CWE-400 not in access-control"`, `"no rule or CWE"`)
  when the finding was on a bug's line. The results README and summary table
  show a count of rejected-on-location findings per bug.
- `demotedFindings` uses the same matcher, so a demoted finding names a bug
  only when its claim fits.
- Each run's scored findings (vulnerable and fixed) are saved in the results
  file as `findings`, trimmed to file, line, severity, category, status, rule,
  cwe and message. (My call.)
- `scripts/eval/rescore.js <results.json>` re-scores a saved results file with
  the current matcher and writes a new one, without calling the model. (My
  call.)

### Re-scoring the shop runs

Past results files did not save their findings, so they cannot be re-scored.
Run the shop eval again (deepseek-flash, N=3, about $1.10), then score those
same runs with both matchers: the location-only numbers show the run-to-run
noise against the 2026-12-04 snapshot, and the claim-aware numbers show what
the matcher alone changes. Update `benchmark/eval-results/` (snapshot,
README baselines row and note), and tick P1-09 in `ROADMAP.md`.

## Tests

- The SHOP-20 case: a finding citing R3 on SHOP-20's line is a false alarm
  with `rejectedFrom: "SHOP-20"`, and SHOP-20 is not caught.
- A finding citing the bug's rule is credited even with a different CWE.
- A bug without a rule (SHOP-11) is credited from a CWE in its class
  (CWE-89) and rejected from one outside it.
- A finding with neither a rule nor a CWE on a bug's line is a false alarm.
- Two bugs in one window: the nearer one that fits is credited.
- A chain bug with `"R4, R5"` is credited from a finding citing R5.
- Decoy hits are unchanged by the claim.
- A ground-truth class missing from the table fails the eval at start.
- `rescore.js` on a saved results file gives the same numbers as the run that
  wrote it.

## Left to the builder

- The exact CWE lists per class, starting from the CWEs in ground truth and
  their usual neighbours (for access-control: 284, 285, 639, 862, 863, 915).
- Where the rejection count appears in the summary table.
