import fs from 'node:fs';
import path from 'node:path';
import { resolveWithin } from './match.js';

export const MISSING_CONTEXT_WARNING =
  'No review context file found. Add `BUSINESS_LOGIC.md` for business rules or ' +
  '`REVIEW_CONTEXT.md` for project context. See README for examples.';

const BUSINESS_LOGIC_FILE = 'BUSINESS_LOGIC.md';

/**
 * Read business rules and the first available project context file from `repoRoot`,
 * or with `read(rel) -> text | null` (the base commit in CI) when given.
 * Returns { found, path, paths, text, warning }.
 */
export function readContextFile(repoRoot, config, read) {
  const candidates = config.contextFileAliases?.length
    ? config.contextFileAliases
    : [config.contextFile];

  const files = [];
  for (const rel of candidates) {
    const file = read ? readWith(read, rel) : readContext(repoRoot, rel);
    if (file) {
      files.push(file);
      break;
    }
  }

  const businessLogic = read ? readWith(read, BUSINESS_LOGIC_FILE) : readContext(repoRoot, BUSINESS_LOGIC_FILE);
  if (businessLogic && !files.some((file) => file.absolutePath === businessLogic.absolutePath)) {
    files.push(businessLogic);
  }
  const paths = files.map((file) => file.path);
  const text = files.length > 1
    ? files.map((file) => `--- CONTEXT FILE: ${file.path} ---\n${file.text}`).join('\n\n')
    : (files[0]?.text ?? '');
  return {
    found: files.length > 0,
    path: paths[0] ?? null,
    paths,
    text,
    warning: files.length ? null : MISSING_CONTEXT_WARNING,
  };
}

function readWith(read, rel) {
  const text = read(rel);
  return text === null ? null : { path: rel, absolutePath: path.posix.normalize(rel), text };
}

function readContext(repoRoot, rel) {
  try {
    const absolutePath = resolveWithin(repoRoot, path.resolve(repoRoot, rel));
    if (absolutePath && fs.statSync(absolutePath).isFile()) {
      return { path: rel, absolutePath, text: fs.readFileSync(absolutePath, 'utf8') };
    }
  } catch {
    // An absent or unreadable file cannot provide context.
  }
  return null;
}
