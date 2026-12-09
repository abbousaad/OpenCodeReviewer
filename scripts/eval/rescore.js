#!/usr/bin/env node
// Re-score a saved eval results file with the current matcher, without
// calling the model. See docs/superpowers/specs/2026-12-08-claim-aware-matcher-design.md.
//
// Usage: node scripts/eval/rescore.js <results.json> [--location-only] [--case-dir <dir>] [--out <dir>]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCweClasses } from './match.js';
import { loadCweClasses, scoreRuns } from './run.js';
import { writeResults, formatTable } from './results.js';

const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

/** A copy of `results` scored again from its saved findings. */
export function rescore(results, gt, { cweClasses, claims = true, label = 'This results file' }) {
  if (!Array.isArray(results.findings)) {
    throw new Error(`${label} has no saved findings; it was written before P1-09 and cannot be re-scored`);
  }
  const { case: caseName, model, runs, window, generatedAt, findings } = results;
  return {
    case: caseName, generatedAt, rescoredAt: new Date().toISOString(), model, runs, window,
    ...scoreRuns(findings, gt, { window, cweClasses, claims }),
    findings,
  };
}

function parseArgs(argv) {
  const args = { claims: true };
  for (let i = 0; i < argv.length; i += 1) {
    switch (argv[i]) {
      case '--location-only': args.claims = false; break;
      case '--case-dir': args.caseDir = argv[i + 1]; i += 1; break;
      case '--out': args.outDir = argv[i + 1]; i += 1; break;
      default: args.file = argv[i];
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file) throw new Error('Usage: rescore.js <results.json> [--location-only] [--case-dir <dir>] [--out <dir>]');
  const results = JSON.parse(fs.readFileSync(args.file, 'utf8'));
  const caseDir = args.caseDir ? path.resolve(args.caseDir) : path.join(ROOT, 'benchmark', 'cases', results.case || '');
  const gt = JSON.parse(fs.readFileSync(path.join(caseDir, 'ground-truth.json'), 'utf8'));
  const cweClasses = loadCweClasses();
  checkCweClasses(gt, cweClasses);
  const scored = rescore(results, gt, { cweClasses, claims: args.claims, label: args.file });
  if (args.outDir) writeResults(path.resolve(args.outDir), scored);
  console.log(formatTable(scored));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
