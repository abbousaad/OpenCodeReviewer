#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, MAX_CONCURRENCY, MODEL_PATTERN, SEVERITY_ORDER, isConcurrency, loadConfig } from './core/config.js';
import { detectGitContext } from './core/gitContext.js';
import { computeDiffUnits } from './core/diff.js';
import { computePatchUnits } from './core/patch.js';
import { readContextFile } from './core/contextFile.js';
import { baseReader } from './core/baseFiles.js';
import { contextSecrets, reviewDiffUnit, runUnits } from './core/reviewer.js';
import { batchReviewPrompt, diffReviewPrompt } from './core/prompts.js';
import { refineFindings } from './core/refine.js';
import { buildReport, writeReportFiles, renderMarkdown, truncationWarning } from './core/report.js';
import { planScan, resolveSubdir, reviewScan } from './core/scan.js';
import { applySuppressions, readBaseline, writeBaseline } from './core/suppress.js';

function logConfig(config) {
  console.log(`[OpenCodeReviewer] config: ${config.sources.join(', ') || 'built-in defaults'}`);
  for (const warning of config.warnings) console.warn(`[OpenCodeReviewer] ⚠️  ${warning}`);
  console.log(`[OpenCodeReviewer] model=${config.model} gate=${config.severityGate} concurrency=${config.concurrency}`);
}

function logTruncated(truncatedFiles) {
  if (truncatedFiles.length) console.warn(`[OpenCodeReviewer] ⚠️  ${truncationWarning(truncatedFiles)}`);
}

/** Report the context files. Returns false when a required one is missing. */
function checkContext(context, config) {
  if (context.found) {
    console.log(`[OpenCodeReviewer] using context: ${context.paths.join(', ')}`);
    return true;
  }
  console.warn(`[OpenCodeReviewer] ⚠️  ${context.warning}`);
  if (!config.contextFileRequired) return true;
  console.error('[OpenCodeReviewer] contextFileRequired=true — failing.');
  return false;
}

/** Say how many findings were suppressed, which suppressions wait for a merge, and when they are off. */
function logSuppression(report) {
  if (report.suppressionsOff) {
    console.warn('[OpenCodeReviewer] ⚠️  suppressions are off: there is no base to read them from.');
    return;
  }
  if (report.suppressedCount > 0) console.log(`[OpenCodeReviewer] ${report.suppressedCount} finding(s) suppressed`);
  for (const p of report.pendingSuppressions) {
    console.warn(`[OpenCodeReviewer] ⚠️  review-ignore on ${p.file} (${p.category}) is new in this change; it counts once merged.`);
  }
}

function logProgress(p) {
  if (p.phase === 'done') {
    const tag = p.error ? `error: ${p.error}` : `${p.findingCount} finding(s)`;
    console.log(`[OpenCodeReviewer] [${p.completed}/${p.total} done] ${p.label} — ${tag}`);
  }
}

/** The Git scope of a ci run; a --diff run has none. */
function ciContext(repoRoot, options) {
  return options.diff
    ? { kind: 'patch', description: `Unified diff ${path.basename(options.diff)}` }
    : detectGitContext(repoRoot, {
      base: options.base,
      head: options.head,
      mergeBase: options['merge-base'],
    });
}

/** Say which trusted files the change edits: the base versions are the ones used. */
function logTrustedChanges(repoRoot, trusted, context) {
  for (const rel of new Set(['review.config.json', 'BUSINESS_LOGIC.md', ...context.paths])) {
    let current = null;
    try {
      current = readFileSync(path.join(repoRoot, rel), 'utf8');
    } catch {
      // Absent in the checkout.
    }
    if (current !== trusted.read(rel)) {
      console.warn(`[OpenCodeReviewer] ⚠️  ${rel} differs from the base; the base version is used. Changes to it apply once merged.`);
    }
  }
}

async function ciMode(repoRoot, options, config, ctx, trusted, headFiles) {
  console.log(`[OpenCodeReviewer] CI review of ${repoRoot}`);
  logConfig(config);
  console.log(`[OpenCodeReviewer] scope: ${ctx.description} (${ctx.kind})`);
  if (trusted) console.log(`[OpenCodeReviewer] business rules and settings from the base ${trusted.commit.slice(0, 12)}`);

  const { files, units } = options.diff
    ? await computePatchUnits(path.resolve(options.diff), config)
    : await computeDiffUnits(repoRoot, ctx, config);
  console.log(`[OpenCodeReviewer] ${files.length} changed file(s) to review in ${units.length} batch(es)`);
  const truncatedFiles = [...new Set(units.filter((u) => u.truncated).flatMap((u) => u.files))];
  logTruncated(truncatedFiles);

  const context = readContextFile(repoRoot, config, trusted?.read);
  if (trusted) logTrustedChanges(repoRoot, trusted, context);
  if (!checkContext(context, config)) process.exit(2);

  if (options['dry-run']) {
    printPlan(units.map((u) => ({
      label: u.label,
      files: u.files,
      size: `${kb(u.diffText)} KB diff`,
      prompt: diffReviewPrompt({ diffText: u.diffText, contextText: context.text }),
    })));
    return;
  }

  // A malformed baseline fails the run before any model call.
  try {
    readBaseline({ repoRoot, trusted, mode: 'ci' });
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[OpenCodeReviewer] ${err.message}`);
    process.exitCode = 2;
    return;
  }

  let results = [];
  if (units.length) {
    const runnable = units.map((u) => ({
      label: u.label,
      run: () => reviewDiffUnit(u, { config, contextText: context.text }),
    }));
    results = await runUnits(runnable, { concurrency: config.concurrency, onProgress: logProgress });
  }

  // The diff path holds no full-file contents, so the checker leaves findings blocking.
  // The flagged lines are read from the head commit, so a working copy that differs cannot match a suppression.
  const suppress = (list) => applySuppressions(list, { repoRoot, trusted, mode: 'ci', head: headFiles?.read });
  let refined;
  try {
    refined = await refineFindings(results, { files: {}, config, suppress });
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[OpenCodeReviewer] ${err.message}`);
    process.exitCode = 2;
    return;
  }
  const { findings, suppression, checks } = refined;
  const report = buildReport({
    mode: 'ci',
    findings,
    suppression,
    meta: { description: ctx.description, kind: ctx.kind, changedFiles: files, truncatedFiles },
    results: [...results, ...checks],
    contextSecrets: results.length ? contextSecrets(context.text) : 0,
    contextWarning: context.warning,
    config,
  });
  finishReport(report, repoRoot, config, options);
}

/** Review every file in the repository, or in one folder with --path. */
async function scanMode(repoRoot, options, config) {
  console.log(`[OpenCodeReviewer] full review of ${repoRoot}`);
  logConfig(config);
  let plan;
  try {
    plan = await planScan(repoRoot, config, { subdir: options.path });
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[OpenCodeReviewer] ${err.message}`);
    process.exitCode = 2;
    return;
  }
  const scope = options.path ? ` in ${options.path}/` : '';
  console.log(`[OpenCodeReviewer] ${plan.files.length} file(s)${scope} to review in ${plan.batches.length} batch(es)`);
  logTruncated(plan.truncated);
  if (!checkContext(plan.context, config)) process.exit(2);

  if (options['dry-run']) {
    printPlan(plan.batches.map((b) => ({
      label: b.label,
      files: b.files.map((f) => f.path),
      size: `${kb(b.files.map((f) => f.content).join(''))} KB source`,
      prompt: batchReviewPrompt({ files: b.files, contextText: plan.context.text }),
    })));
    return;
  }

  let report;
  try {
    report = await reviewScan(plan, { config, onProgress: logProgress });
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[OpenCodeReviewer] ${err.message}`);
    process.exitCode = 2;
    return;
  }
  finishReport(report, repoRoot, config, options);
}

/** Write the report files and set the exit code: 0 pass, 1 gate failed, 3 incomplete. */
function finishReport(report, repoRoot, config, options) {
  const outDir = process.env.REPORT_DIR || repoRoot;
  logSuppression(report);
  const { jsonPath, mdPath } = writeReportFiles(report, outDir);
  console.log('\n' + renderMarkdown(report));
  console.log(`\n[OpenCodeReviewer] reports written: ${mdPath}, ${jsonPath}`);

  if (report.errors.length) {
    console.error(`[OpenCodeReviewer] Review incomplete: ${report.errors.length} batch(es) failed.`);
    process.exitCode = 3;
    return;
  }
  if (options['write-baseline']) {
    try {
      const { path: file, added, removed, total } = writeBaseline(repoRoot, report.findings, report.staleBaseline ?? []);
      console.log(`[OpenCodeReviewer] baseline written: ${file} (+${added}, -${removed}, ${total} total)`);
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      console.error(`[OpenCodeReviewer] ${err.message}`);
      process.exitCode = 2;
    }
    return;
  }
  if (report.gateFailed) {
    console.error(`[OpenCodeReviewer] ❌ gate '${config.severityGate}' failed (max severity: ${report.maxSeverity}).`);
    process.exitCode = 1;
    return;
  }
  console.log('[OpenCodeReviewer] ✅ gate passed.');
}

// A rough average for source code; real counts depend on the model's tokenizer.
const BYTES_PER_TOKEN = 4;

const kb = (text) => (Buffer.byteLength(text, 'utf8') / 1024).toFixed(1);

/**
 * Show what a review would send, without calling the model or writing reports.
 * Each unit is { label, files, size, prompt }.
 */
function printPlan(units) {
  console.log('[OpenCodeReviewer] dry run: no model calls, no report files.');
  let total = 0;
  units.forEach((unit, i) => {
    const tokens = Math.ceil(Buffer.byteLength(unit.prompt, 'utf8') / BYTES_PER_TOKEN);
    total += tokens;
    console.log(`[OpenCodeReviewer] batch ${i + 1}/${units.length}: ${unit.label} — ${unit.files.length} file(s), ` +
      `${unit.size}, ~${tokens.toLocaleString('en-US')} input tokens`);
    for (const file of unit.files) console.log(`    ${file}`);
  });
  console.log(`[OpenCodeReviewer] total: ~${total.toLocaleString('en-US')} estimated input tokens in ${units.length} batch(es) ` +
    `(about ${BYTES_PER_TOKEN} bytes per token; output and retries not included).`);
}

async function main() {
  const common = `[--gate <${SEVERITY_ORDER.join('|')}>] [--model <provider/model>] [--config <file>]
                           [--concurrency <1-${MAX_CONCURRENCY}>] [--dry-run | --write-baseline]`;
  const usage = `Usage: opencodereviewer ci [repoPath] [--base <ref> [--head <ref>] [--merge-base] | --diff <file>]
                           ${common}
       opencodereviewer scan [repoPath] [--path <folder>]
                           ${common}`;
  let options, cmd, repoPath;
  try {
    const { values, positionals } = parseArgs({
      options: {
        base: { type: 'string' },
        head: { type: 'string' },
        'merge-base': { type: 'boolean' },
        diff: { type: 'string' },
        path: { type: 'string' },
        gate: { type: 'string' },
        model: { type: 'string' },
        config: { type: 'string' },
        concurrency: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'write-baseline': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
    });
    [cmd = 'ci', repoPath] = positionals;
    options = values;
    if (!['ci', 'scan'].includes(cmd) || positionals.length > 2) {
      throw new Error('Expected the ci or scan command and at most one repository path');
    }
    if ([options.base, options.head, options.diff, options.path, options.gate, options.model, options.config, options.concurrency].includes('')) {
      throw new Error('--base, --head, --diff, --path, --gate, --model, --config and --concurrency require nonempty values');
    }
    if (cmd === 'scan' && (options.base || options.head || options['merge-base'] || options.diff)) {
      throw new Error('scan reviews every file; --base, --head, --merge-base and --diff apply to ci only');
    }
    if (cmd === 'ci' && options.path !== undefined) {
      throw new Error('--path applies to scan only');
    }
    if (options.gate !== undefined && !SEVERITY_ORDER.includes(options.gate)) {
      throw new Error(`--gate must be one of ${SEVERITY_ORDER.join(', ')}`);
    }
    if (options.model !== undefined && !MODEL_PATTERN.test(options.model)) {
      throw new Error('--model must be in provider/model format');
    }
    if (options.concurrency !== undefined) {
      const concurrency = Number(options.concurrency);
      if (!/^\d+$/.test(options.concurrency) || !isConcurrency(concurrency)) {
        throw new Error(`--concurrency must be an integer from 1 to ${MAX_CONCURRENCY}`);
      }
      options.concurrency = concurrency;
    }
    if (options['write-baseline'] && options['dry-run']) {
      throw new Error('--write-baseline cannot be combined with --dry-run');
    }
    if (options.diff && (options.base || options.head || options['merge-base'])) {
      throw new Error('--diff cannot be combined with Git ref flags');
    }
  } catch (err) {
    console.error(`${err.message}\n${usage}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(usage);
    return;
  }
  const repoRoot = path.resolve(repoPath || process.env.REPO_DIR || process.cwd());
  if (cmd === 'scan') {
    try {
      options.path = resolveSubdir(repoRoot, options.path);
    } catch (err) {
      console.error(`[OpenCodeReviewer] ${err.message}`);
      process.exitCode = 2;
      return;
    }
  }
  // In ci, the rules and settings come from the base commit, so the change
  // under review cannot rewrite them. --diff and an initial commit have no base.
  const ctx = cmd === 'ci' ? await ciContext(repoRoot, options) : null;
  let config;
  let trusted = null;
  let headFiles = null;
  try {
    if (ctx?.base) trusted = baseReader(repoRoot, ctx.base);
    if (trusted && ctx.head) headFiles = baseReader(repoRoot, ctx.head);
    config = loadConfig({
      repoRoot,
      configPath: options.config,
      overrides: { severityGate: options.gate, model: options.model, concurrency: options.concurrency },
      repoRead: trusted,
    });
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[OpenCodeReviewer] ${err.message}`);
    process.exitCode = 2;
    return;
  }
  if (cmd === 'scan') await scanMode(repoRoot, options, config);
  else await ciMode(repoRoot, options, config, ctx, trusted, headFiles);
}

main().catch((err) => {
  console.error('[OpenCodeReviewer] fatal:', err?.stack || err);
  process.exit(3);
});
