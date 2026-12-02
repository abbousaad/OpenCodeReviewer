// Deterministic matcher: credit a reviewer finding to a planted bug by
// location, gated by severity/category. Pure — no disk, no model. See
// docs/superpowers/specs/2026-11-30-eval-harness-design.md.

import { blocksGate } from '../../src/core/findings.js';

export const QUALIFY = { severities: ['major', 'critical'], categories: ['security', 'bug', 'logic', 'business-rule'] };
export const DEFAULT_WINDOW = 3;

// Historical qualify semantics, fixed independent of the user's settings.
const QUALIFY_GATE = { severityGate: 'major', securityOnly: true, proofGate: false };

const qualifies = (f) => blocksGate(f, QUALIFY_GATE) && Number.isFinite(f.line);

// A location's [lo, hi] in the version under review (decoys may shift on `fixed`).
function ranges(items, version) {
  return items.map((item) => ({
    id: item.id,
    locs: (item.locations || []).map((loc) => {
      const lines = version === 'fixed' && loc.fixedLines ? loc.fixedLines : loc.lines;
      return { file: loc.file, lo: Math.min(...lines), hi: Math.max(...lines) };
    }),
  }));
}

// Distance from a line to a [lo, hi] range: 0 inside, else the gap to the nearer end.
function distance(line, lo, hi) {
  if (line < lo) return lo - line;
  if (line > hi) return line - hi;
  return 0;
}

// The nearest item hit by this finding within `window`, or null. Ties break on id.
function nearest(items, file, line, window) {
  let best = null;
  for (const item of items) {
    for (const loc of item.locs) {
      if (loc.file !== file) continue;
      if (line < loc.lo - window || line > loc.hi + window) continue;
      const d = distance(line, loc.lo, loc.hi);
      if (!best || d < best.d || (d === best.d && item.id < best.id)) best = { id: item.id, d };
    }
  }
  return best && best.id;
}

export function matchReport(findings, groundTruth, { window = DEFAULT_WINDOW, version = 'vulnerable' } = {}) {
  const vulns = ranges(groundTruth.vulnerabilities || [], version);
  const decoys = ranges(groundTruth.decoys || [], version);

  const caught = new Set();
  const decoyHits = new Set();
  const falseAlarms = [];
  let hits = 0;
  let qualifyingCount = 0;

  for (const f of findings) {
    if (!qualifies(f)) continue;
    qualifyingCount += 1;
    const vulnId = nearest(vulns, f.file, f.line, window);
    if (vulnId) {
      caught.add(vulnId);
      hits += 1;
      continue;
    }
    const decoyId = nearest(decoys, f.file, f.line, window);
    if (decoyId) decoyHits.add(decoyId);
    falseAlarms.push({ file: f.file, line: f.line, severity: f.severity, message: f.message, decoy: decoyId || null });
  }

  const sorted = (set) => [...set].sort();
  return { caughtVulnIds: sorted(caught), decoyHitIds: sorted(decoyHits), falseAlarms, hits, qualifyingCount };
}
