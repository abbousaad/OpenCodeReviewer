# Keep Related Files in One Batch — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Order and pack the files of a standalone scan so files connected by local JS/TS imports land in the same batch, cutting the false positives that alphabetical batching caused.

**Architecture:** A new pure module `src/core/imports.js` extracts local imports (regex over file text), resolves them to reviewed files, and returns the files as deterministically ordered groups (connected components first, then singletons by folder). `src/core/batcher.js` packs those groups with a cluster-aware packer, keeping every other behaviour (oversized-file line splitting, `subdir` scoping, return shape) unchanged.

**Tech Stack:** Node.js ESM, `node:test`, no new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-30-batch-related-files-design.md`

## Global Constraints

- No new runtime dependency; `src/core/imports.js` uses only `node:path` and plain JS.
- `buildBatches(repoRoot, config, { subdir })` keeps its signature and returns `{ files, batches, truncated }`; `batches` entries stay `{ label, files: [{ path, content, ...range? }], truncated? }`.
- Batching is **deterministic**: the same repository yields byte-identical `batches` and the same `files` order on every call (required so `retryJob` in `src/core/jobs.js` keeps matching). Every ordering comparison tie-breaks on the full path.
- Size limits `config.batch.maxFiles` and `config.batch.maxBytes` are respected; the only batch that may exceed `maxBytes` is a single oversized file's own line-range chunk, exactly as today.
- Import parsing covers the JS/TS family only: extensions `.js .jsx .ts .tsx .mjs .cjs`. Any other file is a singleton grouped by folder.
- Tests live in `scripts/test.js` and run with `npm test` (`node --test scripts/test.js`).

## Review Focus

- **Circular imports** (`a → b → a`): grouping must terminate and place the cycle in one group. — Task 2 test.
- **Extension/index resolution**: `./auth` resolves to `auth.js`, or `auth/index.js`, or `auth.ts` when `.js` is absent. — Task 1 test.
- **Non-JS files** (`.sql`, `.py`): no parsing; grouped by folder next to JS files. — Task 2 test.
- **Cluster larger than a batch**: a connected group whose combined size exceeds `maxBytes` (each file under it) spans consecutive batches and is not mixed with unrelated files. — Task 3 test.
- **Degenerate limits** (`maxFiles: 1`): a group that cannot fit becomes one file per batch without looping. — Task 3 test.

---

### Task 1: Local import extraction and resolution

**Files:**
- Create: `src/core/imports.js`
- Test: `scripts/test.js` (add `test(...)` blocks)

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `const JS_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']`
  - `extractSpecifiers(content: string): string[]` — relative specifiers (starting with `.`) found in `import … from`, side-effect `import`, `export … from`, `require(...)`, and dynamic `import(...)`. Bare/package specifiers are omitted.
  - `resolveImport(fromPath: string, spec: string, fileSet: Set<string>): string | null` — the repo-relative path the specifier resolves to within `fileSet`, trying the exact path, then `+ ext` for each `JS_EXTENSIONS`, then `/index + ext`; `null` if none is in `fileSet`.
  - `localImports(fromPath: string, content: string, fileSet: Set<string>): string[]` — resolved, de-duplicated repo-relative paths this file imports (empty when `fromPath` is not JS/TS).

- [ ] **Step 1: Write the failing tests**

```js
test('extractSpecifiers finds relative imports and ignores packages', () => {
  const src = [
    "import a from './a.js';",
    "import './side-effect';",
    "export { x } from '../b';",
    "const c = require('./c');",
    "const d = await import('./d.js');",
    "import express from 'express';",
  ].join('\n');
  assert.deepEqual(extractSpecifiers(src).sort(), ['../b', './a.js', './c', './d.js', './side-effect']);
});

test('resolveImport tries extensions and index files within the file set', () => {
  const files = new Set(['src/a.js', 'src/b.ts', 'src/dir/index.js']);
  assert.equal(resolveImport('src/app.js', './a', files), 'src/a.js');
  assert.equal(resolveImport('src/app.js', './b', files), 'src/b.ts');   // .js absent, .ts present
  assert.equal(resolveImport('src/app.js', './dir', files), 'src/dir/index.js');
  assert.equal(resolveImport('src/app.js', 'express', files), null);
  assert.equal(resolveImport('src/app.js', '../outside', files), null);
});

test('localImports returns resolved paths and is empty for non-JS files', () => {
  const files = new Set(['src/app.js', 'src/auth.js', 'src/q.sql']);
  assert.deepEqual(localImports('src/app.js', "import './auth';\nimport 'pg';", files), ['src/auth.js']);
  assert.deepEqual(localImports('src/q.sql', "-- import './app'", files), []);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-name-pattern="extractSpecifiers|resolveImport|localImports" scripts/test.js`
Expected: FAIL (module/exports not defined).

- [ ] **Step 3: Implement the three functions in `src/core/imports.js`**

`extractSpecifiers` runs a small set of regexes for the `from '…'`, side-effect `import '…'`, `require('…')` and `import('…')` forms and keeps only specifiers beginning with `.`. `resolveImport` joins `spec` to `path.dirname(fromPath)` with POSIX semantics, normalises, and probes the candidates in order against `fileSet`. `localImports` returns `[]` unless `path.extname(fromPath)` is in `JS_EXTENSIONS`, else maps `extractSpecifiers` through `resolveImport` and drops nulls and duplicates.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test --test-name-pattern="extractSpecifiers|resolveImport|localImports" scripts/test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/imports.js scripts/test.js
git commit -m "[P3-01] Extract and resolve local JS/TS imports"
```

---

### Task 2: Group files by relatedness

**Files:**
- Modify: `src/core/imports.js`
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `localImports` from Task 1.
- Produces:
  - `groupRelatedFiles(files: {path: string, content: string}[]): {path: string, content: string}[][]` — the input files partitioned into deterministically ordered groups. Two files are in the same group when one imports the other (undirected, transitive = connected components). Multi-file groups come first, ordered by their alphabetically-first path, files alphabetical within; then singletons, each its own length-1 group, ordered by `(dirname, basename)`. Every file appears exactly once.

- [ ] **Step 1: Write the failing tests**

```js
const f = (path, content = '') => ({ path, content });

test('groupRelatedFiles clusters files connected across folders', () => {
  const groups = groupRelatedFiles([
    f('src/app.js', "import './modules/auth/auth.routes.js';"),
    f('src/modules/auth/auth.routes.js', "import './auth.service.js';"),
    f('src/modules/auth/auth.service.js', ''),
    f('src/lonely.js', ''),
  ]);
  const cluster = groups.find((g) => g.length > 1).map((x) => x.path);
  assert.deepEqual(cluster, ['src/app.js', 'src/modules/auth/auth.routes.js', 'src/modules/auth/auth.service.js']);
  assert.deepEqual(groups.at(-1).map((x) => x.path), ['src/lonely.js']);
});

test('groupRelatedFiles handles a cycle and is deterministic', () => {
  const input = [f('a.js', "import './b.js';"), f('b.js', "import './a.js';")];
  const once = groupRelatedFiles(input);
  assert.deepEqual(once.map((g) => g.map((x) => x.path)), [['a.js', 'b.js']]);
  assert.deepEqual(groupRelatedFiles(input), once); // stable
});

test('groupRelatedFiles groups non-JS singletons by folder', () => {
  const groups = groupRelatedFiles([f('b/schema.sql'), f('a/two.js'), f('a/one.js')]);
  assert.deepEqual(groups.map((g) => g[0].path), ['a/one.js', 'a/two.js', 'b/schema.sql']);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-name-pattern="groupRelatedFiles" scripts/test.js`
Expected: FAIL (not defined).

- [ ] **Step 3: Implement `groupRelatedFiles` in `src/core/imports.js`**

Build the undirected adjacency from `localImports` over the file set, find connected components (iterative DFS/union-find — no recursion depth risk on cycles), then order as the Interfaces block specifies.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test --test-name-pattern="groupRelatedFiles" scripts/test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/imports.js scripts/test.js
git commit -m "[P3-01] Group files into import-connected clusters"
```

---

### Task 3: Cluster-aware packing in buildBatches

**Files:**
- Modify: `src/core/batcher.js`
- Modify: `scripts/test.js` (new integration tests; update two order-dependent assertions in the existing `scan` test at lines ~687 and ~695 to compare sorted, since grouping changes `reviewedFiles` order)
- Test: `scripts/test.js`

**Interfaces:**
- Consumes: `groupRelatedFiles` from Task 2.
- Produces: unchanged `buildBatches(repoRoot, config, { subdir })` → `{ files, batches, truncated }`, now ordered by relatedness.

- [ ] **Step 1: Write the failing tests**

```js
async function fixtureRepo(t, tree) { // tree: { 'relpath': 'content' }
  const root = mkdtempSync(path.join(os.tmpdir(), 'batch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(tree)) {
    mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }
  return root;
}
const batchOf = (batches, p) => batches.findIndex((b) => b.files.some((f) => f.path === p));

test('related files across folders share a batch', async (t) => {
  const root = await fixtureRepo(t, {
    'src/app.js': "import './modules/auth/auth.routes.js';\n",
    'src/modules/auth/auth.routes.js': "export const r = 1;\n",
    'src/z-unrelated.js': "export const z = 1;\n",
  });
  const { batches } = await buildBatches(root, loadConfig({ repoRoot: root }));
  assert.equal(batchOf(batches, 'src/app.js'), batchOf(batches, 'src/modules/auth/auth.routes.js'));
});

test('a cluster larger than a batch spans consecutive batches, unmixed', async (t) => {
  const big = 'x'.repeat(20000);
  const root = await fixtureRepo(t, {
    'a.js': "import './b.js';\n" + big,
    'b.js': "import './c.js';\n" + big,
    'c.js': big,
    'solo.js': 'export const s = 1;\n',
  });
  const config = loadConfig({ repoRoot: root }); // maxBytes 48000 -> a,b,c span 2 batches
  const { batches } = await buildBatches(root, config);
  const clusterBatches = ['a.js', 'b.js', 'c.js'].map((p) => batchOf(batches, p));
  assert.ok(Math.max(...clusterBatches) - Math.min(...clusterBatches) >= 1); // spans >1 batch
  const mixed = batches.some((b) => b.files.some((f) => f.path === 'solo.js') && b.files.some((f) => ['a.js','b.js','c.js'].includes(f.path)));
  assert.equal(mixed, false);
});

test('maxFiles=1 gives one file per batch without looping', async (t) => {
  const root = await fixtureRepo(t, { 'a.js': "import './b.js';\n", 'b.js': 'export const b=1;\n' });
  const config = { ...loadConfig({ repoRoot: root }), batch: { maxFiles: 1, maxBytes: 48000 } };
  const { batches } = await buildBatches(root, config);
  assert.ok(batches.every((b) => b.files.length === 1));
});

test('buildBatches is deterministic and lists every file once', async (t) => {
  const root = await fixtureRepo(t, { 'a.js': "import './b.js';\n", 'b.js': '', 'c/d.js': '', 'c/e.sql': '' });
  const config = loadConfig({ repoRoot: root });
  const first = await buildBatches(root, config);
  const second = await buildBatches(root, config);
  assert.deepEqual(first.files, second.files);
  assert.deepEqual(first.batches.map((b) => b.files.map((f) => f.path)), second.batches.map((b) => b.files.map((f) => f.path)));
  assert.deepEqual([...first.files].sort(), ['a.js', 'b.js', 'c/d.js', 'c/e.sql']);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-name-pattern="related files|cluster larger|maxFiles=1|deterministic and lists" scripts/test.js`
Expected: FAIL (files still alphabetical / assertions unmet).

- [ ] **Step 3: Rework `buildBatches` in `src/core/batcher.js`**

Read every in-scope file into `{ path, content, size }` (same glob + `resolveWithin` + read as today). Emit oversized files (`size > maxBytes`) as line-range batches first, in path order, unchanged. Pass the remaining files through `groupRelatedFiles`, then pack: for each group, if it is a single file pack it greedily into the current batch (flush on `maxFiles`/`maxBytes`); if it is a multi-file cluster that fits an empty batch, flush first when it does not fit the current batch's remaining space, then add it whole; if the cluster is larger than one batch, flush, then fill consecutive batches with its files alone. Build `files` as the de-duplicated paths in the order they first appear across the emitted batches. Keep the `label`, `truncated`, and return shape exactly as today.

- [ ] **Step 4: Update the two order-dependent assertions in the existing `scan` test**

Change the `reviewedFiles` deep-equals (scan test, ~lines 687 and 695) to compare `.slice().sort()` against the sorted expected list, since relatedness ordering is no longer alphabetical.

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: PASS (new tests green; `oversized files…`, `scan reviews…`, dashboard and dry-run tests still pass).

- [ ] **Step 6: Commit**

```bash
git add src/core/batcher.js scripts/test.js
git commit -m "[P3-01] Pack import-related files into the same batch"
```
