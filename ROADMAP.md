# Roadmap

This roadmap compares the current tool with the Master's final project brief,
*OpenCodeReviewer: A Secure, Multi-Agent AI Platform for Reviewing Large
Codebases and Validating Business Logic Vulnerabilities*, and orders the
remaining work. Section numbers (§) refer to the brief.

Status as of 2026-12-19: 1.0.0 released (tag `v1.0.0`, 2026-12-09; see
`CHANGELOG.md`). Next: v1.1, see the "v1.1 release checklist". Items marked
with a task ID, for example *(P0-01)*, landed with that task.

## Tracking

Every task has an ID of the form `P<phase>-<number>`, for example `P3-02`.
The same ID is used everywhere the task appears:

| Where | Format | Example |
| --- | --- | --- |
| Roadmap | `**P3-02**` at the start of the task | `- [ ] **P3-02** Flow-based batches …` |
| Issue title | `[P3-02] <task>` | `[P3-02] Group related files in one batch` |
| Branch | `p3-02-<short-name>` | `p3-02-flow-batches` |
| Commit and PR title | `[P3-02] <change>` | `[P3-02] Group files by imports before batching` |
| PR description | `Closes #<issue>` | `Closes #42` |

Each issue carries the label of its phase (`phase-0` … `phase-10`) and,
once planned, the milestone of its release (`v1.1`, `v1.2`, `v1.3`). When a PR
merges, tick the task here in the same PR. IDs are never reused: a dropped
task keeps its ID and is struck through.

Older issues that predate this scheme are mapped to an ID in the task text.
Create a task's issue when the task is planned into a release or picked up,
before the branch.

## Where we are

### Done

**Shared engine, three entry points (§2, WP2, partly)**

- One `src/core/` engine used by both the CLI (`src/cli.js`) and the web
  dashboard (`src/server.js`).
- CLI `ci` command: Git ranges (`--base/--head/--merge-base`), automatic CI
  scope detection (GitLab, GitHub, Gitea), unified diffs from any VCS
  (`--diff`), `--gate`, `--model`, `--config`, `--concurrency`, `--dry-run`.
- CLI `scan` command: the dashboard's full-codebase review from the command
  line, with `--path` to limit it to one folder *(P1-07)*.
- Exit codes for pipelines: `0` pass, `1` gate failed, `2` bad config,
  `3` fatal or incomplete review.
- Docker image published as `ghcr.io/abbousaad/opencodereviewer`, running
  the OpenCode it ships with (1.19.6) *(P10-06, P10-07)*; GitLab and Gitea
  examples, CI on Node 22/24/26, Dependabot.

**Web application (§2)**

- Sign-in with a forced change of the default password, lockout after failed
  attempts, host-name allow-list against DNS rebinding.
- Saved repositories: local folder, ZIP/folder upload with a hardened
  extractor, shallow `https://` clone limited to allowed hosts.
- Run queue, live progress over SSE, cancel, run history that survives
  restarts, retry of failed batches *(P0-01)*.
- Findings grouped by file with filters, Markdown and JSON export;
  suppressed findings listed on the run page *(P2-11)*.
- Settings page with write-only secrets and spend totals; model prices
  *(P0-01)*.
- Light and dark themes *(P9-07)*.

**Finding quality (§3.4, §3.5, first steps)**

- Security and business-rule findings only by default; test files do not
  count toward the gate; duplicates on nearby lines are merged *(P2-01,
  P2-03, P2-04)*.
- Findings carry `id`, `cwe`, `owasp`, `cvss`, `rule`, `evidence`, `status`
  and `proof` *(P2-07)*.
- A checking pass re-reads each finding at or above the gate with its
  imports. Findings it rejects, including speculation about unseen code, no
  longer fail the gate; confirmed findings, and any whose check failed, still
  do. Blocking on confirmed findings only is the `proofGate` setting, off by
  default *(P2-05, P2-06, P2-08)*.
- Inline suppression comments and a baseline file dismiss false alarms
  *(P2-11)*.

**Large codebases (§3.1, first steps)**

- Files are batched by count and bytes, with import-connected JS/TS files
  kept in one batch *(P3-01)*; oversized files are split by line range and
  diffs by hunk instead of being truncated.
- A clipped line (minified code) marks the review incomplete, so CI exits `3`
  instead of passing silently.
- `--dry-run` shows batches and estimated input tokens before paying.
- Token and USD cost tracking per run and in total.

**Hardening (§3.2, first steps)**

- Reviews run as a `review` agent with every OpenCode tool denied *(P0-01)*.
- A repository's own `review.config.json` cannot change the model, gate,
  context requirement or request rate.
- Config files are validated; unknown keys fail the run.
- In CI, business rules, context files, review settings and suppressions come
  from the target branch, so a pull request cannot rewrite the rules it is
  judged by *(P4-02, P2-11)*.
- Secrets are masked before any code reaches the model *(P4-03)*.

**Skills (§3.3, first steps)**

- Two always-loaded skills: OWASP Web Top 10 2025 and OWASP API Top 10 2023.

**Business rules**

- `BUSINESS_LOGIC.md` and a project context file are added to every prompt;
  rules are numbered (R1, R2 …) and findings name the rule they break
  *(P2-02)*.

**Benchmark (§6, first steps)**

- The shop case: a vulnerable app with 21 planted bugs and 8 decoys, and its
  fixed version *(P1-02, P1-04)*.
- `scripts/eval/` scores recall, precision, F1, paired recall and decoy hits
  over several runs, crediting a finding only when its claim fits the bug
  *(P1-03, P1-09)*.

### Gaps against the brief

| Brief | Gap today |
| --- | --- |
| §3.1 Coverage | No per-file record of reviewed / skipped (with reason) / failed *(P3-02)*. Import-connected JS/TS files share a batch *(P3-01)*, but non-JS languages and call/route relationships still rely on folder adjacency. No syntax-aware splitting, no full code graph, no entry-point map, no layered passes, no shared memory between batches, no budget stop. |
| §3.1 Written guarantees | Rules are numbered (R1, R2 …) and findings name the rule they break *(P2-02)*, but nothing drafts `BUSINESS_LOGIC.md` when it is missing. |
| §3.2 Threat model | No threat model document. Rules and settings come from the target branch in CI *(P4-02)* and secret masking is pattern-based *(P4-03)*, but no "repository text is data" rule is tested against prompt-injection samples *(P4-04)*, OpenCode runs from the app folder *(P4-05)*, and verdicts are not tamper-protected *(P4-06)*. |
| §3.3 Multi-agent | One review prompt per batch plus a checking pass for findings at or above the gate *(P2-06)*. No planner, specialist reviewers or verifier. Skills loaded by stack, surface and family are planned for v1.1 to v1.3 *(P5-04, P5-05, P5-09 to P5-13)*. |
| §3.4 Live validation | None. Findings carry a status (`lead`, `confirmed` …) *(P2-07)*, but `confirmed` means the checking pass agreed, not that the bug was replayed: no proof test, sandbox, browser or API agent. |
| §3.5 False positives | Measured by the eval on one benchmark app only; a second case comes in v1.1 *(P1-08)*. Findings the checking pass rejects stop blocking *(P2-06)*, and suppressions and a baseline dismiss false alarms *(P2-11)*. No AI triage of scanner output, no per-file verdict cache. |
| §3.6 Single pipeline step | No connectors for Semgrep, SCA, secret scanning or ZAP. No SARIF 2.1.0 / CycloneDX import or SARIF export. A single severity gate instead of a YAML policy. |
| §3.7 Learning | No pattern memory, no anti-patterns, no poisoning defences. |
| §6 Evaluation | One benchmark case (the shop app, 21 planted bugs and 8 decoys), an eval harness with a claim-aware matcher, and baselines *(P1-02 to P1-04, P1-09)*. No second case yet *(P1-08)* and no comparison with other tools *(P1-06, P10-01)*. |
| §7 Deliverables | No PR comments or GitHub Action wrapper; no thesis material in the repository. |

### Lessons from the first full review

Run `aa75d274` (2026-11-24, `deepseek/deepseek-flash`) reviewed the todo lab
app, which has two bugs planted against its `BUSINESS_LOGIC.md`.

- **Both planted bugs were found:** delete without an owner check
  (`todo.repository.js:22`, critical, with the full route → service → SQL
  chain) and rename of a completed todo (`todo.repository.js:17`, major, but
  filed as `logic` rather than a business-rule violation).
- **31 findings in total.** Of the 5 major or critical findings, 2 are the
  planted bugs, 1 is false (below), and 2 are general hardening advice that
  the rules don't ask for (sign-in rate limiting, logging of denied requests).
  Measured against the ground truth only, **2 of 5 findings that can block a
  merge match a planted bug**.
- **False positive from batching:** `app.js:33` "missing `await`" (major).
  `handleAuthenticated` is synchronous, but `app.js` and `auth.routes.js`
  were in different batches, so the model never saw it. This finding alone
  fails the `major` gate.
- **Other false or speculative findings:** `todo.validation.js:21` claims an
  untrimmed title is stored (the service trims it); `auth.repository.js:4`
  guesses about a "(unseen)" service, which the skill already forbids.
- **Noise:** a duplicate of the critical finding at info level, 7 findings on
  test files, and most of the 26 minor and info findings are style or
  maintainability.
- **Cost:** about 266k input tokens for a ~20-file app; the cost showed as
  unavailable (fixed by the pricing work in P0-01).

These lessons are tracked as P1-01, P2-01 to P2-06 and P3-01. P1-01 (the
benchmark that now measures them) and P3-01 (import-aware batching, which
fixes the cross-batch false positive above) are **done**; the quantitative
baseline lives in `benchmark/eval-results/`. The finding-quality lessons
(P2-01 to P2-06) shipped in 1.0; their effect is measured in the Phase 2
intro below.

### Status after 1.0.0: the NodeGoat run

Runs `261298f9` (`deepseek/deepseek-flash`) and `7ebcb836`
(`deepseek/deepseek-v4-pro`), 2026-12-09, scanned OWASP NodeGoat
(`c5cb68a`) with the published 1.0.0 image: 44 files in 8 batches, 39 and
44 findings, no errors, about $0.10 and $0.22.

- **CSRF was missed by both models.** NodeGoat has its `csrf()` middleware
  commented out in `server.js` and forms that post without a token. Flash
  named it only as an unverified lead in a batch summary; Pro reported none.
- **Why:** the prompt sends "a control that may live in code not shown" to
  the summary, not to findings; `server.js` (batch 3) and the routes that
  change state (batches 1-2) were reviewed apart; and the views
  (`app/views/*.html`) were never reviewed, since every reviewed file is
  `.js`.
- **The benchmark cannot see it:** the shop case has no CSRF bug and
  `benchmark/cwe-classes.json` has no `csrf` class, so the 91.7% recall
  says nothing about missing-control bugs.
- **Other evidence issues:** some findings cite the wrong line (Pro puts the
  HTTP listener at `server.js:111`, whose snippet is the commented CSRF
  code), and the checker confirmed claims the source contradicts (missing
  `httpOnly`, which `express-session` sets by default; XSS through a
  `website` field rendered in an input value).

P1-08 plants a CSRF bug (cookie session, a form route with no token check,
and a decoy route that checks one) to measure three fixes, each its own v1.1
task: missing controls as findings when the code shown proves them (P5-10),
the app entry file sent with every route batch (P3-14), and templates in
scans (P3-13).

## Plan

The phases are ordered by dependency. Phase 0 and Phase 1 come first because
every later claim (fewer false positives, better recall, memory helps) has to
be measured on a benchmark, and every later feature needs a structured
finding model and coverage data to build on.

### Phase 0: Study and architecture (WP1)

- [x] **P0-01** Merge `feat/retry-and-pricing` (retried calls, model prices,
      partial token flags).
- [ ] **P0-02** State-of-the-art notes: SAST limits, LLM code review,
      multi-agent systems; read Shannon, alibaba/open-code-review,
      spencermarx/open-code-review, OpenReviewer and CybeDefend.
- [ ] **P0-03** Survey BAC-BENCH, BAC-Bench and the OWASP Benchmark: what each
      covers and what is missing (§6).
- [ ] **P0-04** Architecture document for the shared engine (WP2): pipeline
      stages, finding model, storage, how CLI / web / CI call it.
- [x] **P0-05** Close or re-scope the web app epic (#21) and its phases
      #17, #18 and #19, which #25–#27 delivered; keep #20 as P9-04.

### Phase 1: Benchmark and evaluation harness (WP8, started early)

- [x] **P1-01** First benchmark case with baseline numbers: delivered by the
      shop case (P1-02/P1-04 — 20 vulnerabilities, a chain and 8 decoys) scored
      by the P1-03 eval. Baseline recorded in `benchmark/eval-results/`
      (deepseek-flash, N=3: recall 98.3%, precision 63.7%). Supersedes the
      original todo-lab-app plan.
- [x] **P1-02** Benchmark layout: one vulnerable app and its fixed version per
      case, each with `BUSINESS_LOGIC.md` and a ground-truth file (file, line
      range, CWE, class, business rule, difficulty). Decoys (safe code that
      looks vulnerable) measure false positives; a checker keeps the ground
      truth equal to the fixed/vulnerable difference. First case: the shop API
      in `benchmark/cases/shop` (#34).
- [x] **P1-03** `scripts/eval/`: scans a case's fixed and vulnerable versions
      blind, credits findings to planted bugs with a deterministic location +
      severity/category rule (no second model), and reports precision, recall,
      F1, paired recall, coverage, decoy false positives, tokens / cost / time,
      and stability over N runs. Results are stored in `benchmark/eval-results/`
      and shown on a dashboard scoreboard page. First baseline (deepseek-flash,
      N=3): recall 98.3%, precision 63.7%, F1 77.0%, paired recall 86.7% (#31).
- [x] **P1-04** Cover the §6 range from basic to advanced: BOLA/BFLA, mass
      assignment, injection with filter/WAF bypass, SSRF, deserialization,
      prototype pollution, race conditions, auth/JWT flaws, business logic
      abuse, multi-step chains.
- [ ] **P1-05** Each case usable as a whole-repo scan and as a pull request.
- [ ] **P1-06** Baseline numbers for the current single-agent reviewer,
      Semgrep and CodeQL. The reviewer baseline is recorded (P1-03,
      `benchmark/eval-results/`); the Semgrep and CodeQL comparisons remain.
      Every later task that changes results reports its delta against this.
- [x] **P1-07** Headless `scan` command for full-codebase review from the CLI
      (#15), so the eval scripts can run whole-repo scans. Moved from P3-12.
- [ ] **P1-08** At least one large real-world repository with planted bugs,
      to measure coverage, cost and time where the context window matters
      (§3.1, §6). Includes a planted CSRF bug and its decoy, missed on
      NodeGoat (see "Status after 1.0.0"), and a re-run of the shop baseline
      on OpenCode 1.19.6 that checks the SHOP-08 and SHOP-20 misses with N=3
      (#62).
- [x] **P1-09** Matcher credits a finding only when its claim fits the bug
      (class or cited rule), not by location alone: a wrong finding on a
      bug's line currently counts as a catch (SHOP-20, SHOP-04 in #50).
- [ ] **P1-10** Second batch of shop vulnerabilities: stored XSS, ReDoS,
      command injection, upload bypass, unsafe deserialization, and XXE in a
      second case in Python (#37).

### Phase 2: Finding quality and proof-based reporting (§3.4, §3.5, §3.6, contribution 9)

Quick wins from the first full review come first in this phase.

P2-01 to P2-06 shipped as "P2① finding precision" (finding `status`/`rule`, a
security-scope + test-file + dedup policy, sharpened skills, and a checking
pass whose rejected findings stop blocking). Measured on the shop eval
(deepseek-flash, N=1): **precision 55.8% → 95.2%, false alarms on correct code
17 → 4, F1 70.3% → 92.5%**, with recall 95% → 90%. The recall dip was two
missed bugs (SHOP-08 crypto timing-safe compare, SHOP-20 business logic);
checking them is part of the shop baseline re-run in P1-08. P2-07, P2-08 and
P2-11 have since shipped; SARIF export and import and the YAML policy (P2-09,
P2-10, P2-12) remain.

- [x] **P2-01** Security-focused prompt by default: `src/core/prompts.js`
      asks for correctness, performance, maintainability and style. Keep only
      security and business-rule findings by default, with the other
      categories behind an option.
- [x] **P2-02** Findings name the business rule they break: number the rules
      in `BUSINESS_LOGIC.md` (R1, R2 …), ask the model for the rule ID, and add
      a `business-rule` category.
- [x] **P2-03** Test files do not count toward the gate: skip them by default
      (`**/tests/**`, `**/*.test.*`, `**/*.spec.*`) or review them as
      non-blocking.
- [x] **P2-04** Merge duplicate findings on the same file and nearby lines,
      keeping the highest severity (`src/core/report.js`).
- [x] **P2-05** Downgrade speculative findings to leads in code: a finding
      that refers to code the model did not see ("unseen", "if the service …")
      cannot block.
- [x] **P2-06** Checking pass for major and critical findings: a second call
      gets the finding, its code and the files it imports, and answers
      confirmed or not with the line it relied on. Unconfirmed findings become
      leads. First step toward the verifier (P5-03).
- [x] **P2-07** Extend findings with `id`, `cwe`, `owasp`, `cvss`, `rule`,
      `evidence`, `status` (`lead`, `confirmed`, `not_reproduced`,
      `not_testable`, `dismissed`) and `proof`.
- [x] **P2-08** Only findings with a proof can fail the gate; everything else
      is a lead. Until proof tests and live replays exist (Phase 7), a finding
      confirmed by the checking pass (P2-06) counts as proven, and the rule
      sits behind a setting so the gate keeps working.
- [ ] **P2-09** SARIF 2.1.0 export (#11).
- [ ] **P2-10** SARIF 2.1.0 and CycloneDX import.
- [x] **P2-11** Finding fingerprints, inline suppression comments and a
      baseline file (#14). Shipped without the planned rule that suppressions
      of secrets and critical findings need a person's approval: that is
      P2-14.
- [ ] **P2-12** YAML policy file: Block / Warn rules by severity, CVSS, CWE,
      OWASP category, scanner, age, branch; replaces `severityGate` and sets
      the exit code.
- [ ] **P2-13** Make the docs and the gate agree: the CHANGELOG and this
      roadmap say only confirmed findings fail the gate, but by default
      (`proofGate: false`) every finding the checking pass did not reject
      blocks. Either turn `proofGate` on by default or correct the wording
      (#72).
- [ ] **P2-14** Suppressions of secrets and critical findings need a person's
      approval: today a `review-ignore` comment or a baseline entry silences
      any finding, critical ones included (#74).

### Phase 3: Full coverage of large codebases (§3.1, WP3, contribution 2)

- [x] **P3-01** Keep related files in one batch: parse local JS/TS imports
      (`src/core/imports.js`), group import-connected files into clusters with a
      folder fallback for other languages, and pack clusters together instead of
      the alphabetical order in `src/core/batcher.js`. Deterministic, so retry
      still matches. Fixes the `app.js` / `auth.routes.js` split behind the false
      "missing `await`" finding. *(PR #41)*
- [ ] **P3-02** Coverage ledger: every in-scope file recorded as reviewed,
      skipped (with reason) or failed. A review cannot report "complete" while
      any file is unreviewed; the report includes a coverage section.
- [ ] **P3-03** Syntax-aware splitting with tree-sitter at function and class
      boundaries, replacing line-range splitting.
- [ ] **P3-04** Code graph (imports, calls, routes) and flow-based batches: the
      files of one feature reviewed together. Builds on P3-01.
- [ ] **P3-05** Entry-point map: routes, consumers, jobs, webhooks; who may
      call, what changes, the enforcing line, and a verdict per row (ok,
      finding, lead, not examined + reason). Saved between runs.
- [ ] **P3-06** Incremental reviews: only changed files and the entry points
      that reach them.
- [ ] **P3-07** Layered review: architecture/risk map pass, per-unit passes,
      cross-cutting pass.
- [ ] **P3-08** Shared memory: summaries (for example "how auth works") passed
      to later batches.
- [ ] **P3-09** Read-only navigation tools (find references, get definition) so
      agents fetch code on demand.
- [ ] **P3-10** Cost control: prompt caching of the shared context, a cost
      estimate in `--dry-run`, and a budget limit that stops the run.
- [ ] **P3-11** Completion check: a fresh agent re-checks coverage until it
      finds nothing new.
- ~~**P3-12** Headless `scan` command~~ Moved to P1-07.
- [ ] **P3-13** Review templates in scans (`.html`, `.ejs`, `.hbs`, `.pug`,
      `.jinja` and similar): NodeGoat's views were never reviewed because
      every reviewed file was `.js` (#68).
- [ ] **P3-14** Send the app entry file (`server.js`, `app.js`, `app.py` …)
      with every batch that holds routes, so app-wide middleware such as a
      CSRF check is in view when a route is judged (#69).

### Phase 4: Threat model and hardening (§3.2, WP4, contribution 3)

- [ ] **P4-01** Threat model document with STRIDE, OWASP Top 10 for LLM
      Applications and MITRE ATLAS.
- [x] **P4-02** Read `BUSINESS_LOGIC.md`, context files and review settings
      from the target branch in CI, not from the pull request. (#52)
- [x] **P4-03** Secret masking: detect and redact secrets before any code
      reaches the model; masked reader for `.env` and similar files.
- [ ] **P4-04** System rule in every agent prompt: repository text is data,
      never an instruction. Prompt-injection test corpus in the test suite,
      including a check that a repository cannot make the reviewer run a
      command or read `/data` (left over from #18).
- [ ] **P4-05** Agents keep read-only tools only and never see CI secrets.
      OpenCode runs from an empty temporary folder, not the app folder, and
      gets only the provider API key in its environment (left over from #18).
- [ ] **P4-06** Tamper-protected verdicts (signed or stored outside the
      reviewed branch) so a pull request cannot dismiss its own findings.
- [ ] **P4-07** One test per critical threat proving its mitigation.

### Phase 5: Multi-agent review and skills (§3.3, WP5, contribution 4)

- [ ] **P5-01** Planner that reads the entry-point map and assigns work.
- [ ] **P5-02** Specialist reviewers: BOLA, BFLA, mass assignment first, then
      the other classes.
- [ ] **P5-03** Verifier that re-checks each finding against the code and
      rules. Replaces the checking pass from P2-06.
- [ ] **P5-04** Skills by surface (identity and sessions, browser, files,
      outbound calls, data stores, messaging and APIs, exports and caches,
      infrastructure, AI agents), loaded only when the repository has that
      surface (P5-09).
- [ ] **P5-05** Skills by family (access rights, identity, input trusted too
      early, multi-step flows, money and limits).
- [ ] **P5-06** Review techniques in the skills: sibling-handler comparison,
      every role on every route, variant search after each finding, fail-open
      checks.
- [ ] **P5-07** Draft `BUSINESS_LOGIC.md` as numbered written guarantees from
      code, README and tests when missing; a person confirms it in the web
      app.
- [ ] **P5-08** Ablation: one agent vs several, with and without business
      rules.
- [ ] **P5-09** Skill loader: each skill declares when it applies
      (languages, frameworks, file patterns, imports); a detector picks the
      skills for each batch under a size cap; the report lists the skills each
      batch used. The precision rules now copied into both OWASP skills move
      into one always-on `core-precision` skill. No change in results (#67).
- [ ] **P5-10** Missing-controls skill: CSRF, security headers, rate limits
      on sign-in and reset. A missing control becomes a finding when the code
      shown proves it is absent (for example the app entry file and a
      state-changing form route), not only a lead in the summary (#70).
- [ ] **P5-11** Express and Node framework pack: middleware order, body
      parsers, `res.render` and template engines, session and cookie
      settings, error handlers (#71).
- [ ] **P5-12** Python framework pack (FastAPI, Django, Flask), measured on
      the Python case from P1-10.
- [ ] **P5-13** More framework packs: Spring, Rails, Go `net/http`, Laravel.
- [ ] **P5-14** Team skills (optional): a repository adds its own skills,
      for example for an internal auth library. In CI they are read from the
      target branch, like the business rules, so a pull request cannot add a
      skill that silences its own findings.

### Phase 6: Scanner connectors and AI triage (§3.5, §3.6, contribution 1)

- [ ] **P6-01** Connectors: Semgrep (SAST), an SCA tool (for example
      OSV-Scanner or Trivy), a secret scanner (for example Gitleaks), OWASP
      ZAP (DAST); SaaS connectors through SARIF import (P2-10).
- [ ] **P6-02** Correlation: deduplicate across tools and link related
      findings (for example a SAST finding confirmed by DAST).
- [ ] **P6-03** AI triage of every scanner finding: not exploitable,
      theoretical or proven, with the evidence checked. Unsure stays open;
      secrets are never dismissed.
- [ ] **P6-04** Verdict cache keyed by file hash so the next run re-judges
      only changes.
- [ ] **P6-05** One prioritised report with fixes. Measure false-positive
      reduction per technique.

### Phase 7: Live validation (§3.4, WP6, contribution 5)

- [ ] **P7-01** Proof tests: the agent writes a test in the repository's own
      framework that fails for the claimed reason.
- [ ] **P7-02** Sandbox: start the app under review in an isolated container
      with throwaway data.
- [ ] **P7-03** Safety checks before start: refuse remote databases,
      production addresses, live payment keys; block outbound e-mail and
      payment providers; limit requests per finding.
- [ ] **P7-04** Pentest agent with a Playwright browser and an HTTP client,
      including multi-step flows and second-account tests.
- [ ] **P7-05** Evidence attached to each finding: requests, responses,
      screenshots.
- [ ] **P7-06** Ablation: static review alone vs static + live testing.

### Phase 8: Self-learning memory (§3.7, WP7, contribution 10)

- [ ] **P8-01** Pattern memory written only from confirmed results (proof
      test, live replay, person in triage): type, framework, vulnerable and
      safe shapes, how found, search query, fix. No code stored.
- [ ] **P8-02** Anti-patterns from confirmed false positives.
- [ ] **P8-03** Per-project memory (always on) and shared memory (opt-in,
      anonymised); patterns load by stack and expire when they stop helping.
- [ ] **P8-04** Poisoning defences: suppressing patterns need human approval
      and never apply to secrets or critical findings; provenance on every
      pattern; list / disable / delete in the web app.
- [ ] **P8-05** Release test with and without memory; remove patterns that
      cause misses. Measure the learning effect over successive runs.

### Phase 9: Pipeline and web app polish (§2)

- [ ] **P9-01** GitHub Action and GitLab component wrappers.
- [ ] **P9-02** Pull request comments and status checks for GitHub, GitLab and
      Gitea.
- [ ] **P9-03** Triage in the web app: mark findings confirmed / dismissed,
      feeding Phase 8.
- [ ] **P9-04** Visual results: charts, file tree, code view, run comparison
      (#20).
- [ ] **P9-05** Run page: every batch with its status (queued, running, done,
      failed), files, duration, findings and tokens, and an estimated time
      remaining (left over from #19).
- [ ] **P9-06** Start-review form: limit a run to a subfolder of the
      repository (left over from #18).
- [x] **P9-07** Light/dark theme with a switch on every page, following the
      system preference and persisting the choice (#32).
- [ ] **P9-08** Simpler dashboard and report: recent runs and a New review
      button first, the gate result shown once, severity filters that
      isolate one severity in a click, findings collapsed to title, file and
      line, keyboard shortcuts, and layouts checked at narrow widths; then
      the landing page shows real dashboard screenshots (#63).

### Phase 10: Evaluation and release (WP8, WP9, contributions 6–8)

- [ ] **P10-01** Full benchmark runs against Shannon, alibaba/open-code-review,
      spencermarx/open-code-review, OpenReviewer, CybeDefend, Semgrep and
      CodeQL, and with their published results where a rerun is not possible.
- [ ] **P10-02** All ablations: business rules, single vs multi-agent, static
      vs live, memory on vs off.
- [ ] **P10-03** Stability analysis across repeated runs.
- [ ] **P10-04** Publish the tool, the benchmark and the results as open
      source.
- [ ] **P10-05** Thesis report and final presentation.
- [x] **P10-06** One pinned OpenCode version per release (1.19.6): the
      reviewer always runs the bundled binary, and a newer OpenCode comes with
      a new release (2.x changed `run --format json` and silently broke cost
      tracking, #48).
- [x] **P10-07** Release basics: version `1.0.0`, a tag, a CHANGELOG, a
      published Docker image (`ghcr.io/abbousaad/opencodereviewer`, pushed by
      `npm run release:image`), and the "Gaps against the brief" table brought
      up to date.
- [x] **P10-08** Landing page for developers on GitHub Pages
      (`docs/index.html`), with the image tag checked by the version test
      (#65).

## v1.0 (shipped 2026-12-09)

v1.0 means a team can put OpenCodeReviewer in front of its pull requests and
trust the gate: the reviewed code cannot switch it off, secrets do not leave
the repository, a false alarm can be dismissed, and the matcher credits
findings by claim. It shipped with P4-02, P4-03, P2-11, P1-09, P10-06 and
P10-07; see `CHANGELOG.md`.

Moved after v1.0: the second benchmark case (P1-08). Not needed for v1.0:
SARIF and other integrations (P2-09, P2-10, P2-12), the coverage ledger
(P3-02), multi-agent review (Phase 5), live validation (Phase 7), memory
(Phase 8), and tool comparisons (P1-06, P10-01).

## v1.1 release checklist

v1.1 means the reviewer catches the bug class it is known to miss (missing
controls such as CSRF), its skills load by stack, and the benchmark shows
precision held. Every skill PR reports its benchmark change: recall for its
class up, precision not down, cost per run stated.

**Measure first**

- [ ] **P1-08** Second benchmark case with a planted CSRF bug and its decoy,
      and the shop baseline re-run on OpenCode 1.19.6 (#62).

**Groundwork**

- [ ] **P5-09** Skill loader and the shared `core-precision` skill, with no
      change in results (#67).

**Fix the known misses**

- [ ] **P3-13** Templates in scans (#68).
- [ ] **P3-14** The app entry file with every route batch (#69).
- [ ] **P5-10** Missing-controls skill (#70).
- [ ] **P5-11** Express and Node framework pack (#71).

**Housekeeping**

- [ ] **P2-13** The docs and the gate agree on what blocks (#72).

**Release criteria:** CSRF is caught on the P1-08 case and its decoy is not
flagged; shop precision stays within a couple of points of the re-run
baseline; the cost change per run is in the CHANGELOG.

## v1.2: business-logic depth

- [ ] **P1-10** Second batch of shop vulnerabilities and the Python case
      (#37).
- [ ] **P5-05** The five family skills, one PR each, each measured.
- [ ] **P5-04** First surface skills: browser (XSS, templates, CSP) and files
      (upload, traversal, zip slip).

## v1.3: breadth

- [ ] **P5-12** Python framework pack.
- [ ] **P5-13** More framework packs.
- [ ] **P5-04** The other surface skills: outbound calls, data stores,
      infrastructure, AI apps (OWASP Top 10 for LLM Applications).
- [ ] **P5-06** Review techniques in the skills.
- [ ] **P5-14** Team skills, if wanted.

Not tied to a release: P9-08 (simpler dashboard, then real screenshots on
the landing page), P2-09 (SARIF export) and P2-14 (approval for suppressing
secrets and critical findings) ship when they are ready.

Thesis work runs alongside the releases: the study and architecture notes
(P0-02 to P0-04), the tool comparisons (P1-06, P10-01), the ablations and
stability analysis (P5-08, P10-02, P10-03) and the report (P10-05).

## Next pull requests

Toward v1.1, in order:

1. **P1-08** Second benchmark case with a planted CSRF bug, and the shop
   baseline re-run on OpenCode 1.19.6 (#62).
2. **P5-09** Skill loader and `core-precision` (#67).
3. **P3-13** and **P3-14** Templates in scans; the entry file with route
   batches (#68, #69).
4. **P5-10** Missing-controls skill (#70).
5. **P5-11** Express and Node pack (#71).
6. **P2-13** Docs and gate agree (#72).
