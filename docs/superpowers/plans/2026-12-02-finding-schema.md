# Finding schema + proof-based gate — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give findings a richer schema (`id, cwe, owasp, cvss, evidence, proof`, 5-state verification `status`) and route the gate through one `blocksGate(finding, config)` predicate, with strict proof-gating behind an off-by-default setting so today's gate output is unchanged.

**Architecture:** `blocksGate` in `src/core/findings.js` is the single source of truth for "does this finding fail the gate"; `report.js`, the dashboard, and the eval matcher all use it. `normalizeFinding` populates the new fields. The policy and checker set verification states (`not_testable`, `confirmed`, `not_reproduced`). A finding with no/legacy status still blocks, so default behaviour matches P2①.

**Tech Stack:** Node.js ESM, `node:test`, `node:crypto` (for `id`). No new dependency. Builds on P2① (`findings.js`, `checker.js`, `refine.js`, the checking pass).

**Spec:** `docs/superpowers/specs/2026-12-02-finding-schema-design.md`

## Global Constraints

- `blocksGate(finding, config)` is the ONLY place gate participation is decided. `report.js` (gate/counts/leadCount/markdown), `src/public/run.js` (lead split), and `scripts/eval/match.js` (qualify) all use it or a faithful mirror; they must not diverge.
- `blocksGate` semantics: returns false if `status ∈ {not_testable, dismissed}`; false if `config.securityOnly` and `category ∉ BLOCKING_CATEGORIES`; false if `!meetsGate(severity, config.severityGate)`; then if `config.proofGate` → `status === 'confirmed'`, else → `status !== 'not_reproduced'`. **Legacy/absent normalization applied first:** any `status` that is not one of the five verification values (`'blocking'`, `undefined`, `null`, anything else) is treated as `'lead'`. The only non-blocking statuses are therefore `not_reproduced`, `not_testable`, `dismissed`. The P2② pipeline writes those three for demotions — it never writes bare `lead` to mean "demoted" — so within P2② output there is no ambiguity. A P2①-era finding that carried bare `status:'lead'` as a demotion now blocks, which is conservative (fail-safe for recall) and only affects old saved reports retried across the upgrade.
- **Default preserves P2①:** with `proofGate: false` (the default), the set of findings that fail the gate is identical to P2①'s for the same findings.
- `status`, `id`, `evidence`, `proof` are pipeline-assigned, never read from the model. `cwe`/`owasp`/`cvss`/`rule` are model-provided, validated, default `null`.
- New fields are additive; absence defaults to `null` (or `status: 'lead'`). No reader breaks on their absence. `node:crypto` only; no new dependency.
- `proofGate` is operator-only (in `SETTINGS_KEYS`, NOT `REPO_KEYS`), boolean, default `false`, env `OC_PROOF_GATE` — like `checkFindings`.
- Tests live in `scripts/test.js`, run with `npm test`.

## Review Focus

- **Default (proofGate off) reproduces P2① exactly:** a `lead` major blocks; a `not_reproduced` major does not; `not_testable`/out-of-scope/below-severity do not. — Task 1 + Task 4 tests.
- **Legacy/absent `status`** (`'blocking'` / bare `'lead'` / absent) is treated as `'lead'` → blocks when proofGate off. Fresh default output reproduces P2① exactly; a P2①-era *demoted* bare `'lead'` in an old saved report now blocks if retried (conservative/fail-safe, bounded). Frozen eval snapshots store metrics and are never re-scored. — Task 1 test. — *(corrected from an earlier draft that wrongly claimed old artifacts gate "unchanged")*
- **Strict mode (`proofGate: true`):** a `lead` or `not_reproduced` major does NOT block; only `confirmed` does. — Task 1 test.
- **Checker fail-safe:** an error/timeout leaves `status` at `lead`, so the finding still blocks when proofGate off. — Task 3 test.
- **`id` fingerprint:** stable when only line numbers in the message change (digit-stripped), distinct for different file/rule/message. — Task 2 test.

---

### Task 1: `blocksGate` predicate + `proofGate` config

**Files:**
- Modify: `src/core/findings.js` (add `blocksGate`), `src/core/config.js` (add `proofGate`)
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `BLOCKING_CATEGORIES` (findings.js), `meetsGate`/`SEVERITY_ORDER` (config.js).
- Produces: `blocksGate(finding, config): boolean` per Global Constraints; `config.proofGate` (bool, default false, operator-only).

- [ ] **Step 1: Write the failing tests**

```js
const B = (o) => ({ file: 'a.js', line: 5, severity: 'major', category: 'security', message: 'm', ...o });
const cfg = (o) => ({ severityGate: 'major', securityOnly: true, proofGate: false, ...o });

test('blocksGate: default (proofGate off) matches P2① — lead blocks, not_reproduced does not', () => {
  assert.equal(blocksGate(B({ status: 'lead' }), cfg()), true);
  assert.equal(blocksGate(B({ status: 'confirmed' }), cfg()), true);
  assert.equal(blocksGate(B({ status: 'not_reproduced' }), cfg()), false);
  assert.equal(blocksGate(B({ status: 'not_testable' }), cfg()), false);
  assert.equal(blocksGate(B({ status: 'dismissed' }), cfg()), false);
  assert.equal(blocksGate(B({ status: 'lead', severity: 'minor' }), cfg()), false); // below gate
  assert.equal(blocksGate(B({ status: 'lead', category: 'style' }), cfg()), false); // out of scope
  assert.equal(blocksGate(B({ status: 'lead', category: 'style' }), cfg({ securityOnly: false })), true);
});

test('blocksGate: legacy/absent status maps to preserve P2①', () => {
  assert.equal(blocksGate(B({ status: 'blocking' }), cfg()), true);   // legacy blocking → lead → blocks
  assert.equal(blocksGate(B({}), cfg()), true);                        // absent → lead → blocks
  assert.equal(blocksGate(B({ status: 'lead' /* legacy meaning demoted */ }), cfg()), true); // new lead blocks
});

test('blocksGate: strict proofGate blocks only confirmed', () => {
  assert.equal(blocksGate(B({ status: 'confirmed' }), cfg({ proofGate: true })), true);
  assert.equal(blocksGate(B({ status: 'lead' }), cfg({ proofGate: true })), false);
  assert.equal(blocksGate(B({ status: 'not_reproduced' }), cfg({ proofGate: true })), false);
});
```

(Note: bare `'lead'` always blocks when proofGate off. P2①'s "demoted to lead = doesn't block" cases are written by the P2② pipeline as `not_reproduced` (checker-rejected), `not_testable` (test files), or excluded by category — never bare `lead` — so there's no collision within P2② output. A legacy saved finding with bare `lead` now blocks (conservative). Task 4's integration test confirms end-to-end parity with P2①.)

- [ ] **Step 2: Run to verify they fail** — `node --test --test-name-pattern="blocksGate" scripts/test.js` → FAIL.
- [ ] **Step 3: Implement** `blocksGate` and the `proofGate` config key (parser + RULES validator + default false; add to SETTINGS_KEYS, not REPO_KEYS; `OC_PROOF_GATE` env).
- [ ] **Step 4: Run to verify they pass** → PASS.
- [ ] **Step 5: Commit** — `git add src/core/findings.js src/core/config.js scripts/test.js && git commit -m "[P2-08] Add blocksGate predicate and proofGate setting"`

---

### Task 2: Finding schema fields in `normalizeFinding`

**Files:**
- Modify: `src/core/prompts.js` (`normalizeFinding`, JSON contract)
- Test: `scripts/test.js`

**Interfaces:**
- Produces: a finding `{ …existing, id, cwe, owasp, cvss, evidence, proof }` where `evidence`/`proof` default `null`, `cwe`/`owasp` are validated strings|null, `cvss` is a number 0–10|null, and `id = fingerprint(file, rule||category, message)`. **This task is purely additive — `status` is left as today (`'blocking'` default); the flip to the 5-state model happens atomically in Task 3, together with the gate rewiring, so the suite stays green here.**

- [ ] **Step 1: Write the failing tests**

```js
const parse1 = (f) => parseFindings(JSON.stringify({ findings: [f] }), ['a.js']).findings[0];

test('normalizeFinding adds schema fields with safe defaults', () => {
  const f = parse1({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm',
    cwe: 'CWE-862', owasp: 'API1:2023', cvss: 7.5 });
  assert.equal(f.status, 'blocking');   // unchanged in this task; flips in Task 3
  assert.equal(f.cwe, 'CWE-862');
  assert.equal(f.owasp, 'API1:2023');
  assert.equal(f.cvss, 7.5);
  assert.equal(f.evidence, null);
  assert.equal(f.proof, null);
  assert.equal(typeof f.id, 'string');
  const bad = parse1({ file: 'a.js', line: 1, severity: 'major', message: 'm', cwe: 42, cvss: 'high' });
  assert.equal(bad.cwe, null);
  assert.equal(bad.cvss, null);
});

test('finding id is stable across line-number rewording and distinct otherwise', () => {
  const base = { file: 'a.js', line: 1, severity: 'major', category: 'security' };
  const a = parse1({ ...base, message: 'BOLA at line 25' });
  const b = parse1({ ...base, message: 'BOLA at line 31' });   // only digits differ
  const c = parse1({ ...base, message: 'SSRF in fetch' });
  assert.equal(a.id, b.id);
  assert.notEqual(a.id, c.id);
});

test('the JSON contract asks for cwe/owasp/cvss', () => {
  const p = batchReviewPrompt({ files: [{ path: 'a.js', content: 'x' }], contextText: '' });
  assert.match(p, /cwe/i);
  assert.match(p, /owasp/i);
  assert.match(p, /cvss/i);
});
```

- [ ] **Step 2: Run to verify they fail** → FAIL.
- [ ] **Step 3: Implement.** Add a `fingerprint(file, ruleOrCat, message)` helper (`crypto.createHash('sha256')` over `file \0 ruleOrCat \0 normalized`, where `normalized` = message lowercased, whitespace-collapsed, `\d+`→`#`; take first 12 hex chars). Extend `normalizeFinding` with the new fields (`id`, `cwe`, `owasp`, `cvss`, `evidence: null`, `proof: null`). **Leave `status: 'blocking'` as it is today** — additive only. Add `cwe`/`owasp`/`cvss` to the JSON contract block.
- [ ] **Step 4: Run to verify they pass** → PASS.
- [ ] **Step 5: Commit** — `git add src/core/prompts.js scripts/test.js && git commit -m "[P2-07] Extend findings with id, cwe, owasp, cvss, evidence, proof"`

---

### Task 3: Atomic switch — status model + pipeline states + gate rewiring

This task flips the status default, teaches the policy/checker the verification states, and reroutes the gate/eval/GUI through `blocksGate` — **all together**, because the P2① token `lead` ("don't block") and the P2② token `lead` ("unverified → blocks") have opposite gate meaning, so any partial change leaves the suite red. It is one task so each commit is green.

**Files:**
- Modify: `src/core/prompts.js` (`normalizeFinding` status default `'blocking'`→`'lead'`), `src/core/findings.js` (`applyFindingPolicy`), `src/core/checker.js`, `src/core/report.js`, `scripts/eval/match.js`, `src/public/run.js`, `src/core/config.js` threading if needed.
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `blocksGate` (Task 1), the schema fields (Task 2).
- Produces:
  - `normalizeFinding` default `status: 'lead'`.
  - `applyFindingPolicy` marks test-file findings `status: 'not_testable'` (was `'lead'`); it no longer sets status from category (category is a `blocksGate` input); dedup carries the representative's new fields.
  - `checkFindings`: confirm → `status:'confirmed'` + `proof: {method:'checking-pass', line, reason}` + `evidence: {line, snippet}`; reject → `status:'not_reproduced'`; any failure leaves `status` unchanged (stays `'lead'`, still blocks by default).
  - `report.js` (`gateFailed`/`leadCount`/counts + markdown blocking-vs-leads split), `scripts/eval/match.js` (qualify), and `src/public/run.js` (lead split) all decide blocking via `blocksGate(f, config)` (match.js/run.js import it from `src/core/findings.js` or mirror it faithfully).

- [ ] **Step 1: Write the failing tests** (pipeline states, gate via blocksGate, and default parity)

```js
test('normalizeFinding now defaults status to lead', () => {
  const f = parseFindings(JSON.stringify({ findings: [{ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm' }] }), ['a.js']).findings[0];
  assert.equal(f.status, 'lead');
});

test('applyFindingPolicy marks test-file findings not_testable', () => {
  const out = applyFindingPolicy([{ file: 'x.test.js', line: 1, severity: 'major', category: 'security', message: 'm', status: 'lead' }]);
  assert.equal(out[0].status, 'not_testable');
});

test('checkFindings sets confirmed/proof, not_reproduced, and is fail-safe to lead', async () => {
  const files = { 'a.js': 'export const x=1;\n' };
  const f = () => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', status: 'lead' });
  assert.equal((await checkFindings([f()], { files, config: withFakeChecker('confirmed') }))[0].status, 'confirmed');
  assert.equal((await checkFindings([f()], { files, config: withFakeChecker('confirmed') }))[0].proof.method, 'checking-pass');
  assert.equal((await checkFindings([f()], { files, config: withFakeChecker('unconfirmed') }))[0].status, 'not_reproduced');
  assert.equal((await checkFindings([f()], { files, config: withFakeChecker('CRASH') }))[0].status, 'lead'); // fail-safe
});

test('report gate uses blocksGate: default blocks lead not not_reproduced; strict blocks only confirmed', () => {
  const mk = (status) => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', status });
  const gate = (findings, over) => buildReportFor(findings, { severityGate: 'major', securityOnly: true, proofGate: false, ...over }).gateFailed;
  assert.equal(gate([mk('lead')]), true);
  assert.equal(gate([mk('not_reproduced')]), false);
  assert.equal(gate([mk('lead')], { proofGate: true }), false);
  assert.equal(gate([mk('confirmed')], { proofGate: true }), true);
});

test('eval matcher credits via blocksGate (not_reproduced is not a hit, lead is)', () => {
  const gt = { vulnerabilities: [{ id: 'B1', class: 'access-control', difficulty: 'basic', locations: [{ file: 'a.js', lines: [1,1] }] }], decoys: [] };
  const f = (status) => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', status });
  assert.deepEqual(matchReport([f('lead')], gt).caughtVulnIds, ['B1']);
  assert.deepEqual(matchReport([f('not_reproduced')], gt).caughtVulnIds, []);
});
```

(`buildReportFor` is a tiny test helper that runs findings through `buildReport` with the given config. For `match.js`'s config, use a fixed `{severityGate:'major', securityOnly:true, proofGate:false}` (its historical qualify semantics) and keep it backward-neutral.)

- [ ] **Step 2: Run to verify they fail** → FAIL.
- [ ] **Step 3: Implement the whole switch together.** Flip the `normalizeFinding` default to `'lead'`; set `not_testable`/`confirmed`+proof/evidence/`not_reproduced` in the policy/checker (fail-safe leaves `lead`); replace the `status !== 'lead'` checks in `report.js` and the `match.js` qualify gate and the `run.js` lead split with `blocksGate`. Thread `config` where needed. Then **update every existing P2① test** that asserted the old binary demotion (`status: 'lead'` for test files/unconfirmed, gate on `blocking`) to the new states (`not_testable`/`not_reproduced`) and the new gate — keeping each test's intent. `evidence.snippet` = a few lines around the cited line from `files[finding.file]`.
- [ ] **Step 4: Run the full suite** — `npm test` → PASS. The `scan`, dashboard, retry, and prior P2① integration tests must pass with **default-config gate output unchanged from P2①** (this is the headline parity check; if any flips, the semantics or legacy map is wrong — fix the code, not the assertion).
- [ ] **Step 5: Commit** — explicit `git add` of the changed files + `scripts/test.js`; `git commit -m "[P2-07/08] Verification status model and blocksGate-routed gate"`

---

## After the plan: verify no regression (operator step, needs the API key)

Not a code task — after the branch is green, with `DEEPSEEK_API_KEY` set and **default config** (`proofGate` off):

```bash
node scripts/eval/run.js --case shop --model deepseek/deepseek-flash --runs 1
```

Expect the P2① numbers reproduced (recall ~90%, precision ~95%, within run-to-run noise) — this is the "default preserves P2①" safety check, not a new metric. Commit the snapshot. (A separate run with `OC_PROOF_GATE=1` can later show strict-mode gate behaviour once the checker's confirm-recall is tuned.)
