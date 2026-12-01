# P2① — Finding precision: sharper skills + a checking pass

## Intent and why

The eval baseline says the reviewer's problem is **noise, not misses**:
recall 98.3%, but precision 63.7% with 38 false alarms (23 of them on the
*fixed*, i.e. correct, code). The recorded false alarms fall into four
patterns:

1. **Generic hardening the rules/ground truth don't ask for** (~12 — the
   majority): missing schema CHECK constraints, scrypt params "below OWASP",
   plaintext-at-rest, config defaults, "unsafe partial failure" robustness.
2. **False "missing auth" from unseen middleware** (incl. decoy SHOP-D3,
   flagged in *both* versions): a router shows no `authenticate`, but it is
   applied at mount, which the model can't see in-batch.
3. **Speculation / wrong assumptions** ("under Express 4 …" when the app is
   Express 5; "if the service …").
4. **Findings on test files** (`test/integrations.test.js`).

This sub-project raises precision by attacking those four, while holding
recall. It is the first slice of Phase 2 and the concrete form of "improve
quality via skills + verification": sharper security **skills** (prompt
files) carry categories 1–3 discipline, structural rules handle 3–4, and a
**checking pass** (a second, isolated model call) catches the residue that
one-pass self-restraint already failed to — the skills *say* "no speculation"
today and categories 2–3 still happen. Every change is measured on the P1-03
eval and kept only if precision rises without recall falling.

## Goals

- Cut false alarms in categories 1–4; raise precision from ~64% and reduce
  the 23 fixed-version false alarms, with recall staying ~98%.
- A finding can be **blocking** or a **lead**; only blocking findings fail the
  gate. Leads are kept and shown, never gate.
- Findings are scoped to **security + business-rule** violations by default;
  other categories (perf/style/maintainability) become leads, not blockers.
- Findings that break a numbered business rule name it (`R3`, …).
- A **checking pass** re-examines each blocking major/critical finding in
  isolation with its own code + imported files and answers confirmed / not;
  unconfirmed findings become leads.
- Measured end to end on the eval, before/after each step.

## Non-goals and anti-goals

- **Not** the full P2-07 finding schema (`cwe/owasp/cvss/evidence/proof`),
  SARIF export/import (P2-09/10), suppression/baseline (P2-11), or the YAML
  policy (P2-12). This adds only the minimal `status` (+ `rule`) the gate
  needs; the rest is sub-projects ②/③.
- **Not** proof tests or live replay (Phase 7). "Confirmed by the checking
  pass" is the strongest proof available now (the P2-08 interim rule).
- **Not** new vuln-class coverage skills or multi-agent reviewer fan-out —
  recall is already 98% here; more detection breadth adds noise. (Coverage
  skills return when P1-08's harder targets drop recall.)
- **Not** changing the scan engine, batching, or the eval's scanning path.
- **Anti-goal:** demoting a *true* finding to a lead (that costs recall). The
  checking pass must confirm real bugs, not suppress them; the eval guards
  this.

## Constraints

- **Measured by the eval.** The P1-03 harness is the referee. Because findings
  gain a `status`, the eval's matcher qualify gate (`match.js`) must treat a
  **lead as non-qualifying** — so demoting a false alarm raises precision and a
  confirmed real bug (still blocking, major/critical) keeps counting for
  recall. This is the one in-scope change to P1-03 code.
- **Determinism of the eval is unaffected** — the checking pass runs inside the
  reviewer (the measured subject), not inside the scorer.
- **No new runtime dependency.** The checking pass reuses `opencodeClient` and
  `src/core/imports.js` (P3-01) to gather a finding's imported files.
- **Cost is opt-outable.** The checking pass adds model calls; it sits behind a
  config flag (default on) so the gate and the eval can run with it off for
  comparison.
- Backward compatible: findings without a `status` are treated as blocking;
  `severityGate` still applies.

## Approaches considered

- **Skills-only (prompt discipline).** Rewrite the skill files with "do not
  flag" rules for categories 1–3. Cheapest, but one-pass self-restraint has
  already failed on 2–3 (the skills try today and precision is still 64%), so
  it caps out. Necessary, not sufficient.
- **Checking-pass-only (verifier).** Add the second pass, leave skills as-is.
  Catches 1–2 well but wastes calls re-judging noise the skills could have
  stopped cheaply, and does nothing for category 4 or the security-only scope.
- **Both, sequenced and measured (chosen).** Skills + structural rules first
  (cheap, cuts 1/3/4), then the checking pass (the verifier, cuts 1/2 residue).
  The plan measures after each so we know what each lever bought — thesis-grade
  isolation. Mirrors the roadmap's reviewer→verifier split (contribution 9,
  first step toward P5-03).

**Chosen: both, sequenced.**

## The design

### 1. Finding status and the gate (minimal slice of P2-07/P2-08)

Add two optional fields to a finding: `status: 'blocking' | 'lead'` (default
`'blocking'`) and `rule: string | null` (the business-rule id it breaks, if
any). The gate changes from "any finding meets severity" to **"any *blocking*
finding meets severity"**:

```
gateFailed = findings.some(f => f.status !== 'lead' && meetsGate(f.severity, severityGate))
```

Leads are retained in the report, counted separately, and shown in the GUI as
leads. Nothing else about the report shape changes. (`report.js`,
`prompts.js` normaliser, config/gate.)

### 2. Security-and-rule scope by default (P2-01, P2-02)

The skills + prompt ask the model to report, as **blocking**, only security
and business-rule violations, and to cite the rule id (`R3`) when one applies.
Findings whose `category` is performance/maintainability/style become
**leads** by default (kept, non-blocking), behind a config option to restore
them as blocking. A `business-rule` category is added. The numbered rules
already exist (`BUSINESS_LOGIC.md` R1…Rn), so the model is asked to echo the
id.

### 3. Skill rewrite — categories 1–3 discipline (P2-01, P2-05)

Rewrite `skills/owasp-web-review/SKILL.md` and `skills/owasp-api-review/SKILL.md`
with explicit, concrete "do not flag as blocking" rules drawn from the real
false alarms:

- **Generic hardening (cat 1):** do not raise defense-in-depth that no business
  rule or concrete exploit requires — missing schema CHECK constraints, KDF
  parameter tuning, encryption-at-rest of already-access-controlled data,
  config defaults. If raised at all, it is a lead.
- **Unseen code / middleware (cat 2):** when a route shows no auth (or delegates
  to a helper not in the prompt), the control may be applied elsewhere (mount,
  parent router, a file not in this batch). Mark it **unverified → lead**, never
  a blocking "missing auth."
- **Speculation (cat 3):** no blocking finding about code you were not shown or
  about a framework version not in evidence; those are leads.

### 4. Test files are non-blocking (P2-03)

Findings in test files (`**/*.test.*`, `**/*.spec.*`, `**/test/**`,
`**/tests/**`) are forced to `status: 'lead'` after parsing — reviewed and
shown, but never gate. (Chosen over excluding them from the scan, so coverage
isn't lost; path rule in `report.js`/normaliser.)

### 5. Merge duplicate findings (P2-04)

Collapse findings on the same file within a small line window into one, keeping
the highest severity and the blocking-most status, concatenating distinct
messages. (`report.js`.)

### 6. The checking pass (P2-06)

After the first review, for each **blocking** finding at or above the gate
severity: one model call to a new tool-less `check` agent (added to
`opencode.json`, same shape as `review`) with the finding, its file, and the
files it imports (resolved via `src/core/imports.js`). The agent answers
strictly `{ verdict: 'confirmed' | 'unconfirmed', line: <int|null>, reason }`.
**Unconfirmed → `status: 'lead'`**; confirmed stays blocking and records the
line it relied on. Runs behind config `checkFindings` (default true). Batches
one call per finding's file-group to bound cost; cancel/timeout degrade to
leaving the finding blocking (fail-safe for recall). Reuses the
parse-and-retry discipline of the reviewer.

### 7. Measurement

Re-run the eval after step 5 (skills + structural) and again after step 6
(checking pass). Record both snapshots in `benchmark/eval-results/`. Success =
precision up and fixed-false-alarms down vs the deepseek-flash N=3 baseline
(recall 98.3 / precision 63.7 / 23 fixed FAs), with recall not dropping more
than a small margin. The eval's lead-aware qualify gate makes the gains
visible.

## What is left to the builder

- Exact skill wording and the `check` agent prompt (and its `promptVersion`),
  matched to the reviewer's existing style; the strict JSON parse/retry.
- The dedup line window and message-merge format.
- Whether security-category scoping is enforced in the prompt, as a
  post-parse filter, or both (prompt + filter backstop is safest).
- The config keys (`checkFindings`, and the option to restore non-security
  categories as blocking) and their defaults/validation.
- GUI: showing leads distinctly from blocking findings on the run/benchmark
  pages (small, within the existing design system).
- Run-time model choice for the checking pass (same model by default; an option
  for a stronger checker later).
