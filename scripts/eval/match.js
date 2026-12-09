// Deterministic matcher: credit a reviewer finding to a planted bug by
// location and claim, gated by severity/category. Pure — no disk, no model. See
// docs/superpowers/specs/2026-11-30-eval-harness-design.md and
// docs/superpowers/specs/2026-12-08-claim-aware-matcher-design.md.

import { blocksGate } from '../../src/core/findings.js';

export const QUALIFY = { severities: ['major', 'critical'], categories: ['security', 'bug', 'logic', 'business-rule'] };
export const DEFAULT_WINDOW = 3;

// Historical qualify semantics, fixed independent of the user's settings.
const QUALIFY_GATE = { severityGate: 'major', securityOnly: true, proofGate: false };

const qualifies = (f) => blocksGate(f, QUALIFY_GATE) && Number.isFinite(f.line);

// Every R<n> id in a rule field ("R4, R5", "r9 (shipping)").
const ruleIds = (value) => (typeof value === 'string' ? [...value.matchAll(/R(\d+)/gi)].map((m) => `R${Number(m[1])}`) : []);

// The CWE number in "CWE-862", "A01:2021 CWE-862", "862" or 89; null if none.
// The number after "CWE" wins, so another id written first is not read as the CWE.
function cweNumber(value) {
  if (Number.isInteger(value)) return value;
  const m = typeof value === 'string' && (value.match(/CWE[-_ ]?(\d+)/i) || value.match(/^\s*(\d+)/));
  return m ? Number(m[1]) : null;
}

/** Throw when a ground-truth class has no entry in the CWE-to-class table. */
export function checkCweClasses(groundTruth, cweClasses) {
  const missing = [...new Set((groundTruth.vulnerabilities || []).map((v) => v.class))]
    .filter((c) => !Object.hasOwn(cweClasses, c))
    .sort();
  if (missing.length) throw new Error(`benchmark/cwe-classes.json has no entry for class: ${missing.join(', ')}`);
}

// A location's [lo, hi] in the version under review (decoys may shift on `fixed`).
function ranges(items, version) {
  return items.map((item) => ({
    id: item.id,
    rule: item.rule,
    cwe: item.cwe,
    class: item.class,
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

// Items hit by this finding within `window`, nearest first, ties on id.
function inWindow(items, file, line, window) {
  const hits = new Map();
  for (const item of items) {
    for (const loc of item.locs) {
      if (loc.file !== file) continue;
      if (line < loc.lo - window || line > loc.hi + window) continue;
      const d = distance(line, loc.lo, loc.hi);
      if (!hits.has(item.id) || d < hits.get(item.id).d) hits.set(item.id, { item, d });
    }
  }
  return [...hits.values()].sort((a, b) => a.d - b.d || (a.item.id < b.item.id ? -1 : 1)).map((h) => h.item);
}

// Why the finding's claim does not fit the bug, or null when it fits. When both
// cite a project rule the rule decides; otherwise the finding's CWE must belong
// to the bug's class (the bug's own CWE always does).
function misfit(finding, bug, cweClasses) {
  const bugRules = ruleIds(bug.rule);
  const findingRules = ruleIds(finding.rule);
  if (bugRules.length && findingRules.length) {
    return findingRules.some((r) => bugRules.includes(r)) ? null : `rule ${findingRules.join(', ')} ≠ ${bugRules.join(', ')}`;
  }
  const cwe = cweNumber(finding.cwe);
  if (cwe === null) return 'no rule or CWE';
  const allowed = [...(cweClasses[bug.class] || []), bug.cwe].map(cweNumber);
  return allowed.includes(cwe) ? null : `CWE-${cwe} not in ${bug.class}`;
}

export function matchReport(findings, groundTruth, { window = DEFAULT_WINDOW, version = 'vulnerable', claims = true, cweClasses = {} } = {}) {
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
    const near = inWindow(vulns, f.file, f.line, window);
    const fit = claims ? near.find((v) => !misfit(f, v, cweClasses)) : near[0];
    if (fit) {
      caught.add(fit.id);
      hits += 1;
      continue;
    }
    const rejected = near[0] || null;
    const [decoy] = inWindow(decoys, f.file, f.line, window);
    if (decoy) decoyHits.add(decoy.id);
    falseAlarms.push({
      file: f.file, line: f.line, severity: f.severity, message: f.message, decoy: decoy ? decoy.id : null,
      rejectedFrom: rejected && rejected.id,
      rejectReason: rejected && misfit(f, rejected, cweClasses),
    });
  }

  const sorted = (set) => [...set].sort();
  return { caughtVulnIds: sorted(caught), decoyHitIds: sorted(decoyHits), falseAlarms, hits, qualifyingCount };
}
