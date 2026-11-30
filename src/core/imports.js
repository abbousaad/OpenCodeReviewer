import path from 'node:path';

export const JS_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'];

const PATTERNS = [
  /\bfrom\s*['"]([^'"\n]+)['"]/g, // import/export ... from '...'
  /\bimport\s*['"]([^'"\n]+)['"]/g, // side-effect import '...'
  /\brequire\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
  /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
];

// Relative specifiers only; bare/package specifiers are omitted.
export function extractSpecifiers(content) {
  const found = new Set();
  for (const pattern of PATTERNS) {
    for (const match of content.matchAll(pattern)) {
      if (match[1].startsWith('.')) found.add(match[1]);
    }
  }
  return [...found];
}

export function resolveImport(fromPath, spec, fileSet) {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), spec));
  const candidates = [base, ...JS_EXTENSIONS.map((ext) => base + ext), ...JS_EXTENSIONS.map((ext) => `${base}/index${ext}`)];
  return candidates.find((candidate) => fileSet.has(candidate)) ?? null;
}

export function localImports(fromPath, content, fileSet) {
  if (!JS_EXTENSIONS.includes(path.posix.extname(fromPath))) return [];
  const resolved = extractSpecifiers(content).map((spec) => resolveImport(fromPath, spec, fileSet));
  return [...new Set(resolved.filter(Boolean))];
}
