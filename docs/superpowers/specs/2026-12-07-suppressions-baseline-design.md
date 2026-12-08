# P2-11: Inline suppressions and a baseline file (#14)

## Why

A false alarm or an accepted risk at or above the gate fails CI on every run,
and nothing lets a team dismiss it. Until that is possible, a team cannot put
OpenCodeReviewer in front of its pull requests. This is the last "Trust the
gate" item on the v1.0 checklist.

The v1.0 promise is also that the reviewed code cannot switch the gate off
(P4-02). A suppression is a way to switch the gate off for one finding, so a
pull request must not be able to suppress its own findings.

## Goals

- A finding can be suppressed by a `review-ignore` comment in the code or by an
  entry in `.review-baseline.json`.
- A suppressed finding does not fail the gate, in the CLI or the dashboard.
- Reports list suppressed findings in their own section, with counts and the
  reason, so they stay visible.
- `--write-baseline` saves the current findings as a baseline file that is
  sorted, has one entry per finding, and reads well in a diff.
- Suppressions survive code moving and the model rewording its messages.

## Non-goals

- Expiry dates, owners or ticket links on suppressions.
- A dashboard screen for adding or editing suppressions (the dashboard only
  shows them).
- Suppression by rule, CWE or folder pattern; the YAML policy file (P2-12)
  covers policy-level rules later.
- SARIF suppression output (P2-09).

## Anti-goals

- A pull request that adds or edits a `review-ignore` comment or the baseline
  file changes its own gate result. That reopens the hole P4-02 closed.
- Suppressed findings vanish from the report.
- A baseline that silently stops matching after a model rewording, so the
  same false alarm comes back and fails CI again.

## Decisions

### Only suppressions on the base branch count (decided by the user)

In CI, suppressions are read from the base commit with `baseReader`
(`src/core/baseFiles.js`), the same way P4-02 reads the rules and settings.
A suppression added in a pull request takes effect once that pull request is
merged, so reviewing and merging it is the person's approval. That also covers
the roadmap's "never for secrets or critical findings without a person's
approval": there is no extra special case for those.

Outside CI (`scan` and dashboard runs) there is no base, so both kinds of
suppression are read from the working copy. A local run cannot block anyone's
pipeline. (My call.)

In CI with no base (`ci --diff`, or an initial commit), suppressions are
turned off, and the report says so. Falling back to the working copy, as the
config does, would let the change suppress its own findings. (My call.)

Push and commit pipelines use whatever base `detectGitContext` picks (the
previous commit), the same as P4-02 does for the config. So the first push to
`main` after a merge that adds a suppression still fails once. That is
accepted for consistency with P4-02 and documented in `docs/ci.md`. (My call.)

### Matching: file + category + the flagged line's text (decided: option A)

A finding is identified by its file, its category and the text of the line it
points at, with whitespace collapsed and trimmed. The message is not part of
it, because the model rewords findings on every run. Line numbers are not part
of it, so suppressions survive code moving.

Trade-off accepted: another finding of the same category on the same line is
suppressed too.

The flagged line's text is read from the head version of the file (the
head commit in CI, the scanned file in `scan`). It is passed through
`maskSecrets` before it is stored or compared, so a hardcoded secret on the
flagged line never lands in the baseline file or the report (P4-03). (My call.) If the finding has no line, or
the file or line cannot be read, the finding cannot be suppressed and stays as
it is.

### Inline comments

A finding is suppressed when the file containing the flagged line also has a
`review-ignore` comment either at the end of a line with the same text, or on
the line directly above one. In CI that file is the base version, so the
comment must exist on the base branch above the same code.

Syntax: `review-ignore`, optionally followed by `: <category>` and then
`-- <reason>`. Examples:

```js
// review-ignore
// review-ignore: security -- input is validated by the gateway
query(sql); // review-ignore -- fixture, never deployed
```

With a category, only findings of that category are suppressed there.
Recognise the marker after `//`, `#`, `--` and inside `/* */`, so it works in
all the languages in the default `include`.

In CI, a `review-ignore` that applies to a finding in the head version but
not in the base version is ignored, and the report lists it under "Suppressions
not yet on the base branch" so the author knows why it did nothing.

### A false alarm in a pull request's own new code (decided: option A)

If the gate is a required check, a `review-ignore` in the same pull request
cannot unblock it. The way out is a small pull request first, which only adds
the entry to `.review-baseline.json`. It passes, because JSON is not reviewed,
and once a person merges it, the original pull request passes. For each
pending suppression, the report prints the exact baseline entry (file,
category, masked code, reason taken from the comment) ready to paste, and
`docs/ci.md` describes the flow. No override mechanism is added; maintainer
overrides through platform APIs were considered and left out of v1.0.

### Baseline file

`.review-baseline.json` in the repository root:

```json
{
  "version": 1,
  "entries": [
    { "file": "src/db.js", "category": "security", "code": "query(sql);", "reason": "fixture, never deployed" }
  ]
}
```

- Entries are sorted by file, then category, then code. One entry per
  distinct key, so the file reads well in a diff.
- `--write-baseline` (on `ci` and `scan`) writes every finding in the current
  report that has a line, merging with entries already in the working-copy
  file. A new entry gets an empty `reason` for a person to fill in. It never
  fails the run because of the gate: the purpose is to accept today's findings.
- An entry is stale only when its file no longer exists, or no line in the
  file has its `code` any more. An entry that simply matched no finding this
  run is not stale: the model does not raise every finding every run, and CI
  reviews only changed hunks. Stale entries are listed in the report with a
  count, never fail the run, and are the only entries `--write-baseline`
  drops. (My call.)
- A malformed baseline file is a configuration error (exit code 2), like a bad
  `review.config.json`, so a typo cannot quietly turn the gate back on.

### Building it: mark findings, keep them in the list (decided: option 1)

A new `src/core/suppress.js` runs inside `refineFindings` on the raw
findings, before nearby findings merge (the suppressed state is part of the
merge key, so a suppression never hides a neighbour), in CI, scan and
dashboard runs. It sets
`suppressed: { by: 'inline' | 'baseline', reason }` on each matching finding.
It is a field, not a `status`: status is about verification, and a confirmed
finding can also be an accepted risk.

- `blocksGate` (`src/core/findings.js`) returns false when `suppressed` is
  set. It is the single place that decides "fails the gate", so the CLI exit
  code and the dashboard follow from it.
- `buildReport` adds `suppressedCount`, `staleBaseline` (the stale entries)
  and `pendingSuppressions` (the CI case above). `counts`, `maxSeverity` and
  `leadCount` leave suppressed findings out.
- `renderMarkdown` leaves suppressed findings out of "Findings" and "Leads"
  and lists them under "## Suppressed (N)", with how each was suppressed and
  the reason. Then stale baseline entries and pending suppressions, if any.
- The dashboard run page shows the same section.
- Reruns (`src/core/jobs.js`) apply suppressions again to the merged findings.
- The benchmark scorer leaves suppressed findings in place and ignores the
  field. The benchmark cases have no suppressions, so their scores do not change.

## Approaches considered

1. **Mark suppressed findings with a field and keep them in `findings`
   (picked).** The gate, CLI and dashboard follow `blocksGate` automatically;
   the cost is that the places that count findings must leave suppressed ones
   out.
2. **Move suppressed findings to a separate `report.suppressed` list.** The
   gate and counts ignore them without code changes, but the dashboard,
   markdown and reruns each have to learn about a second list. Dropped.
3. **Tell the model about suppressions in the prompt.** Untrusted, and its
   results vary from run to run. Dropped.

Fingerprints considered for matching: file + category + line text (picked);
file + category + rule/CWE (too broad, and CWE is often missing); file +
category + fuzzy-matched message (breaks as wording drifts).

## Tests (from the issue's acceptance criteria)

- A finding suppressed inline at or above the gate no longer fails the run.
- A baseline entry still matches after the line moves (lines inserted above).
- A stale baseline entry is reported and does not fail the run.
- In CI, a `review-ignore` added only in the head is ignored and listed as
  pending; one present in the base works after the code moved.
- A baseline changed only in the head is ignored; the base version is used.
- `--write-baseline` output is sorted, deduplicated and stable across two runs.
- The report counts suppressed findings and shows the reason.
- A category-qualified `review-ignore` does not suppress other categories.

## Left to the builder

- The exact comment-marker regex and how to treat `review-ignore` inside
  string literals (a false match there is low-risk: it only counts if on the
  base).
- Whether `suppress.js` reads base files lazily per finding or up front.
- How the dashboard section is laid out, following the existing run page.
- Docs: a short section in `docs/configuration.md` and `docs/ci.md`, and
  ticking P2-11 in `ROADMAP.md`.
