# CI mode

One-shot review of a change (`ci`) or of the whole repository (`scan`), with
an exit code that can fail the pipeline.

← [Back to README](../README.md)

## Run

```bash
docker run --rm \
  -e DEEPSEEK_API_KEY="$DEEPSEEK_API_KEY" \
  -v "$PWD":/repo -w /repo \
  ghcr.io/abbousaad/opencodereviewer:1.0.0 opencodereviewer ci /repo
```

Exits `0` for a completed review that passes the severity gate and `1` when a
finding meets or exceeds the gate (default `major`). Exits `2` for invalid
flags or configuration, and `3` for other fatal errors or an incomplete
review. CI writes reports to the repo directory by default, including partial
results when a batch fails. Set `REPORT_DIR` to change the output directory.

| Flag | Meaning |
| --- | --- |
| `--gate <info\|minor\|major\|critical>` | Severity gate for this run. Overrides `SEVERITY_GATE` and config files. |
| `--model <provider/model>` | OpenCode model for this run. Overrides `OC_MODEL` and config files. |
| `--config <file>` | Extra config file, applied over the bundled and repository files. See [Configuration](configuration.md). |
| `--concurrency <1-16>` | Batches reviewed at the same time. Overrides `concurrency` in config files. |
| `--dry-run` | Show the batches, their files and estimated input tokens, then exit `0` without calling the model or writing reports. |

```bash
opencodereviewer ci /repo --gate critical --model deepseek/deepseek-v4-pro
```

Use `--dry-run` to check include and exclude rules and the size of a review
before paying for it. It runs the same scope, filter and context steps as a
real review, so it also fails with exit `2` when `contextFileRequired` is set
and no context file is found. Token estimates assume about 4 bytes per token
and cover only the prompts sent, not the output or retries.

## Full scan

`scan` reviews every file that the include and exclude rules select, like a
dashboard run, without a Git checkout or a diff. It writes the same report
files, uses the same exit codes and takes the same `--gate`, `--model`,
`--config`, `--concurrency` and `--dry-run` flags.

```bash
opencodereviewer scan /repo
opencodereviewer scan /repo --path src/api --dry-run
```

`--path <folder>` limits the scan to one folder inside the repository. File
paths in the report stay relative to the repository, and the business rules
and context files are still read from the repository root. Git flags
(`--base`, `--head`, `--merge-base`, `--diff`) apply to `ci` only.

A full scan of a large repository costs far more than reviewing a change, so
run `--dry-run` first and schedule scans instead of running them on every
push. See the [nightly example](#nightly-full-scan-gitlab-ci) below.

## Explicit Git revisions

Use this from any Git host or CI runner with a checkout containing both
revisions and, for `--merge-base`, their common history. Use full commit
SHAs in CI to keep the reviewed range stable.

```bash
opencodereviewer ci /repo --base "$BASE_SHA" --head "$HEAD_SHA" --merge-base
```

Use `--merge-base` for a pull or merge request to review changes since the
common ancestor. Omit it to compare the two revisions directly, for example
before and after a push. `--head` defaults to `HEAD`. For an explicit direct
comparison, callers can also set `REVIEW_BASE_REF` and `REVIEW_HEAD_REF`.
Explicit refs take precedence over CI environment detection. Code is taken
from the selected commits, and the business rules and settings from the base
(see [below](#rules-and-settings-come-from-the-base)).

## Unified diff from any version control system

Export a UTF-8 unified text diff with repository-relative paths and pass it
to the same CLI. The supplied directory can be an exported source tree or
a directory containing only your trusted context files.

```bash
opencodereviewer ci /repo --diff /inputs/change.patch
```

This works without Git metadata or a connection to the hosting service.
Binary patches and changes containing only metadata are outside the text
review scope. Generate a text diff with content hunks. The CLI uses the same
filters, report formats and severity gate for both inputs. The caller handles
checkout, publishing reports and posting any comments through its own CI or
hosting service.

## Automatic Git scope

When no explicit input is supplied, the first available trigger wins:

| Trigger | Environment variables | Diff range |
| --- | --- | --- |
| Pull or merge request | `CI_MERGE_REQUEST_TARGET_BRANCH_NAME`, `GITHUB_BASE_REF`, `GITEA_BASE_REF`, `BASE_REF` | `base...HEAD` |
| Branch push | `CI_COMMIT_BEFORE_SHA` | `before..HEAD` |
| Single commit | `REVIEW_COMMIT`, `CI_COMMIT_SHA` | `sha^..sha` |
| Fallback | None | Last commit on the checkout |

## Rules and settings come from the base

When `ci` has a Git base (every trigger above except the first commit of a
repository), it reads `BUSINESS_LOGIC.md`, the context file and the
repository's `review.config.json` from the base commit, not from the change
under review. A pull request therefore cannot delete the rule it breaks or
exclude its own files from the review. If the change edits one of these
files, the run warns that the base version is used; the new version applies
once it is merged.

The base must be in the checkout: if it cannot be read, for example because a
pull request's target branch was not fetched, `ci` exits `2` instead of
reviewing without rules. Fetch the full history (`fetch-depth: 0`) or the
target branch. A `--diff` review and a repository's first commit have no
base, so they read these files from the supplied directory.

## Suppressions

Suppressions (`review-ignore` comments and `.review-baseline.json`, see
[Configuration](configuration.md#suppressing-findings)) follow the same rule
as the settings above: with a Git base, only those on the base commit count,
and the flagged line is read from the head commit. A suppression added in a
pull request takes effect after it is merged. A `review-ignore` comment added
in the pull request that would cover one of its findings is listed under
"Suppressions not yet on the base branch", with the baseline entry to paste.
Baseline entries added in the pull request are not listed there; they are
simply not used until merged.

For a false alarm in a pull request's own new code:

1. Open a small pull request that adds the entry to `.review-baseline.json`.
   The report of the blocked pull request prints the entry to paste.
2. Merge it.
3. Bring the original pull request up to date with the new base: rebase or
   merge the target branch into it, or start its pipeline again with the
   new base commit. A re-run that keeps the old `--base "$BASE_SHA"` still
   reads the base without the entry, and fails again.

Push and commit pipelines compare with the previous commit, so the first push
after merging a suppression fails once. The next one passes.

`ci --diff` and a repository's first commit have no base. Suppressions are
off and the report says so.

## Pipeline examples

Both examples use the published image `ghcr.io/abbousaad/opencodereviewer:1.0.0`. To run your own build
instead, push it to a registry your runners can pull from and use that name.

## GitLab CI (`.gitlab-ci.yml`)

```yaml
ai_code_review:
  stage: test
  image: ghcr.io/abbousaad/opencodereviewer:1.0.0
  variables:
    GIT_DEPTH: "0"            # full history so diffs resolve
    SEVERITY_GATE: "major"
  script:
    - opencodereviewer ci "$CI_PROJECT_DIR"
  artifacts:
    when: always
    paths:
      - review-report.md
      - review-report.json
  # DEEPSEEK_API_KEY provided as a masked CI/CD variable
```

## Nightly full scan (GitLab CI)

Create a pipeline schedule (**Build → Pipeline schedules**) and run the scan
only from it:

```yaml
nightly_full_scan:
  stage: test
  image: ghcr.io/abbousaad/opencodereviewer:1.0.0
  rules:
    - if: $CI_PIPELINE_SOURCE == "schedule"
  variables:
    SEVERITY_GATE: "major"
  script:
    - opencodereviewer scan "$CI_PROJECT_DIR"
  artifacts:
    when: always
    paths:
      - review-report.md
      - review-report.json
```

## Gitea Actions (`.gitea/workflows/review.yml`)

```yaml
name: AI Code Review
on: [pull_request]
jobs:
  review:
    runs-on: ubuntu-latest
    container:
      image: ghcr.io/abbousaad/opencodereviewer:1.0.0
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with: { fetch-depth: 0 }
      - run: opencodereviewer ci "$GITHUB_WORKSPACE"
        env:
          DEEPSEEK_API_KEY: ${{ secrets.DEEPSEEK_API_KEY }}
          GITHUB_BASE_REF: ${{ github.base_ref }}
          SEVERITY_GATE: major
```

