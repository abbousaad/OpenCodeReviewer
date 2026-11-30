# P3-01 — Keep related files in one batch

## Intent and why

`buildBatches` (`src/core/batcher.js`) sorts the reviewable files
**alphabetically** and packs them into size-bounded batches (≤6 files,
≤48 KB). Alphabetical order scatters a feature's files across batches: in the
first full review it split `src/app.js` from `src/modules/auth/auth.routes.js`,
so the model never saw that `handleAuthenticated` is synchronous and filed a
false "missing `await`" (major) — a false positive that alone failed the gate.

P3-01 reorders and packs files so that files which belong together — above all,
files that import one another — land in the same batch when they fit. The aim
is to cut this class of false positive and to help recall, by giving the model
a feature's related code at once.

## Goals

- Files connected by local imports are placed in the same batch when the batch
  size limits allow it.
- Files whose imports we do not parse are grouped by folder, so same-folder
  files stay adjacent.
- Batching stays **deterministic**: the same repository produces byte-identical
  batches and the same `files` order on every run.
- The size limits (`batch.maxFiles`, `batch.maxBytes`) are still respected, and
  oversized single files are still split into line ranges unchanged.

## Non-goals and anti-goals

- **Not** a full AST or code graph with call/route edges — that is P3-04. Import
  extraction here is deliberately shallow (regex over already-read file text).
- **Not** resolving bare/package specifiers or path aliases (tsconfig `paths`,
  bundler aliases). Only relative/rooted specifiers that resolve to a reviewed
  file create an edge. Unresolved specifiers simply create no edge.
- **Not** multi-language import resolution. P3-01 parses the JS/TS family only
  (`.js .jsx .ts .tsx .mjs .cjs`); every other language falls back to folder
  grouping. Broader languages are P3-04 / a later step.
- **Not** touching CI diff-mode batching (`src/core/diff.js`) or the oversized
  line-range splitter (`src/core/chunk.js`).
- **Anti-goal:** padding a batch with unrelated files to fill space, or letting
  a cluster that fits in one batch be split by an unrelated file.

## Constraints

- **Determinism (hard).** `retryJob` in `src/core/jobs.js` re-runs
  `buildBatches` and matches failed batches by label and by the `files` order
  against the saved run. A non-deterministic order would break retry. All
  ordering must be total and stable (tie-break on path).
- `buildBatches` keeps its signature and return shape
  `{ files, batches, truncated }`; `files` stays the complete list of reviewed
  files (order may change), `batches` stays `{ label, files: [{ path, content }] }`.
- No new config key. The new behaviour replaces alphabetical ordering as the
  default. (A toggle can be added later if a need appears — builder's call to
  leave a clean seam, not to wire a flag.)
- Works from file content already read in `buildBatches`; no second disk pass
  for parsing.

## Approaches considered

- **A — Folder clustering only.** Order files so each folder is contiguous.
  Simple, no parsing, but the motivating bug is *cross-folder*
  (`src/app.js` imports `src/modules/auth/auth.routes.js`), so A would not fix
  it. Rejected.
- **B — Import graph + folder fallback (chosen).** Parse local imports for the
  JS/TS family, build an undirected graph, group connected files, and pack
  clusters; files with no parsed edges are ordered by folder. Fixes the
  motivating case, keeps scope contained.
- **C — Folder-first, then imports.** Group by folder, then pull imported files
  across folders. Produces a similar result to B but folder-led; B's
  connected-components model subsumes it and is simpler to make deterministic.
  Rejected in favour of B.

**Chosen: B**, JS/TS family only, with a folder-adjacency fallback.

## The design

A new module (suggested `src/core/imports.js`) exposes a pure function that,
given the in-scope files as `{ path, content }`, returns the files in a
**grouped order** plus the cluster each file belongs to. `buildBatches` then
packs that order with a cluster-aware packer, and otherwise behaves as today.

### 1. Import extraction (JS/TS only)

For each JS/TS-family file, extract specifiers from:

- `import … from '<spec>'` and side-effect `import '<spec>'`
- `export … from '<spec>'`
- `require('<spec>')`
- dynamic `import('<spec>')`

Only **relative** (`./`, `../`) or repo-rooted specifiers matter; bare
specifiers (npm packages) are ignored. Resolve a specifier against the
importing file's directory, trying, in order: the exact path, then the JS/TS
extensions, then `<spec>/index.<ext>`. If it resolves to a reviewed file,
record an undirected edge. Parsing is regex over the file text; a false
negative (e.g. an import inside a comment) just omits an edge and degrades to
today's behaviour — it can never produce a wrong batch.

### 2. Clustering

Treat edges as undirected and compute connected components over the reviewed
files. A component with two or more files is a **cluster**; a file with no
edges is a **singleton**.

### 3. Deterministic ordering

- Order clusters by their alphabetically-first member.
- Within a cluster, order files alphabetically.
- Order singletons after/among clusters by `(folder, filename)` so same-folder
  singletons are adjacent.
- Every comparison tie-breaks on the full path, so the order is total.

(The exact interleave of clusters and singletons is the builder's call as long
as it is deterministic and keeps each cluster's files contiguous; the simplest
is: all multi-file clusters first in cluster order, then singletons in
folder order.)

### 4. Cluster-aware packing

Walk the grouped order and fill the current batch up to the size limits, with
one rule added to today's greedy packer:

- If a whole cluster **fits** in an empty batch but **not** in the current
  batch's remaining space, flush first so the cluster starts a fresh batch and
  stays intact.
- If a cluster is **larger** than one batch, flush, then emit it across
  consecutive batches on its own (never mixed with other files).
- Singletons pack normally and may share a batch (they are unrelated anyway).

Oversized single files keep the current behaviour: flush, then one line-range
batch per chunk (`src/core/chunk.js`), unchanged.

### 5. Scope and wiring

- Import resolution is restricted to the **in-scope** file set (after `subdir`
  and include/exclude filtering); edges to files outside scope are dropped.
- `buildBatches` is the only caller that changes. `planScan` / dashboard runs /
  CLI `scan` inherit the new ordering through it.

## What is left to the builder

- Module boundary and names (`imports.js` vs folding into `batcher.js`), and the
  exact packing interleave, within the deterministic rules above.
- The regex set for import forms and the extension/index resolution order,
  matched to the JS/TS family.
- Test plan (to be detailed in the implementation plan): import extraction and
  resolution; connected components; the motivating case (`app.js` +
  `auth.routes.js` across folders share a batch); a cluster that fits stays
  whole; a cluster larger than a batch spans adjacent batches and is not mixed;
  singletons grouped by folder; size limits respected; determinism (same input
  → identical output); regressions for oversized-file splitting, `subdir`
  scoping, and `files` completeness. The shop benchmark (routes → service →
  repository across folders) is a realistic end-to-end fixture.
