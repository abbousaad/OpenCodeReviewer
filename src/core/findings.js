import { SEVERITY_ORDER, meetsGate } from './config.js';

export const BLOCKING_CATEGORIES = ['security', 'bug', 'logic', 'business-rule'];

const TEST_DIRS = new Set(['test', 'tests']);
const TEST_BASENAME = /\.(test|spec)\.[^./]+$/;

export function isTestFile(path) {
  const segments = String(path).replaceAll('\\', '/').split('/');
  const base = segments[segments.length - 1];
  return segments.slice(0, -1).some((s) => TEST_DIRS.has(s)) || TEST_BASENAME.test(base);
}

const rank = (severity) => SEVERITY_ORDER.indexOf(severity);

// Higher = stronger claim to block; used to pick a group's representative.
const STATUS_PRIORITY = { confirmed: 3, lead: 2, not_reproduced: 1, not_testable: 0, dismissed: 0 };
const priority = (status) => STATUS_PRIORITY[status] ?? STATUS_PRIORITY.lead;

// Category is a blocksGate input, not a status; only test files are marked here.
export function applyFindingPolicy(findings, { dupWindow = 3 } = {}) {
  const demoted = findings.map((f) => {
    const status = isTestFile(f.file) ? 'not_testable' : (f.status ?? 'lead');
    return { ...f, status };
  });
  demoted.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));

  // Merge same-file, same-category findings whose line is within dupWindow of
  // the group's FIRST line (bounded, so chains cannot drift). The group is
  // represented by its highest-severity member (blocking, then earliest, on ties).
  // A suppressed finding never merges with an active one, so a suppression
  // cannot hide a nearby finding it does not cover.
  const groups = [];
  const open = new Map(); // `${file}\0${category}\0${suppressed}` -> current group
  for (const f of demoted) {
    const key = `${f.file}\0${f.category}\0${Boolean(f.suppressed)}`;
    const g = open.get(key);
    if (g && f.line != null && g.firstLine != null && Math.abs(f.line - g.firstLine) <= dupWindow) {
      g.members.push(f);
    } else {
      const ng = { firstLine: f.line, members: [f] };
      groups.push(ng);
      open.set(key, ng);
    }
  }
  return groups.map(({ members }) => {
    let rep = members[0];
    for (const m of members) {
      const better = rank(m.severity) - rank(rep.severity) || priority(m.status) - priority(rep.status);
      if (better > 0) rep = m;
    }
    const messages = [];
    for (const m of members) if (m.message && !messages.includes(m.message)) messages.push(m.message);
    // The group carries its strongest member's verification fields.
    let best = rep;
    for (const m of members) if (priority(m.status) > priority(best.status)) best = m;
    const out = { ...rep, status: best.status, message: messages.join(' / ') };
    if (best !== rep) {
      if (best.proof !== undefined) out.proof = best.proof;
      if (best.evidence !== undefined) out.evidence = best.evidence;
    }
    return out;
  });
}

const VERIFICATION_STATES = ['lead', 'confirmed', 'not_reproduced', 'not_testable', 'dismissed'];

// Single source of truth for "does this finding fail the gate". Unknown or
// legacy statuses (including 'blocking') count as 'lead'.
export function blocksGate(finding, config) {
  if (finding.suppressed) return false;
  const status = VERIFICATION_STATES.includes(finding.status) ? finding.status : 'lead';
  if (status === 'not_testable' || status === 'dismissed') return false;
  if (config.securityOnly && !BLOCKING_CATEGORIES.includes(finding.category)) return false;
  if (!meetsGate(finding.severity, config.severityGate)) return false;
  return config.proofGate ? status === 'confirmed' : status !== 'not_reproduced';
}
