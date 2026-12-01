import { applyFindingPolicy } from './findings.js';
import { checkFindings } from './checker.js';

/**
 * Collect the findings of the review results, apply the finding policy, then
 * (when enabled) re-verify blocking ones. `files` maps path -> content already in memory.
 */
export async function refineFindings(results, { files, config, signal }) {
  let findings = applyFindingPolicy(results.flatMap((r) => r.findings || []), { securityOnly: config.securityOnly !== false });
  if (config.checkFindings) findings = await checkFindings(findings, { files, config, signal });
  return findings;
}
