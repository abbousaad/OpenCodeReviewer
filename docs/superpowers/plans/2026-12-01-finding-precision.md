# Finding precision: sharper skills + a checking pass — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Raise the reviewer's precision (baseline 63.7%, 23 false alarms on correct code) without losing recall (98.3%), by scoping findings to security/business-rule issues, sharpening the skill prompts against the four recorded false-alarm patterns, and adding a checking pass that demotes unconfirmed findings to non-blocking leads.

**Architecture:** Findings gain a `status` (`blocking` | `lead`) and a `rule` id. A pure policy (`src/core/findings.js`) demotes non-security categories, test-file findings, and duplicates; a checking pass (`src/core/checker.js` + a tool-less `check` agent) re-verifies each remaining blocking finding in isolation with its imported files (reusing `src/core/imports.js`) and demotes the unconfirmed. The gate fails only on blocking findings. Every step is measured on the P1-03 eval.

**Tech Stack:** Node.js ESM, `node:test`, no new dependencies. Reuses `src/core/opencodeClient.js`, `src/core/imports.js`, and the P1-03 eval harness.

**Spec:** `docs/superpowers/specs/2026-12-01-finding-precision-design.md`

## Global Constraints

- A finding is `{ file, line, severity, category, message, suggestion, status, rule }`. `status` is `'blocking'` (default) or `'lead'`; **a finding with no `status` is treated as blocking** (backward compat). `rule` is a string id or `null`, provided by the model.
- **Gate:** `gateFailed = findings.some(f => f.status !== 'lead' && meetsGate(f.severity, severityGate))`. `meetsGate` and `SEVERITY_ORDER` are unchanged.
- **Blocking categories** = `security, bug, logic, business-rule`. `performance, maintainability, style, architecture` are demoted to `lead` by default; a config option restores them as blocking. `status` is assigned by our pipeline, never trusted from the model.
- **Checking pass** is behind config `checkFindings` (default `true`). On any checker error, timeout, or cancel it **leaves the finding blocking** — never demote on failure (protects recall). It reuses `opencodeClient` and a new tool-less `check` agent in `opencode.json`; no new dependency.
- **Eval matcher** (`scripts/eval/match.js`) qualify gate becomes: `severity ∈ {major, critical}` AND `category ∈ {security, bug, logic, business-rule}` AND `status !== 'lead'` AND `line != null`. This is backward-neutral on pre-P2 snapshots (old findings have no `status` → blocking; no `business-rule` category present), so the existing baseline stays comparable.
- Test-file globs: `**/*.test.*`, `**/*.spec.*`, `**/test/**`, `**/tests/**`.
- Tests live in `scripts/test.js` and run with `npm test`.

## Review Focus

- **A real security bug the model labels `bug` or `logic`** must stay blocking — category scoping must not demote it (recall protection). — Task 2 test.
- **The checking pass on failure (error/timeout) must leave the finding blocking**, and must not demote a confirmed finding. — Task 4 test.
- **A path that merely contains "test" but is not a test file** (e.g. `src/latest/x.js`, `src/contest.js`) must NOT be force-leaded — the globs must be anchored to test files/dirs. — Task 2 test.
- **Dedup must keep the highest severity and the blocking-most status** and never drop a distinct higher-severity finding. — Task 2 test.
- **Backward compatibility:** a finding/report with no `status` still gates correctly (blocking), so old saved runs and `checkFindings: false` behave as before. — Task 1 test.

---

### Task 1: Finding status + rule, and the lead-aware gate

**Files:**
- Modify: `src/core/prompts.js` (`normalizeFinding`, the JSON contract text)
- Modify: `src/core/report.js` (`gateFailed`, counts)
- Modify: `scripts/eval/match.js` (qualify gate)
- Test: `scripts/test.js`

**Interfaces:**
- Produces: finding objects with `status: 'blocking'|'lead'` (normaliser defaults `'blocking'`) and `rule: string|null` (from the model). `buildReport` result keeps its shape; `gateFailed` ignores leads; add `leadCount`.

- [ ] **Step 1: Write the failing tests**

```js
test('normalizeFinding carries rule and defaults status to blocking', () => {
  const f = parseFindings(JSON.stringify({ findings: [
    { file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', rule: 'R3' },
  ] }), ['a.js']).findings[0];
  assert.equal(f.status, 'blocking');
  assert.equal(f.rule, 'R3');
});

test('the gate ignores leads but a finding with no status still blocks', () => {
  const mk = (over) => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', ...over });
  assert.equal(gateFailedFor([mk({ status: 'lead' })]), false);
  assert.equal(gateFailedFor([mk({ status: 'blocking' })]), true);
  assert.equal(gateFailedFor([mk()]), true); // no status → blocking (backward compat)
});

test('eval matcher does not credit a lead as a hit', () => {
  const gt = { vulnerabilities: [{ id: 'B1', class: 'access-control', difficulty: 'basic', locations: [{ file: 'a.js', lines: [1, 1] }] }], decoys: [] };
  const f = (over) => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', ...over });
  assert.deepEqual(matchReport([f({ status: 'lead' })], gt).caughtVulnIds, []);
  assert.deepEqual(matchReport([f({ status: 'blocking' })], gt).caughtVulnIds, ['B1']);
});
```

(`gateFailedFor` is a tiny test helper that runs the findings through `buildReport` with `severityGate: 'major'` and returns `report.gateFailed`; define it in the test file.)

- [ ] **Step 2: Run to verify they fail** — `node --test --test-name-pattern="normalizeFinding carries rule|gate ignores leads|matcher does not credit a lead" scripts/test.js` → FAIL.
- [ ] **Step 3: Implement.** `normalizeFinding`: add `rule: typeof f.rule === 'string' ? f.rule : null` and `status: 'blocking'`. Add `rule` to the JSON contract block in the prompt. `report.js`: change `gateFailed` per Global Constraints; add `leadCount = findings.filter(f => f.status === 'lead').length`. `match.js`: add `status !== 'lead'` and `'business-rule'` to the qualify gate.
- [ ] **Step 4: Run to verify they pass** → PASS.
- [ ] **Step 5: Commit** — `git commit -m "[P2-01] Add finding status/rule and make the gate ignore leads"`

---

### Task 2: Finding policy — category scope, test-file leads, dedup

**Files:**
- Create: `src/core/findings.js`
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: findings with `status`/`category` from Task 1.
- Produces: `const BLOCKING_CATEGORIES = ['security','bug','logic','business-rule']`; `isTestFile(path): boolean`; `applyFindingPolicy(findings, { securityOnly = true, dupWindow = 3 } = {}): Finding[]` — pure. Demotes to `lead`: findings whose `category` is not blocking (when `securityOnly`), and findings in test files; then merges duplicates (same file, `|Δline| ≤ dupWindow`) into one, keeping the highest severity, `status: 'blocking'` if any merged finding is blocking, and joined distinct messages. Order is deterministic (by file, then line).

- [ ] **Step 1: Write the failing tests**

```js
const F = (o) => ({ file: 'a.js', line: 10, severity: 'major', category: 'security', message: 'm', suggestion: '', status: 'blocking', ...o });

test('applyFindingPolicy demotes non-security categories but keeps bug/logic blocking', () => {
  const out = applyFindingPolicy([F({ category: 'style' }), F({ category: 'performance', line: 40 }), F({ category: 'bug', line: 70 }), F({ category: 'logic', line: 90 })]);
  const byLine = Object.fromEntries(out.map((f) => [f.line, f.status]));
  assert.equal(byLine[10], 'lead');   // style → lead
  assert.equal(byLine[40], 'lead');   // performance → lead
  assert.equal(byLine[70], 'blocking'); // bug stays
  assert.equal(byLine[90], 'blocking'); // logic stays
});

test('test files are demoted to leads; look-alike paths are not', () => {
  assert.equal(isTestFile('src/modules/x.test.js'), true);
  assert.equal(isTestFile('test/integrations.test.js'), true);
  assert.equal(isTestFile('src/latest/x.js'), false);
  assert.equal(isTestFile('src/contest.js'), false);
  const out = applyFindingPolicy([F({ file: 'x.test.js' }), F({ file: 'src/latest/x.js', line: 10 })]);
  assert.equal(out.find((f) => f.file === 'x.test.js').status, 'lead');
  assert.equal(out.find((f) => f.file === 'src/latest/x.js').status, 'blocking');
});

test('duplicates merge, keeping highest severity and blocking status', () => {
  const out = applyFindingPolicy([
    F({ line: 10, severity: 'minor', message: 'a' }),
    F({ line: 11, severity: 'critical', message: 'b' }),
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].severity, 'critical');
  assert.equal(out[0].status, 'blocking');
  assert.match(out[0].message, /a/);
  assert.match(out[0].message, /b/);
});
```

- [ ] **Step 2: Run to verify they fail** → FAIL (not defined).
- [ ] **Step 3: Implement `findings.js`** per the Interfaces block. `isTestFile` uses anchored regexes (segment `test`/`tests`, or basename ending `.test.*`/`.spec.*`), not a bare substring. Keep it pure.
- [ ] **Step 4: Run to verify they pass** → PASS.
- [ ] **Step 5: Commit** — `git commit -m "[P2-03] Add finding policy: security scope, test-file leads, dedup"`

---

### Task 3: Sharper skills + security/rule prompt

**Files:**
- Modify: `skills/owasp-web-review/SKILL.md`, `skills/owasp-api-review/SKILL.md`
- Modify: `src/core/prompts.js` (the review prompt instructions)
- Test: `scripts/test.js`

**Interfaces:**
- Consumes/produces: no code interface change; shapes the model's output so Tasks 1–2 and the eval see fewer blocking false alarms. Validation is primarily the eval (operator run); the unit test pins that the directives are present.

- [ ] **Step 1: Write the failing test**

```js
test('skills and prompt carry precision discipline and the rule ask', () => {
  const web = readFileSync(new URL('../skills/owasp-web-review/SKILL.md', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../skills/owasp-api-review/SKILL.md', import.meta.url), 'utf8');
  for (const text of [web, api]) {
    assert.match(text, /unseen|not shown|applied elsewhere|mount/i);   // cat 2: unseen middleware → unverified
    assert.match(text, /lead|do not flag|non-blocking|hardening/i);    // cat 1/3 discipline
  }
  const prompt = batchReviewPrompt({ files: [{ path: 'a.js', content: 'x' }], contextText: '- **R1** rule' });
  assert.match(prompt, /rule/i);   // asks the model to cite the business rule id
});
```

- [ ] **Step 2: Run to verify it fails** → FAIL (directives/ask absent).
- [ ] **Step 3: Rewrite the skills and prompt.** Add explicit "do not flag as blocking (make it a lead/mark unverified)" rules for: generic hardening not required by a rule or concrete exploit (cat 1); routes/helpers whose control may be applied in code not shown — mark unverified, never a blocking "missing auth" (cat 2); speculation or framework-version assumptions (cat 3). Ask the model to set `rule` to the business-rule id it breaks and to prefer security + business-rule findings. Keep the existing skill content and style.
- [ ] **Step 4: Run to verify it passes** → PASS.
- [ ] **Step 5: Commit** — `git commit -m "[P2-01] Sharpen review skills against the recorded false-alarm patterns"`

---

### Task 4: Checking pass (`checker.js` + `check` agent)

**Files:**
- Modify: `opencode.json` (add a tool-less `check` agent)
- Modify: `src/core/opencodeClient.js` (`runOpenCode` currently hardcodes `--agent review`; add an `agent` option, default `'review'`, so the checker can call `--agent check`)
- Create: `src/core/checker.js`
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: findings (Task 1 shape), a `files` map `{ path -> content }` for the reviewed set, `config`, `imports.js` (`localImports`), `opencodeClient.runOpenCode(prompt, model, { agent: 'check', signal, timeoutSeconds })`.
- Produces: `checkFindings(findings, { files, config, signal }): Promise<Finding[]>` — for each **blocking** finding with `meetsGate(severity, config.severityGate)`, one call to the `check` agent via `opencodeClient` with the finding + its file + the files it imports; parse `{ verdict: 'confirmed'|'unconfirmed', line, reason }`. `unconfirmed` → `status: 'lead'` (record `checkedReason`); `confirmed` → stays blocking (record `checkedLine`). Non-blocking or below-gate findings pass through untouched. Any thrown error/timeout/abort for a finding → leave it blocking.

- [ ] **Step 1: Write the failing tests** (fake `opencode` answering the `check` agent, same on-PATH pattern as the scan tests)

```js
// helper builds a fake `opencode` that returns CHECK_VERDICT for the --agent check calls
test('checkFindings demotes unconfirmed, keeps confirmed, and is fail-safe', async (t) => {
  const files = { 'a.js': "import './b.js';\nexport const x=1;\n", 'b.js': 'export const y=1;\n' };
  const blocking = { file: 'a.js', line: 2, severity: 'major', category: 'security', message: 'm', status: 'blocking' };
  const lead = { ...blocking, line: 1, status: 'lead' };
  const confirmed = await checkFindings([blocking], { files, config: withFakeChecker('confirmed') });
  assert.equal(confirmed[0].status, 'blocking');
  const unconfirmed = await checkFindings([blocking], { files, config: withFakeChecker('unconfirmed') });
  assert.equal(unconfirmed[0].status, 'lead');
  const leftAlone = await checkFindings([lead], { files, config: withFakeChecker('unconfirmed') });
  assert.equal(leftAlone[0].status, 'lead'); // already a lead, not re-checked
  const onError = await checkFindings([blocking], { files, config: withFakeChecker('CRASH') });
  assert.equal(onError[0].status, 'blocking'); // fail-safe: error leaves it blocking
});
```

(`withFakeChecker` points `config`/PATH at a fake `opencode` that emits the given verdict, or exits non-zero for `'CRASH'`; model-call plumbing mirrors the existing reviewer fake.)

- [ ] **Step 2: Run to verify they fail** → FAIL.
- [ ] **Step 3: Implement.** Parameterize the agent in `opencodeClient.runOpenCode` (new `agent` option, default `'review'`; the existing `--standalone`/`--format json`/`-m` handling is unchanged). Add the `check` agent to `opencode.json` (tools denied, like `review`). `checker.js`: build the candidate file set for a finding as its own file + `localImports(file, content, fileSet)`; compose a strict-JSON check prompt; call `runOpenCode(prompt, config.model, { agent: 'check', signal })`; parse with the reviewer's parse-and-retry discipline; map verdict → status; wrap each finding's check in try/catch so a failure leaves it blocking. Deterministic order. (The Task-4 unit test drives the fake `check` agent in-process, so it sets `process.env.PATH` to the fake bin for the call and restores it after; `withFakeChecker` encapsulates that.)
- [ ] **Step 4: Run to verify they pass** → PASS.
- [ ] **Step 5: Commit** — `git commit -m "[P2-06] Add a checking pass that demotes unconfirmed findings to leads"`

---

### Task 5: Wire policy + checking pass into the review flow

**Files:**
- Modify: `src/core/config.js` (`checkFindings` default `true`; the security-scope option), `src/core/scan.js` (`reviewScan`), and the CI report path that calls `buildReport`
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `applyFindingPolicy` (Task 2), `checkFindings` (Task 4).
- Produces: unchanged `reviewScan`/CI return shape, now with findings run through `applyFindingPolicy` then (when `config.checkFindings`) `checkFindings` before `buildReport`. The files map passed to `checkFindings` is the reviewed batch contents already in hand (no second disk read).

- [ ] **Step 1: Write the failing integration test** — a standalone `scan` (fake `opencode`: `review` agent returns a security finding on correct code + a `style` finding; `check` agent returns `unconfirmed`) and assert the report ends with those findings as **leads**, `gateFailed` false, and `leadCount ≥ 2`. Model the fixture on the existing `scan` test; set `checkFindings` on.
- [ ] **Step 2: Run to verify it fails** → FAIL.
- [ ] **Step 3: Implement.** Add config keys + validation/defaults. In `reviewScan` (and the CI path), after collecting findings and before `buildReport`: `applyFindingPolicy(findings, { securityOnly })`, then `if (config.checkFindings) findings = await checkFindings(findings, { files, config, signal })`. Thread the batch file contents as the `files` map.
- [ ] **Step 4: Run the full suite** — `npm test` → PASS (new tests green; existing scan/CI/dashboard tests still pass, since default findings have no demotion triggers in those fixtures — adjust any that now see a lead).
- [ ] **Step 5: Commit** — `git commit -m "[P2-06] Run finding policy and the checking pass before the report"`

---

### Task 6: Show leads distinctly in the GUI

**Files:**
- Modify: `src/public/run.js`, `src/public/run.html` (and `benchmark.js` if it lists findings)
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: report findings carrying `status`.
- Produces: blocking findings shown as today; leads shown in a separate, clearly-labelled, non-blocking group with their `rule`/`checkedReason` when present. No gate/behaviour change.

- [ ] **Step 1: Write the failing test** — assert the run page renders a leads section when a report has `status: 'lead'` findings. If a DOM test is impractical, assert the server serves the report with `status` intact and that `run.js` references a leads container id; keep it a real check, not a tautology.
- [ ] **Step 2: Run to verify it fails** → FAIL.
- [ ] **Step 3: Implement** the leads grouping, reusing existing styles/`common.js` helpers and the light/dark theme.
- [ ] **Step 4: Run the full suite** → PASS.
- [ ] **Step 5: Commit** — `git commit -m "[P2-01] Separate leads from blocking findings in the dashboard"`

---

## After the plan: measure (operator step, needs the API key)

Not a code task — run after the branch is green, with `DEEPSEEK_API_KEY` set:

```bash
node scripts/eval/run.js --case shop --model deepseek/deepseek-flash --runs 3   # checkFindings on
```

Compare to the recorded baseline (recall 98.3 / precision 63.7 / 23 fixed FAs). Success = precision up and fixed false alarms down with recall roughly held. Optionally run once with `checkFindings` off to isolate the skills-only delta from the checking-pass delta. Commit the new snapshot to `benchmark/eval-results/`.
