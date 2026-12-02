# P2② — Finding schema + proof-based gate (P2-07, P2-08)

## Intent and why

P2① gave findings a binary `status: blocking | lead` that drives the gate.
To support the interop/policy work (③: SARIF levels, fingerprint-based
suppression, policy by CWE/OWASP/CVSS) and the verifier story, findings need
a richer schema (P2-07) and the gate needs to express "only a *proven* finding
blocks" (P2-08). This sub-project lays that foundation. It is the prerequisite
for ③; it ships no SARIF/suppression/policy itself.

The chosen stance (confirmed with the human): land the full schema and a
5-state **verification** `status`, but keep **proof-gating behind an
off-by-default setting** so today's gate behaviour is preserved. Strict
proof-gating (only checker-confirmed findings block) is opt-in until the
checking pass's confirm-recall is tuned — the SHOP-08/SHOP-20 follow-up. This
avoids a recall-at-gate regression while delivering P2-07 in full and P2-08's
mechanism.

## Goals

- Findings carry `id`, `cwe`, `owasp`, `cvss`, `rule`, `evidence`, `proof`, and
  a 5-state `status` (`lead | confirmed | not_reproduced | not_testable |
  dismissed`).
- A single `blocks(finding, config)` predicate decides gate participation, so
  the gate, counts, leadCount, GUI split, and the eval matcher all agree.
- **Default behaviour is unchanged** from P2① (same findings block, same gate
  results, same eval numbers) when `proofGate` is off (the default).
- **Strict proof-gating** (`proofGate: true`): only `confirmed` findings block.
- Backward compatible with P2①/older findings: a finding with legacy
  `status: 'blocking'`, `'lead'`, or no status is treated as `'lead'` and still
  blocks (conservative/fail-safe). Only `not_reproduced`/`not_testable`/
  `dismissed` are non-blocking. (A P2①-era *demoted* bare `'lead'` therefore now
  blocks — see §4.)

## Non-goals and anti-goals

- **Not** SARIF export/import (P2-09/10), suppression/baseline (P2-11), or the
  YAML policy (P2-12) — those are sub-project ③, which consumes this schema.
- **Not** Phase-7 proof tests or live replay. "Confirmed by the checking pass"
  remains the only proof; `proof` records that, nothing more.
- **Not** changing the checking pass's confirm/reject logic or tuning its
  recall (the SHOP-08/20 miss is a separate follow-up).
- **Not** turning strict proof-gating on by default.
- **Anti-goal:** a schema change that silently alters which findings block
  when `proofGate` is off — default gate output must be identical to P2①.

## Constraints

- `blocks(finding, config)` is the ONE place gate participation is decided;
  `report.js` gate/counts, the GUI lead split, and `scripts/eval/match.js`'s
  qualify gate all call it (or a shared helper) so they can't drift.
- Backward/forward compatible: unknown/absent new fields default to `null`;
  legacy `status` values (`blocking`, `lead`) map to the new model (see below).
  Old saved reports (dashboard retry) and pre-P2② eval snapshots stay valid.
- `status`, `id`, `evidence`, `proof` are assigned by our pipeline, never
  trusted from the model. `cwe`/`owasp`/`cvss`/`rule` are model-provided
  (validated, default null).
- No new runtime dependency. `id` uses `node:crypto`.
- Measured: a default-config eval run must reproduce the P2① numbers (no
  regression); the design does not require a new metric.

## Current state it evolves

A finding today (`normalizeFinding`): `{ file, line, severity, category,
message, suggestion, rule, status: 'blocking'|'lead' }`; the checker adds
`checkedLine`/`checkedReason`. Gate: `report.js` `gateFailed =
findings.some(f => f.status !== 'lead' && meetsGate(f.severity, gate))`. The
eval matcher qualifies on `severity ∈ {major,critical} ∧ category ∈
{security,bug,logic,business-rule} ∧ status !== 'lead' ∧ line`.

## The design

### 1. The finding schema (P2-07)

`normalizeFinding` returns, in addition to today's fields:
- `id: string` — a stable fingerprint, `sha256(file '\0' (rule||category) '\0'
  normalizedMessage).slice(0,12)`, where `normalizedMessage` is the message
  lowercased with collapsed whitespace and digit-runs removed (so a reworded
  line number doesn't change the id). Computed by the pipeline. (Used by
  suppression/baseline and SARIF in ③.)
- `cwe: string | null`, `owasp: string | null` — model-provided (it already
  emits these in messages); validated as strings, else null.
- `cvss: number | null` — model-provided numeric 0–10, else null.
- `evidence: { line: number|null, snippet: string } | null` — the specific
  code the finding rests on; populated from the checking pass's cited line
  (and the batch content around it) when available, else null.
- `proof: { method: 'checking-pass', line: number|null, reason: string } |
  null` — set only when the checking pass **confirms** the finding; `null`
  otherwise. (Phase 7 will add other methods.)
- `status`: the 5-state verification value (below). Default `lead`.

The model JSON contract gains `cwe`, `owasp`, `cvss` (optional). `rule`
already exists.

### 2. Status as verification state

`status ∈ { lead, confirmed, not_reproduced, not_testable, dismissed }`:
- `lead` — default; emitted by the reviewer, not yet verified.
- `confirmed` — the checking pass confirmed it (sets `proof`).
- `not_reproduced` — the checking pass could not confirm it (replaces P2①'s
  "unconfirmed → lead").
- `not_testable` — the finding is in a test file (replaces P2①'s test-file
  demotion).
- `dismissed` — reserved for suppression (P2-11, ③); unused here.

Pipeline transitions (in `refine.js` order): policy marks test-file findings
`not_testable`; the checking pass marks `confirmed` (+ `proof`/`evidence`) or
`not_reproduced`. Out-of-scope **category** demotion is NOT a status value —
it is handled by `blocks()` via `category`, so a non-security finding keeps its
real verification status but doesn't gate when `securityOnly`.

### 3. The gate predicate (P2-08)

```
blocks(finding, config):
  if finding.status in {not_testable, dismissed}: return false
  if config.securityOnly and finding.category not in BLOCKING_CATEGORIES: return false
  if not meetsGate(finding.severity, config.severityGate): return false
  if config.proofGate:            // strict, opt-in
    return finding.status == 'confirmed'
  // default: proven OR not-yet-rejected blocks; checker-rejected does not
  return finding.status != 'not_reproduced'
  // legacy tolerance: any status not in the 5-state set ('blocking', undefined,
  //   null, …) is treated as 'lead' (blocks when proofGate off). Fresh P2②
  //   output never uses bare 'lead' for a demotion (it uses not_reproduced/
  //   not_testable/out-of-scope), so live default output matches P2① exactly.
```

`config.proofGate` (new, default `false`, operator-only like `checkFindings`).
A tiny `blocksGate(finding, config)` helper in `src/core/findings.js` is the
single source of truth; `report.js` (`gateFailed`, `leadCount`, counts),
`run.js`/markdown (lead split), and `scripts/eval/match.js` (qualify) all use
it (match.js imports a pure predicate or replicates it from `findings.js`).

Why default preserves P2①: with `proofGate` off, `checkFindings` on →
`not_reproduced` doesn't block (was: unconfirmed→lead→didn't block);
`not_testable`/out-of-scope don't block (was: demoted); everything else that
meets severity blocks (was: blocking). With `checkFindings` off nothing is
checked, all stay `lead`, and `lead` blocks — matching pre-checker behaviour.

### 4. Migration / compatibility

- `normalizeFinding` default `status: 'lead'` (was `'blocking'`) — safe because
  `blocks()` treats `lead` as blocking when `proofGate` off.
- `blocksGate` treats any non-5-state value (`'blocking'`, `undefined`, `null`,
  bare `'lead'`) as `'lead'` → blocks when proofGate off. Fresh default runs
  reproduce P2① exactly (the pipeline never emits bare `'lead'` for a
  demotion). The only backward-compat shift: a P2①-era *demoted* bare `'lead'`
  in an **old saved report** now blocks when that report is retried — a
  conservative (recall-safe) change, bounded to retried pre-upgrade artifacts.
  Frozen eval snapshots store computed metrics and are never re-scored, so their
  recorded numbers are unaffected.
- New fields are additive and default null; nothing that reads a finding breaks
  on their absence.

### 5. What changes where

- `src/core/prompts.js` — `normalizeFinding` adds `id`/`cwe`/`owasp`/`cvss`/
  `evidence`/`proof`, default `status:'lead'`; JSON contract adds cwe/owasp/cvss.
- `src/core/findings.js` — `BLOCKING_CATEGORIES` stays; add `blocksGate(finding,
  config)`; `applyFindingPolicy` sets `not_testable` for test files (not
  `lead`) and no longer flips category to a status (category handled in
  `blocksGate`); dedup/merge unchanged but carries the new fields of the
  representative.
- `src/core/checker.js` — on confirm set `status:'confirmed'` + `proof` +
  `evidence`; on reject set `status:'not_reproduced'`; fail-safe now means
  "leave status unchanged (lead)" so it still blocks by default.
- `src/core/report.js` — gate/counts/leadCount via `blocksGate`; markdown
  "blocking vs leads" split via `blocksGate`.
- `src/core/config.js` — add `proofGate` (bool, default false, operator-only,
  env `OC_PROOF_GATE`).
- `src/public/run.js` — lead split via a mirrored predicate.
- `scripts/eval/match.js` — qualify gate uses the same block predicate instead
  of `status !== 'lead'` (backward-neutral on old snapshots via the legacy map).

## What is left to the builder

- Exact `normalizedMessage` canonicalisation and the `id` length/encoding.
- The `evidence.snippet` extent (how many lines around the cited line) and
  whether to include it when the checker didn't run.
- CVSS validation (numeric range; accept a string like "7.5" or require
  number).
- Whether `match.js` imports `blocksGate` from `src/core/findings.js` directly
  or mirrors the few lines (module boundary — scripts vs src).
- GUI copy for the new fields (showing cwe/owasp on a finding row) — minimal,
  within the existing design system; can be deferred to a follow-up if large.
