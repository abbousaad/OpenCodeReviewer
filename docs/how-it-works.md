# How it works

← [Back to README](../README.md)

![OpenCodeReviewer layers](assets/architecture.png)

The CLI and the dashboard share one review engine in `src/core/`. Each diff
unit or source batch becomes one prompt: the reviewer's role, the security
skills, the project's business rules, the code, and a JSON contract for the
answer. OpenCode sends it to the model and returns **structured JSON
findings** (`file, line, severity, category, message, suggestion`), which are
aggregated into `review-report.md` and `review-report.json`.

```
Git refs or unified diff → diff units → reviewer → report + exit code   (CI)
repository               → batches    → reviewer → report + dashboard   (standalone)
```

## Business rules and project context

Both modes read `BUSINESS_LOGIC.md` from the supplied directory. Use it to
describe rules the code must enforce, including who can read or change
records, valid state transitions, and expected edge cases. For example, a todo
app could specify that only the owner can read a todo and that requests by
other users return HTTP 404. See this repository's
[`BUSINESS_LOGIC.md`](../BUSINESS_LOGIC.md) for a sample structure.

> [!WARNING]
> In CI the supplied directory is the checkout under review, so a pull request
> can edit the rules it is reviewed against. Until the rules are read from the
> target branch (roadmap task P4-02), review changes to `BUSINESS_LOGIC.md` and
> the context files by hand.

The reviewer also reads the first available project context file, typically
`REVIEW_CONTEXT.md` or `ARCHITECTURE.md`. Each review prompt includes the files
it finds. If neither business rules nor project context are available, the
reviewer emits a warning. See
[`REVIEW_CONTEXT.template.md`](../REVIEW_CONTEXT.template.md) for architecture
and conventions.

## Security skills

Every CI diff and dashboard batch includes the reviewer image's
[OWASP Web Top 10 2025 skill](../skills/owasp-web-review/SKILL.md) and
[OWASP API Security Top 10 2023 skill](../skills/owasp-api-review/SKILL.md).
The reviewer loads them before calling OpenCode. If either skill is missing or
unreadable, the batch fails. The skills ask for evidence tied to the code in
scope and direct the model to record checks it could not verify in the batch
summary.

## Model

DeepSeek via OpenCode. Set `DEEPSEEK_API_KEY` at runtime, or save it in the
dashboard's Settings. Reviews send the selected source or diff and project
context to the configured model provider. The provider is configured in
[`opencode.json`](../opencode.json); defaults live in
[`review.config.json`](../review.config.json).

## No tools

Reviews run as the `review` agent defined in `opencode.json`, which has every
tool denied. The prompt already contains the code, so the model never needs to
read files, and the reviewed code cannot steer it into running commands. It
also cuts the tokens per call: a one-line prompt took about 2,000 input tokens
instead of 36,000 with OpenCode's default agent. A custom `OPENCODE_CONFIG`
must define the same `review` agent.

## Secret masking

Every prompt is masked before it leaves for the model: review batches, diffs,
business rules and context files, and checking-pass calls. Each secret value
becomes a typed marker on its own line, such as `[REDACTED aws-access-key]`,
so line numbers stay right and a hardcoded credential can still be reported
without its value being sent.

Masked: AWS access keys, GitHub, Slack and Stripe tokens, Google API keys,
`sk-` API keys, JWTs, private key blocks, passwords in URLs
(`postgres://user:…@host`), and values assigned to secret-like names
(`password`, `token`, `apiKey`, `client_secret`), whether quoted in code or
unquoted to the end of a line, as in `.env` (`DB_PASSWORD=…`), properties
(`spring.datasource.password=…`) and YAML (`password: …`) files. A value
assigned to such a name is masked only when it looks like a secret (it has a
digit or 16+ characters), so names like `'password_hash'` stay readable. The
report states how many values were masked: those in the reviewed code, plus
those in the business rules and context files once per run.

Masking is pattern-based: a secret in a format it does not know can still
reach the model. Keep secrets out of the repository.

## Batches and large files

A standalone `scan` groups files by relatedness before batching: it parses
local JS/TS imports, gathers import-connected files into clusters, and packs
each cluster into the same batch when it fits, so a route, its service and its
repository are reviewed together instead of being scattered by alphabetical
order. Files in other languages fall back to folder grouping. The ordering is
deterministic, so retrying a failed batch still matches.

Files and diffs over the configured size limits are split into several
batches: files by line range, diffs by hunk. Only a single line longer than
the limit, such as minified code, is clipped. The report lists the affected
files and marks the review incomplete, so CI exits `3`. Exclude generated or
minified files to avoid this.

## Tokens and cost

The dashboard and reports sum input tokens (including cache reads and writes),
output tokens (including reasoning), and the estimated USD cost from OpenCode.
Totals use the usage records OpenCode emits. Missing records or pricing are
marked as unavailable or partial. Provider billing can differ from the
estimate.
