#!/usr/bin/env node
// Benchmark eval harness CLI: scan the fixed and vulnerable versions of a
// case over N runs, score findings against ground truth with the
// deterministic matcher, and write reproducible results + a summary.
// See docs/superpowers/specs/2026-11-30-eval-harness-design.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/core/config.js';
import { matchReport, DEFAULT_WINDOW } from './match.js';
import { scoreRun, aggregate } from './metrics.js';
import { writeResults, formatTable } from './results.js';
import { scanCaseVersion } from './scan-case.js';

const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

function parseArgs(argv) {
  const args = { runs: 1, window: DEFAULT_WINDOW };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1];
    switch (argv[i]) {
      case '--case': args.caseName = value; i += 1; break;
      case '--case-dir': args.caseDir = value; i += 1; break;
      case '--runs': args.runs = Number(value); i += 1; break;
      case '--model': args.model = value; i += 1; break;
      case '--window': args.window = Number(value); i += 1; break;
      case '--out': args.outDir = value; i += 1; break;
      default: break;
    }
  }
  return args;
}

/**
 * Findings the checking pass marked not_reproduced, with the planted bug each
 * would have caught (`vuln`), to tell a correct demotion from a lost catch.
 */
export function demotedFindings(findings, gt, { window, version, run, cweClasses, claims }) {
  return findings.filter((f) => f.status === 'not_reproduced').map((f) => {
    const [vuln = null] = matchReport([{ ...f, status: 'lead' }], gt, { window, version, cweClasses, claims }).caughtVulnIds;
    return { run, version, file: f.file, line: f.line, severity: f.severity, message: f.message, reason: f.checkedReason ?? null, vuln };
  });
}

export async function runEval({ caseDir, runs = 1, config, window = DEFAULT_WINDOW, outDir }) {
  const gt = JSON.parse(fs.readFileSync(path.join(caseDir, 'ground-truth.json'), 'utf8'));
  const vulnerableDir = path.join(caseDir, gt.vulnerable || 'vulnerable');
  const fixedDir = path.join(caseDir, gt.fixed || 'fixed');

  const runMetrics = [];
  const falseAlarms = [];
  const demoted = [];
  for (let i = 0; i < runs; i += 1) {
    const v = await scanCaseVersion(vulnerableDir, { config });
    const f = await scanCaseVersion(fixedDir, { config });
    const vulnMatch = matchReport(v.report.findings, gt, { window, version: 'vulnerable' });
    const fixedMatch = matchReport(f.report.findings, gt, { window, version: 'fixed' });
    runMetrics.push(scoreRun({
      vulnMatch, fixedMatch, groundTruth: gt,
      vulnReport: v.report, fixedReport: f.report, timeMs: v.timeMs + f.timeMs,
    }));
    const run = i + 1;
    for (const fa of vulnMatch.falseAlarms) falseAlarms.push({ run, version: 'vulnerable', ...fa });
    for (const fa of fixedMatch.falseAlarms) falseAlarms.push({ run, version: 'fixed', ...fa });
    for (const [version, report] of [['vulnerable', v.report], ['fixed', f.report]]) {
      demoted.push(...demotedFindings(report.findings, gt, { window, version, run }));
    }
  }

  const agg = aggregate(runMetrics);
  const results = {
    case: gt.case,
    generatedAt: new Date().toISOString(),
    model: config.model,
    runs,
    window,
    aggregate: agg,
    perVuln: agg.perVuln,
    falseAlarms,
    demoted,
    perRun: runMetrics.map((r) => ({ recall: r.recall, precision: r.precision, costUsd: r.costUsd, timeMs: r.timeMs })),
  };
  if (outDir) writeResults(outDir, results);
  return results;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // Invalid numbers would silently corrupt scores (NaN window matches everything,
  // runs < 1 yields empty aggregates), so reject them before any scanning.
  if (!Number.isInteger(args.runs) || args.runs < 1) fail('--runs must be a positive integer');
  if (!Number.isFinite(args.window) || args.window < 0) fail('--window must be a non-negative number');
  const caseDir = args.caseDir
    ? path.resolve(args.caseDir)
    : path.join(ROOT, 'benchmark', 'cases', args.caseName || 'shop');
  const outDir = args.outDir ? path.resolve(args.outDir) : path.join(ROOT, 'benchmark', 'eval-results');

  const config = loadConfig({ repoRoot: caseDir });
  if (args.model) config.model = args.model;

  const results = await runEval({ caseDir, runs: args.runs, config, window: args.window, outDir });
  console.log(formatTable(results));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
