import fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from './config.js';
import { resolveWithin } from './match.js';
import { maskSecrets } from './secrets.js';

const BASELINE_FILE = '.review-baseline.json';

// `review-ignore` after a comment opener. A `--` before it opens an SQL/Lua
// comment; only a `--` after it separates the reason.
const MARKER = /(?:\/\/|#|--|\/\*)[ \t]*review-ignore(?![\w-])(?::[ \t]*([\w:.-]+))?(?:[ \t]*--[ \t]*(.*?))?[ \t]*(?:\*\/.*)?$/;

/** Collapse whitespace (including a trailing \r) and mask secrets, so a line compares the same on any checkout. */
export function normalizeCode(line) {
  return maskSecrets(line.replace(/\s+/g, ' ').trim()).text;
}

/**
 * Find `review-ignore` markers. A marker on a comment-only line applies to the
 * next line; one after code applies to its own line. `code` is that line,
 * normalized, so a marker keeps working when the code moves.
 */
export function parseIgnores(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  lines.forEach((line, i) => {
    const m = MARKER.exec(line);
    if (!m) return;
    const target = line.slice(0, m.index).trim() === '' ? (lines[i + 1] ?? '') : line;
    out.push({ code: normalizeCode(target), category: m[1] ?? null, reason: (m[2] ?? '').trim() });
  });
  return out;
}

/** Parse `.review-baseline.json`. `null` (no file) is an empty baseline; anything malformed is a ConfigError. */
export function parseBaseline(text, source) {
  if (text === null) return [];
  const bad = (why) => new ConfigError(`${source}: ${why}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw bad(`not valid JSON (${err.message})`);
  }
  if (data?.version !== 1) throw bad('"version" must be 1');
  if (!Array.isArray(data.entries)) throw bad('"entries" must be an array');
  return data.entries.map((e, i) => {
    for (const key of ['file', 'category', 'code']) {
      if (typeof e?.[key] !== 'string') throw bad(`entry ${i} needs a string "${key}"`);
    }
    return { file: e.file, category: e.category, code: e.code, reason: typeof e.reason === 'string' ? e.reason : '' };
  });
}

// Working-copy text of `file`, or null when it is outside the repository,
// missing or not a regular file. `file` is model-provided, so never trusted.
function readWorking(repoRoot, file) {
  try {
    const real = resolveWithin(repoRoot, path.resolve(repoRoot, file));
    if (!real || !fs.statSync(real).isFile()) return null;
    return fs.readFileSync(real, 'utf8');
  } catch {
    return null;
  }
}

function lineAt(text, line) {
  if (text === null || !Number.isInteger(line)) return null;
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return line >= 1 && line <= lines.length ? lines[line - 1] : null;
}

/** The working-copy line `line` (1-based) of `file`, or null when outside the repo, missing or out of range. */
export function headLine(repoRoot, file, line) {
  return lineAt(readWorking(repoRoot, file), line);
}

/**
 * The baseline entries applySuppressions uses: from the base commit in CI
 * (none without one), else from the working copy. Throws a ConfigError when
 * the file is malformed, so a run can check it before any model call.
 */
export function readBaseline({ repoRoot, trusted, mode }) {
  if (mode === 'ci') return trusted ? parseBaseline(trusted.read(BASELINE_FILE), BASELINE_FILE) : [];
  return parseBaseline(readWorking(repoRoot, BASELINE_FILE), BASELINE_FILE);
}

const entryKey = (file, category, code) => JSON.stringify([file, category, code]);

/**
 * Mark findings covered by the baseline or an inline marker with
 * `suppressed: { by, reason }`, without mutating the inputs. In CI the rules
 * come from the base commit (`trusted`); without one they are off. Locally
 * they come from the working copy. The flagged lines are read with `head`
 * (rel -> text | null; the head commit in CI) or from the working copy.
 */
export function applySuppressions(findings, { repoRoot, trusted, mode, head = null }) {
  const ci = mode === 'ci';
  const none = { off: false, suppressedCount: 0, staleBaseline: [], pendingSuppressions: [] };
  if (ci && !trusted) return { findings, suppression: { ...none, off: true } };

  // A commit reader takes repository-relative paths only; `rel` is model-provided.
  const fromCommit = (reader, rel) => (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..') ? null : reader(rel));
  const readRules = (rel) => (ci ? fromCommit(trusted.read, rel) : readWorking(repoRoot, rel));

  const baseline = readBaseline({ repoRoot, trusted, mode });
  const byKey = new Map(baseline.map((e) => [entryKey(e.file, e.category, e.code), e]));

  const cache = new Map(); // one read per file and source
  const cached = (key, load) => {
    if (!cache.has(key)) cache.set(key, load());
    return cache.get(key);
  };
  const readHead = (rel) => {
    try {
      return fromCommit(head, rel);
    } catch {
      return null; // too large to read, like an unreadable working-copy file
    }
  };
  const headText = (rel) => cached(`t:${rel}`, () => (head ? readHead(rel) : readWorking(repoRoot, rel)));
  // Locally the rules are the working copy itself: reuse its single read.
  const rulesText = (rel) => (ci || head ? cached(`r:${rel}`, () => readRules(rel)) : headText(rel));
  const parsed = (key, text) => cached(key, () => (text === null ? [] : parseIgnores(text)));
  const ignoresOf = (rel) => parsed(`pr:${rel}`, rulesText(rel));
  const headIgnoresOf = (rel) => parsed(`ph:${rel}`, headText(rel));
  const covers = (marker, code, category) => marker.code === code
    && (marker.category === null || marker.category.toLowerCase() === String(category).toLowerCase());

  let suppressedCount = 0;
  const pendingSuppressions = [];
  const out = findings.map((finding) => {
    const raw = lineAt(headText(finding.file), finding.line);
    if (raw === null) return finding;
    const code = normalizeCode(raw);
    if (code === '') return finding; // a blank line identifies nothing: no marker or entry matches it
    const entry = byKey.get(entryKey(finding.file, finding.category, code));
    if (entry) {
      suppressedCount++;
      return { ...finding, suppressed: { by: 'baseline', reason: entry.reason } };
    }
    const marker = ignoresOf(finding.file).find((m) => covers(m, code, finding.category));
    if (marker) {
      suppressedCount++;
      return { ...finding, suppressed: { by: 'inline', reason: marker.reason } };
    }
    if (ci) {
      const pending = headIgnoresOf(finding.file).find((m) => covers(m, code, finding.category));
      const key = entryKey(finding.file, finding.category, code);
      if (pending && !pendingSuppressions.some((p) => entryKey(p.file, p.category, p.code) === key)) {
        pendingSuppressions.push({ file: finding.file, category: finding.category, code, reason: pending.reason });
      }
    }
    return finding;
  });

  // Stale: the file is gone or no line has the entry's code any more.
  const staleBaseline = baseline.filter((e) => {
    const text = headText(e.file);
    return text === null || !text.split('\n').some((l) => normalizeCode(l) === e.code);
  });

  return { findings: out, suppression: { off: false, suppressedCount, staleBaseline, pendingSuppressions } };
}

/**
 * Add today's findings to the working-copy `.review-baseline.json` and drop
 * stale entries. Existing entries keep their reason. The `code` written is
 * always the masked, normalized line, so no secret reaches the file.
 */
export function writeBaseline(repoRoot, findings, staleBaseline) {
  const file = path.join(repoRoot, BASELINE_FILE);
  let existing = null;
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const entries = new Map(parseBaseline(existing, BASELINE_FILE).map((e) => [entryKey(e.file, e.category, e.code), e]));
  const before = entries.size;
  let removed = 0;
  for (const e of staleBaseline) if (entries.delete(entryKey(e.file, e.category, e.code))) removed++;
  for (const f of findings) {
    if (f.suppressed?.by === 'inline') continue; // its review-ignore already covers it
    const raw = headLine(repoRoot, f.file, f.line);
    if (raw === null) continue;
    const code = normalizeCode(raw);
    if (code === '') continue; // would never match
    const key = entryKey(f.file, f.category, code);
    if (!entries.has(key)) entries.set(key, { file: f.file, category: f.category, code, reason: '' });
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const sorted = [...entries.values()].sort((a, b) => cmp(a.file, b.file) || cmp(a.category, b.category) || cmp(a.code, b.code));
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: sorted }, null, 2) + '\n');
  return { path: file, added: sorted.length - (before - removed), removed, total: sorted.length };
}
