#!/usr/bin/env node
// Benchmark eval harness CLI: scan the fixed and vulnerable versions of a
// case over N runs, score findings against ground truth with the
// deterministic matcher, and write reproducible results + a summary.
// See docs/superpowers/specs/2026-11-30-eval-harness-design.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/core/config.js';
import { matchReport, checkCweClasses, DEFAULT_WINDOW } from './match.js';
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

/** The shared CWE-to-class table the claim check uses. */
export function loadCweClasses() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'benchmark', 'cwe-classes.json'), 'utf8'));
}

const SCORED_FIELDS = ['file', 'line', 'severity', 'category', 'status', 'rule', 'cwe', 'message', 'checkedReason'];

/** A finding cut down to what scoring reads, for saving with the results. */
export function trimFinding(f) {
  return Object.fromEntries(SCORED_FIELDS.map((k) => [k, f[k] ?? null]));
}

/**
 * Score scanned runs against ground truth. Pure, so a saved results file can
 * be re-scored. `scans` is [{ timeMs, vulnerable: report, fixed: report }].
 * `rejected` counts, per bug, vulnerable-version findings near it whose claim did not fit.
 */
export function scoreRuns(scans, gt, { window, cweClasses, claims = true }) {
  const runMetrics = [];
  const falseAlarms = [];
  const demoted = [];
  const rejected = {};
  scans.forEach((scan, i) => {
    const run = i + 1;
    const match = (version) => matchReport(scan[version].findings, gt, { window, version, cweClasses, claims });
    const vulnMatch = match('vulnerable');
    const fixedMatch = match('fixed');
    runMetrics.push(scoreRun({
      vulnMatch, fixedMatch, groundTruth: gt,
      vulnReport: scan.vulnerable, fixedReport: scan.fixed, timeMs: scan.timeMs,
    }));
    for (const fa of vulnMatch.falseAlarms) {
      falseAlarms.push({ run, version: 'vulnerable', ...fa });
      if (fa.rejectedFrom) rejected[fa.rejectedFrom] = (rejected[fa.rejectedFrom] || 0) + 1;
    }
    for (const fa of fixedMatch.falseAlarms) falseAlarms.push({ run, version: 'fixed', ...fa });
    for (const version of ['vulnerable', 'fixed']) {
      demoted.push(...demotedFindings(scan[version].findings, gt, { window, version, run, cweClasses, claims }));
    }
  });

  const agg = aggregate(runMetrics);
  return {
    matcher: claims ? 'claim' : 'location',
    aggregate: agg,
    perVuln: agg.perVuln,
    falseAlarms,
    demoted,
    rejected: Object.fromEntries(Object.entries(rejected).sort(([a], [b]) => (a < b ? -1 : 1))),
    perRun: runMetrics.map((r) => ({ recall: r.recall, precision: r.precision, costUsd: r.costUsd, timeMs: r.timeMs })),
  };
}

// What a saved run keeps of a scan report: trimmed findings, coverage and usage.
const savedReport = (report) => ({
  findings: report.findings.map(trimFinding),
  meta: { reviewedFiles: report.meta.reviewedFiles, truncatedFiles: report.meta.truncatedFiles },
  usage: report.usage,
});

export async function runEval({ caseDir, runs = 1, config, window = DEFAULT_WINDOW, outDir }) {
  const gt = JSON.parse(fs.readFileSync(path.join(caseDir, 'ground-truth.json'), 'utf8'));
  const cweClasses = loadCweClasses();
  checkCweClasses(gt, cweClasses);
  const vulnerableDir = path.join(caseDir, gt.vulnerable || 'vulnerable');
  const fixedDir = path.join(caseDir, gt.fixed || 'fixed');

  const scans = [];
  for (let i = 0; i < runs; i += 1) {
    const v = await scanCaseVersion(vulnerableDir, { config });
    const f = await scanCaseVersion(fixedDir, { config });
    scans.push({ timeMs: v.timeMs + f.timeMs, vulnerable: savedReport(v.report), fixed: savedReport(f.report) });
  }

  const results = {
    case: gt.case,
    generatedAt: new Date().toISOString(),
    model: config.model,
    runs,
    window,
    ...scoreRuns(scans, gt, { window, cweClasses }),
    findings: scans,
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
