// Persist eval results (latest + timestamped history) and render a compact
// stdout summary. Never reads process.env (no secret ever reaches output).
// See docs/superpowers/specs/2026-11-30-eval-harness-design.md.

import fs from 'node:fs';
import path from 'node:path';

// A re-scored copy is named after when it was re-scored and never replaces
// latest.json, so it cannot overwrite the snapshot it came from.
export function writeResults(outDir, results) {
  fs.mkdirSync(outDir, { recursive: true });
  const rescored = Boolean(results.rescoredAt);
  const stamp = (results.rescoredAt || results.generatedAt || new Date().toISOString()).replace(/[:.]/g, '-');
  const latest = path.join(outDir, 'latest.json');
  const history = path.join(outDir, rescored ? `${stamp}-rescored-${results.matcher}.json` : `${stamp}.json`);
  const json = `${JSON.stringify(results, null, 2)}\n`;
  if (!rescored) fs.writeFileSync(latest, json);
  fs.writeFileSync(history, json);
  return { latest: rescored ? null : latest, history };
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;

export function formatTable(results) {
  const a = results.aggregate;
  const lines = [
    `Eval: ${results.case} — model ${results.model}, ${results.runs} run(s)`,
    `  Recall:        ${pct(a.recall.mean)}  (min ${pct(a.recall.min)}, max ${pct(a.recall.max)}, sd ${a.recall.stdev.toFixed(3)})`,
    `  Precision:     ${pct(a.precision.mean)}  (min ${pct(a.precision.min)}, max ${pct(a.precision.max)}, sd ${a.precision.stdev.toFixed(3)})`,
    `  F1:            ${pct(a.f1)}`,
    `  Paired recall: ${pct(a.pairedRecall)}`,
    `  Decoy FP rate: ${pct(a.decoyFpRate)}   Fixed false alarms: ${a.fixedFalseAlarms}`,
    ...(results.matcher ? [`  Matcher:       ${matcherLine(results)}`] : []),
    `  Coverage:      ${pct(a.coverage)}`,
    `  Cost:          $${a.costUsd.toFixed(4)}   Time: ${(a.timeMs / 1000).toFixed(1)}s   Tokens: ${a.tokens.input} in / ${a.tokens.output} out`,
  ];
  return lines.join('\n');
}

// "claim (rejected on a bug's line: SHOP-04 ×1, SHOP-20 ×3)" or "location only".
function matcherLine({ matcher, rejected = {} }) {
  if (matcher !== 'claim') return 'location only';
  const ids = Object.keys(rejected).sort();
  return ids.length ? `claim (rejected on a bug's line: ${ids.map((id) => `${id} ×${rejected[id]}`).join(', ')})` : 'claim (none rejected)';
}
