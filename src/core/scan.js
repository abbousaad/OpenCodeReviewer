import fs from 'node:fs';
import path from 'node:path';
import { buildBatches } from './batcher.js';
import { readContextFile } from './contextFile.js';
import { resolveWithin } from './match.js';
import { contextSecrets, reviewBatch, runUnits } from './reviewer.js';
import { buildReport } from './report.js';
import { batchContents, refineFindings } from './refine.js';
import { applySuppressions, readBaseline } from './suppress.js';

/**
 * Full-codebase review, shared by dashboard runs and the CLI `scan` command:
 * planScan batches the repository and reads its context files, reviewScan
 * reviews the batches and builds the report.
 */

/**
 * Check a `--path` value: a folder inside `repoRoot`. Returns it relative to
 * the repository with forward slashes, or '' for the whole repository.
 */
export function resolveSubdir(repoRoot, subdir) {
  if (!subdir) return '';
  let resolved;
  try {
    resolved = resolveWithin(repoRoot, path.resolve(repoRoot, subdir));
  } catch {
    throw new Error(`--path ${subdir} does not exist`);
  }
  if (!resolved) throw new Error(`--path must be a folder inside ${repoRoot}`);
  if (!fs.statSync(resolved).isDirectory()) throw new Error(`--path ${subdir} is not a folder`);
  return path.relative(fs.realpathSync(repoRoot), resolved).split(path.sep).join('/');
}

/**
 * Batch the files to review and read the context files. Nothing is sent to the
 * model. A malformed baseline throws a ConfigError here, before any model call.
 */
export async function planScan(repoRoot, config, { subdir = '' } = {}) {
  readBaseline({ repoRoot, trusted: null, mode: 'local' });
  const { files, batches, truncated } = await buildBatches(repoRoot, config, { subdir });
  const context = readContextFile(repoRoot, config);
  const description = `Full review of ${repoRoot}` + (subdir ? ` (${subdir}/ only)` : '');
  return { repoRoot, files, batches, truncated, context, description };
}

/**
 * Review every batch of a plan. A cancelled scan keeps the findings of the
 * batches that finished and records how many were skipped.
 */
export async function reviewScan(plan, { config, signal, onProgress }) {
  const { files, batches, truncated, context, description } = plan;
  const runnable = batches.map((b) => ({
    label: b.label,
    run: () => reviewBatch(b, { config, contextText: context.text, signal }),
  }));
  const results = await runUnits(runnable, { concurrency: config.concurrency, signal, onProgress });

  const cancelled = Boolean(signal?.aborted);
  const finished = results.filter(Boolean);
  const contents = batchContents(batches);
  const suppress = (list) => applySuppressions(list, { repoRoot: plan.repoRoot, trusted: null, mode: 'local' });
  const { findings, suppression, checks } = await refineFindings(finished, { files: contents, config, signal, suppress });
  return buildReport({
    mode: 'standalone',
    findings,
    suppression,
    meta: {
      description,
      reviewedFiles: files,
      truncatedFiles: truncated,
      ...(cancelled && { cancelled: true, skippedBatches: batches.length - finished.length }),
    },
    results: [...finished, ...checks],
    contextSecrets: finished.length ? contextSecrets(context.text) : 0,
    contextWarning: context.warning,
    config,
  });
}
