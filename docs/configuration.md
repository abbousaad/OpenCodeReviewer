# Configuration

← [Back to README](../README.md)

Settings live in `review.config.json`.

## Keys

| Key                   | Meaning                                                      |
| --------------------- | ----------------------------------------------------------- |
| `model`               | OpenCode `provider/model` (env `OC_MODEL` overrides)        |
| `severityGate`        | `info`\|`minor`\|`major`\|`critical` (env `SEVERITY_GATE`)  |
| `contextFile(Aliases)`| Project context candidates read alongside `BUSINESS_LOGIC.md` |
| `contextFileRequired` | If `true`, CI fails (exit 2) when neither context file is available |
| `concurrency`         | Batches reviewed at the same time, `1` to `16` (default `3`) |
| `batch.maxFiles/Bytes`| Standalone batch size limits                                |
| `diff.maxHunkBytesPerCall` | CI diff grouping size limit                            |
| `include` / `exclude` | Glob filters for which files are reviewed                   |
| `timeoutSeconds`      | Model call timeout, `30` to `3600` (default `300`; env `OC_TIMEOUT_MS` in ms) |
| `maxParallelReviews`  | Dashboard runs executed at once, `1` to `8` (default `1`; env `MAX_PARALLEL_REVIEWS`) |
| `runsToKeep`          | Dashboard runs kept in history, `1` to `500` (default `50`) |
| `prices`              | `{ "provider/model": { "input": 0.27, "output": 1.1 } }`, USD per million tokens |

## Precedence

Settings are applied in this order, and later sources win:

1. Built-in defaults.
2. The `review.config.json` bundled with the reviewer.
3. A `review.config.json` at the root of the reviewed directory. It can set
   only `contextFile`, `contextFileAliases`, `batch`, `diff`, `include` and
   `exclude`. Other keys are ignored with a warning, because the code under
   review must not choose its own model, gate, context requirement or request
   rate. In `ci` with a Git base, this file is read from the base commit, so a
   change cannot alter its own review (see [CI mode](ci.md#rules-and-settings-come-from-the-base)).
4. The file passed with `--config`. It can set every key.
5. The `OC_MODEL`, `SEVERITY_GATE`, `MAX_PARALLEL_REVIEWS` and `OC_TIMEOUT_MS`
   environment variables.
6. The `--gate`, `--model` and `--concurrency` flags, or the dashboard form.

Dashboard reviews also apply the settings saved on the Settings page, between
steps 2 and 3. The CLI does not read them.

Every file is validated. An unknown key, a wrong type or invalid JSON stops the
review with exit `2` and names the file and key. In CI, keep `--config` files
outside the reviewed checkout, so a change under review cannot edit them.

## Suppressing findings

A false alarm can be silenced in two ways. Both keep the finding in the report
under "Suppressed", with the reason, and leave it out of the gate.

### Inline comment

Add `review-ignore` in a comment on the line the finding points at, or on a
comment-only line directly above it:

```js
db.query(sql); // review-ignore: security -- sql is built from a constant
// review-ignore -- internal tool, input is trusted
eval(expr);
```

- `: <category>` is optional. Without it, every category on that line is
  suppressed. The categories are the ones findings carry: `bug`, `security`,
  `performance`, `maintainability`, `style`, `logic` and `architecture`.
  Case does not matter.
- `-- <reason>` is optional. Give one, so the report shows why.
- The comment can start with `//`, `#` or `--`, or sit inside `/* */`. HTML
  comments (`<!-- -->`) are not recognised.
- A marker above a blank line, or on the last line of a file, suppresses
  nothing.

### Baseline file

`.review-baseline.json` at the repository root lists findings to ignore:

```json
{
  "version": 1,
  "entries": [
    {
      "file": "src/db.js",
      "category": "security",
      "code": "db.query(sql);",
      "reason": "accepted risk"
    }
  ]
}
```

`category` is one of the finding categories listed above. Entries are
sorted, one per finding. An entry with an empty `code` matches nothing. To
record today's findings, run:

```sh
opencodereviewer scan /repo --write-baseline
```

(`ci` accepts the flag too.) The file is written and the gate does not fail,
so the exit code is `0` even when the gate would have failed. If the review
is incomplete, the run exits `3` and writes nothing. A malformed baseline is a
configuration error: any run exits `2` (a dashboard run fails) before the
model is called. `--write-baseline` cannot be combined with
`--dry-run`. Findings already suppressed by a `review-ignore` comment are not
added. Entries whose file is gone, or whose code is no longer in the
file, are stale: the report lists them, and `--write-baseline` drops them.

### How a finding is matched

A finding matches when the file, the category and the text of the flagged
line are the same. Whitespace is collapsed and secrets are masked before the
comparison. Line numbers and the model's wording do not matter, so an entry
survives edits elsewhere in the file.

Trade-off: another finding of the same category on the same line is
suppressed too.

A suppression covers only the findings on its own line. Findings a few lines
away are not merged into a suppressed one, so they still count.

Local `scan` and dashboard runs read suppressions and the flagged lines from
the working copy. In `ci`, only suppressions on the base commit count, and the
flagged line is read from the head commit (see [CI mode](ci.md#suppressions)).

## Environment variables

| Variable | Meaning | Default |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | Model provider key; overrides the key saved in Settings | — |
| `OC_MODEL`, `SEVERITY_GATE` | Model and gate; lock the Settings fields | — |
| `MAX_PARALLEL_REVIEWS`, `OC_TIMEOUT_MS` | Parallel runs and call timeout (ms); lock the Settings fields | — |
| `REPORT_DIR` | Where CI writes its reports | the reviewed directory |
| `HOST`, `PORT` | Dashboard address | `127.0.0.1`, `3000` (`0.0.0.0` in Docker) |
| `DATA_DIR` | Password, settings, secrets, runs and uploads | `data/` (`/data` in Docker) |
| `REPO_DIR` | Root for **Local folder** repositories | working directory (`/repo` in Docker) |
| `REVIEW_PASSWORD` | Fixed dashboard password; skips the forced change | — |
| `ALLOWED_HOSTS` | Extra host names the dashboard answers to | — |
| `GIT_ALLOWED_HOSTS` | Hosts allowed for Git URL repositories | `github.com,gitlab.com,bitbucket.org` |
| `MAX_UPLOAD_MB`, `MAX_UPLOAD_FILES`, `MAX_UPLOAD_FILE_MB` | Upload limits | `200`, `20000`, `2` |
| `OPENCODE_CONFIG` | OpenCode config file | `opencode.json` in the reviewer |
| `OPENCODE_BIN` | OpenCode binary to run instead of the bundled one | the `opencode-ai` dependency (1.19.6) |

## Development

### Smoke test

```bash
docker run --rm -e DEEPSEEK_API_KEY="$DEEPSEEK_API_KEY" opencodereviewer node /app/scripts/smoke.js
```

Runs a trivial prompt through OpenCode and checks that the model returns a reply.
Run `npm test` for CI and dashboard checks with a mock OpenCode command. The
mock tests require Git and a local loopback port, and use no model credentials.

### Local dev (without Docker)

Requires Node ≥ 22. `npm install` installs the OpenCode CLI version pinned in
`package-lock.json`. OpenCodeReviewer runs the OpenCode it ships with (1.19.6);
a newer OpenCode comes with a new release. Every command uses it; an `opencode`
on PATH is ignored.

```bash
npm install
REPO_DIR=/absolute/path/to/small-repo DEEPSEEK_API_KEY=... npm start
npm install --global .
DEEPSEEK_API_KEY=... opencodereviewer ci .
```

The local dashboard listens on http://127.0.0.1:3000. It defaults to the
working directory when `REPO_DIR` is unset. Sign in as described in
[Dashboard](dashboard.md). The password hash is saved in
`data/` unless `DATA_DIR` is set.

