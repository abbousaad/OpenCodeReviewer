# Changelog

All notable changes to OpenCodeReviewer are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-09

The first stable release: a team can put OpenCodeReviewer in front of its pull
requests and trust the gate.

### Review and gate

- Security- and business-rule-focused review of a whole repository or a
  change, through OpenCode, with the OWASP Web Top 10 2025 and OWASP API
  Top 10 2023 as always-loaded skills.
- `BUSINESS_LOGIC.md` rules are numbered (R1, R2 …) and findings name the
  rule they break.
- Findings carry `id`, `cwe`, `owasp`, `cvss`, `rule`, `evidence`, `status`
  and `proof`. A checking pass re-reads each major or critical finding with
  its imports; only confirmed findings can fail the gate, the rest are leads.
- Test files do not count toward the gate, duplicates on nearby lines are
  merged, and findings about code the model did not see become leads.
- Import-connected JS/TS files are reviewed in the same batch; oversized
  files and diffs are split, never truncated.

### CI and scan

- `opencodereviewer ci` reviews a Git range or a unified diff, detects
  GitLab, GitHub and Gitea CI scopes, and exits `0` pass, `1` gate failed,
  `2` bad config, `3` fatal or incomplete review.
- `opencodereviewer scan` reviews every file of a repository from the
  command line.
- `--gate`, `--model`, `--config`, `--concurrency` and `--dry-run` (batches
  and estimated tokens before paying). Token and USD cost per run.

### Dashboard

- Sign-in with a forced password change and lockout, saved repositories
  (local folder, upload, clone from allowed hosts), a run queue with live
  progress, cancel, history and retry of failed batches.
- Findings by file with filters, Markdown and JSON export, a settings page
  with write-only secrets and spend totals, light and dark themes.

### Trust

- In CI, business rules, context files and review settings come from the
  target branch, so a pull request cannot rewrite the rules it is judged by.
- Secrets are masked before any code reaches the model.
- Inline suppression comments and a baseline file dismiss false alarms. In
  CI they are read from the target branch, so a pull request cannot silence
  its own findings.
- Reviews run as an OpenCode agent with every tool denied, and a
  repository's own config cannot change the model, gate or request rate.

### Benchmark

- The shop case: a vulnerable app with 21 planted bugs and 8 decoys, and its
  fixed version, from basic to advanced (access control, authentication,
  business logic, a race, injection, traversal, SSRF, prototype pollution,
  RCE).
- `scripts/eval/` scores recall, precision, F1, paired recall and decoy
  hits over several runs. A finding counts only when its claim (rule or CWE)
  fits the bug, and saved runs can be re-scored without calling the model.

### Notes

- OpenCodeReviewer 1.0.0 runs the OpenCode it ships with: 1.19.6. A newer
  OpenCode comes with a new release.
- The published shop baseline (recall 91.7%, precision 96.9%,
  deepseek-flash, 3 runs) was measured on OpenCode 2.0.20, before the pin.
  A second benchmark case and a re-run on 1.19.6 follow 1.0 (P1-08).
- The Docker image is published as `ghcr.io/abbousaad/opencodereviewer`.

[1.0.0]: https://github.com/abbousaad/OpenCodeReviewer/releases/tag/v1.0.0
