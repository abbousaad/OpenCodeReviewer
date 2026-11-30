#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Check one benchmark case: its ground truth must describe exactly the
 * difference between the fixed and the vulnerable version.
 *
 * - every changed line of the vulnerable version lies in a vulnerability location;
 * - every vulnerability (except chains) has a location on a changed line;
 * - decoy lines are identical in both versions and never changed;
 * - locations point at existing files and lines;
 * - the app folders contain no words that give the answers away.
 *
 * Returns a list of problems; an empty list means the case is consistent.
 */

const SKIP_DIRS = new Set(['node_modules', '.git']);
const HINTS = /\b(vuln\w*|insecure|exploit\w*|CWE-\d+|OWASP|SHOP-[A-Z]?\d+|decoy|planted|backdoor)\b/i;
const CLASSES = new Set(['access-control', 'authentication', 'business-logic', 'injection', 'ssrf', 'deserialization',
  'prototype-pollution', 'path-traversal', 'race-condition', 'cryptography', 'information-disclosure', 'xss', 'redos',
  'rce', 'file-upload', 'xxe', 'chain']);
const DIFFICULTIES = new Set(['basic', 'intermediate', 'advanced']);

function listFiles(root, dir = '') {
  const files = [];
  for (const name of readdirSync(path.join(root, dir))) {
    if (SKIP_DIRS.has(name)) continue;
    const rel = dir ? `${dir}/${name}` : name;
    if (statSync(path.join(root, rel)).isDirectory()) files.push(...listFiles(root, rel));
    else files.push(rel);
  }
  return files;
}

const readLines = (file) => readFileSync(file, 'utf8').split('\n');

/**
 * Changed line ranges on the vulnerable side, per file, from `git diff -U0`.
 * A pure deletion is recorded as the vulnerable line it follows.
 */
export function changedRanges(caseDir, fixedName, vulnerableName) {
  let out = '';
  try {
    out = execFileSync('git', ['diff', '--no-index', '--no-color', '--no-renames', '-U0', '--', fixedName, vulnerableName], {
      cwd: caseDir, encoding: 'utf8',
    });
  } catch (error) {
    if (error.status !== 1) throw error;
    out = error.stdout;
  }
  const ranges = new Map();
  let file = null;
  for (const line of out.split('\n')) {
    const header = /^\+\+\+ (?:b\/)?(.*)$/.exec(line);
    if (header) {
      const target = header[1];
      file = target.startsWith(`${vulnerableName}/`) ? target.slice(vulnerableName.length + 1) : null;
      if (file !== null && !ranges.has(file)) ranges.set(file, []);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && file) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      ranges.get(file).push(count === 0 ? [Math.max(1, start), Math.max(1, start)] : [start, start + count - 1]);
    }
  }
  return ranges;
}

const overlaps = ([a, b], [c, d]) => a <= d && c <= b;

export function checkCase(caseDir) {
  const problems = [];
  const truthPath = path.join(caseDir, 'ground-truth.json');
  if (!existsSync(truthPath)) return [`${caseDir}: ground-truth.json is missing`];
  const truth = JSON.parse(readFileSync(truthPath, 'utf8'));
  const fixedName = truth.fixed ?? 'fixed';
  const vulnerableName = truth.vulnerable ?? 'vulnerable';
  const fixedDir = path.join(caseDir, fixedName);
  const vulnerableDir = path.join(caseDir, vulnerableName);
  for (const dir of [fixedDir, vulnerableDir]) if (!existsSync(dir)) problems.push(`${dir} is missing`);
  if (problems.length) return problems;

  const vulns = truth.vulnerabilities ?? [];
  const decoys = truth.decoys ?? [];
  const ids = new Set();
  for (const entry of [...vulns, ...decoys]) {
    if (ids.has(entry.id)) problems.push(`${entry.id}: duplicate id`);
    ids.add(entry.id);
  }

  const checkLocation = (entry, loc, dir) => {
    const file = path.join(dir, loc.file);
    if (!existsSync(file)) return problems.push(`${entry.id}: ${loc.file} does not exist in ${path.basename(dir)}`);
    const [start, end] = loc.lines ?? [];
    const length = readLines(file).length;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > length) {
      problems.push(`${entry.id}: ${loc.file} lines ${JSON.stringify(loc.lines)} are outside 1-${length}`);
    }
  };

  const changes = changedRanges(caseDir, fixedName, vulnerableName);

  for (const vuln of vulns) {
    for (const key of ['id', 'title', 'class', 'difficulty', 'description']) {
      if (!vuln[key]) problems.push(`${vuln.id ?? '?'}: ${key} is missing`);
    }
    if (vuln.class && !CLASSES.has(vuln.class)) problems.push(`${vuln.id}: unknown class ${vuln.class}`);
    if (vuln.difficulty && !DIFFICULTIES.has(vuln.difficulty)) problems.push(`${vuln.id}: unknown difficulty ${vuln.difficulty}`);
    if (vuln.class === 'chain') {
      for (const part of vuln.chain ?? []) if (!vulns.some((v) => v.id === part)) problems.push(`${vuln.id}: chain part ${part} is unknown`);
      if (!(vuln.chain ?? []).length) problems.push(`${vuln.id}: a chain lists its parts in "chain"`);
      continue;
    }
    if (!vuln.cwe) problems.push(`${vuln.id}: cwe is missing`);
    if (vuln.proof && !existsSync(path.join(caseDir, vuln.proof))) problems.push(`${vuln.id}: proof ${vuln.proof} does not exist`);
    if (!vuln.proof && !vuln.noProof) problems.push(`${vuln.id}: give a proof (exploit file) or say why not in noProof`);
    if (!(vuln.locations ?? []).length) problems.push(`${vuln.id}: needs at least one location`);
    for (const loc of vuln.locations ?? []) checkLocation(vuln, loc, vulnerableDir);
    const onChange = (vuln.locations ?? []).some((loc) => (changes.get(loc.file) ?? []).some((r) => overlaps(r, loc.lines ?? [0, 0])));
    if (!onChange) problems.push(`${vuln.id}: no location covers a line that differs from the fixed version`);
  }

  for (const [file, ranges] of changes) {
    for (const range of ranges) {
      const covered = vulns.some((v) => (v.locations ?? []).some((loc) => loc.file === file && overlaps(range, loc.lines ?? [0, 0])));
      if (!covered) problems.push(`${file} lines ${range[0]}-${range[1]} differ from the fixed version but no vulnerability covers them`);
    }
  }

  // Decoy `lines` are in the vulnerable version; `fixedLines` (default: the
  // same) in the fixed one, for when code above the decoy changed.
  for (const decoy of decoys) {
    if (!decoy.reason) problems.push(`${decoy.id}: reason is missing`);
    if (!(decoy.locations ?? []).length) problems.push(`${decoy.id}: needs at least one location`);
    for (const loc of decoy.locations ?? []) {
      const fixedLoc = { file: loc.file, lines: loc.fixedLines ?? loc.lines };
      const before = problems.length;
      checkLocation(decoy, loc, vulnerableDir);
      checkLocation(decoy, fixedLoc, fixedDir);
      if (problems.length > before) continue;
      const text = (dir, [start, end]) => readLines(path.join(dir, loc.file)).slice(start - 1, end).join('\n');
      if ((changes.get(loc.file) ?? []).some((r) => overlaps(r, loc.lines)) || text(vulnerableDir, loc.lines) !== text(fixedDir, fixedLoc.lines)) {
        problems.push(`${decoy.id}: ${loc.file} lines ${loc.lines} differ between versions; a decoy must be identical in both`);
      }
    }
  }

  for (const dir of [fixedDir, vulnerableDir]) {
    for (const rel of listFiles(dir)) {
      readLines(path.join(dir, rel)).forEach((text, i) => {
        if (HINTS.test(text)) problems.push(`${path.basename(dir)}/${rel}:${i + 1} gives a hint: ${text.trim().slice(0, 80)}`);
      });
    }
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let failed = false;
  for (const dir of process.argv.slice(2)) {
    const problems = checkCase(dir);
    console.log(problems.length ? `✗ ${dir}` : `✓ ${dir}`);
    for (const problem of problems) console.log(`  - ${problem}`);
    failed ||= problems.length > 0;
  }
  process.exitCode = failed ? 1 : 0;
}
