import { SEVERITY_ORDER } from './config.js';

export const BLOCKING_CATEGORIES = ['security', 'bug', 'logic', 'business-rule'];

const TEST_DIRS = new Set(['test', 'tests']);
const TEST_BASENAME = /\.(test|spec)\.[^./]+$/;

export function isTestFile(path) {
  const segments = String(path).replaceAll('\\', '/').split('/');
  const base = segments[segments.length - 1];
  return segments.slice(0, -1).some((s) => TEST_DIRS.has(s)) || TEST_BASENAME.test(base);
}

const rank = (severity) => SEVERITY_ORDER.indexOf(severity);

export function applyFindingPolicy(findings, { securityOnly = true, dupWindow = 3 } = {}) {
  const demoted = findings.map((f) => {
    let status = f.status === 'lead' ? 'lead' : 'blocking';
    if (securityOnly && !BLOCKING_CATEGORIES.includes(f.category)) status = 'lead';
    if (isTestFile(f.file)) status = 'lead';
    return { ...f, status };
  });
  demoted.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));

  const out = [];
  let prev = null; // last input finding folded into the tail group
  for (const f of demoted) {
    const tail = out[out.length - 1];
    if (tail && prev && tail.file === f.file && Math.abs(f.line - prev.line) <= dupWindow) {
      if (rank(f.severity) > rank(tail.severity)) tail.severity = f.severity;
      if (f.status === 'blocking') tail.status = 'blocking';
      if (f.message && !tail._messages.includes(f.message)) tail._messages.push(f.message);
    } else {
      out.push({ ...f, _messages: f.message ? [f.message] : [] });
    }
    prev = f;
  }
  return out.map(({ _messages, ...f }) => ({ ...f, message: _messages.join(' / ') }));
}
