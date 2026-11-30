import fs from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { buildMatcher, resolveWithin } from './match.js';
import { splitLines } from './chunk.js';
import { groupRelatedFiles } from './imports.js';

/**
 * Walk `repoRoot`, select reviewable files via config globs, and split them
 * into size-bounded batches for standalone full-codebase review.
 * Files over the byte limit are split into line ranges. Lines longer than the
 * limit are clipped and listed in `truncated`.
 * `subdir` (relative, with forward slashes) limits the review to one folder;
 * paths stay relative to `repoRoot`.
 * Returns { files, batches, truncated } where batch = { label, files: [{ path, content }] }.
 */
export async function buildBatches(repoRoot, config, { subdir = '' } = {}) {
  const match = buildMatcher({ include: config.include, exclude: config.exclude });

  const all = await fg(config.include, {
    cwd: repoRoot,
    ignore: config.exclude,
    dot: false,
    onlyFiles: true,
    followSymbolicLinks: false,
    suppressErrors: true,
  });
  const truncated = [];

  const { maxFiles, maxBytes } = config.batch;
  const batches = [];
  let current = { files: [], bytes: 0 };

  const flush = () => {
    if (!current.files.length) return;
    const names = current.files.map((f) => f.path);
    batches.push({
      label: names.length === 1 ? names[0] : `${names.length} files (${names[0]} …)`,
      files: current.files,
    });
    current = { files: [], bytes: 0 };
  };

  const inScope = (rel) => !subdir || rel.startsWith(`${subdir}/`);
  const sources = [];
  for (const rel of all.filter((rel) => inScope(rel) && match(rel)).sort()) {
    let content;
    try {
      const abs = resolveWithin(repoRoot, path.join(repoRoot, rel));
      if (!abs || !fs.statSync(abs).isFile()) continue;
      content = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    sources.push({ path: rel, content, size: Buffer.byteLength(content, 'utf8') });
  }

  // Oversized single files: one batch per line range so every line is reviewed.
  for (const { path: rel, content, size } of sources) {
    if (size <= maxBytes) continue;
    const chunks = splitLines(content, maxBytes);
    const totalLines = chunks.at(-1).endLine;
    for (const chunk of chunks) {
      const range = { startLine: chunk.startLine, endLine: chunk.endLine, totalLines };
      batches.push({
        label: `${rel} (lines ${chunk.startLine}-${chunk.endLine} of ${totalLines})`,
        files: [{ path: rel, content: chunk.text, ...range }],
        truncated: chunk.truncated,
      });
    }
    if (chunks.some((c) => c.truncated)) truncated.push(rel);
  }

  // Remaining files are packed by relatedness: import-connected clusters stay together.
  const sizeOf = new Map(sources.map((s) => [s.path, s.size]));
  const rest = sources.filter((s) => s.size <= maxBytes).map(({ path: p, content }) => ({ path: p, content }));
  const add = (f) => {
    const size = sizeOf.get(f.path);
    if (current.files.length >= maxFiles || current.bytes + size > maxBytes) flush();
    current.files.push(f);
    current.bytes += size;
  };
  for (const group of groupRelatedFiles(rest)) {
    const total = group.reduce((n, f) => n + sizeOf.get(f.path), 0);
    if (group.length === 1) {
      add(group[0]);
    } else if (group.length <= maxFiles && total <= maxBytes) {
      if (current.files.length + group.length > maxFiles || current.bytes + total > maxBytes) flush();
      for (const f of group) add(f);
    } else {
      // Cluster larger than one batch: its own consecutive batches, sealed so nothing else joins.
      flush();
      for (const f of group) add(f);
      flush();
    }
  }
  flush();

  // Reviewed files in the order they first appear across batches.
  const files = [...new Set(batches.flatMap((b) => b.files.map((f) => f.path)))];

  return { files, batches, truncated };
}
