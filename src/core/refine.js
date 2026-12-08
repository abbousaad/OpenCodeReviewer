import { applyFindingPolicy } from './findings.js';
import { checkFindings } from './checker.js';

/**
 * Collect the findings of the review results, mark suppressed ones, apply the
 * finding policy, then (when enabled) re-verify blocking ones. `files` maps
 * path -> content already in memory. `suppress(findings) -> { findings, suppression }`
 * runs on the raw findings, before nearby ones merge, so a suppression only
 * covers the finding on its own line; `suppression` is undefined without it.
 * `checks` holds one usage-only result per checker call, to add to the report's results.
 */
export async function refineFindings(results, { files, config, signal, suppress }) {
  let findings = results.flatMap((r) => r.findings || []);
  let suppression;
  if (suppress) ({ findings, suppression } = suppress(findings));
  findings = applyFindingPolicy(findings);
  if (suppression) suppression = { ...suppression, suppressedCount: findings.filter((f) => f.suppressed).length };
  const usage = [];
  if (config.checkFindings) findings = await checkFindings(findings, { files, config, signal, usage });
  return { findings, suppression, checks: usage.map((u) => ({ label: 'checking pass', usage: u })) };
}

/**
 * Map path -> full content for the checker. A file split into line ranges is
 * left out: a range is not the whole file, and judging a finding against one
 * chunk would wrongly demote it. Findings on those files stay blocking.
 */
export function batchContents(batches) {
  const seen = new Map();
  for (const b of batches) {
    for (const f of b.files) seen.set(f.path, seen.has(f.path) || f.startLine !== undefined ? null : f.content);
  }
  return Object.fromEntries([...seen].filter(([, content]) => content !== null));
}
