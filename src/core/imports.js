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

const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// Partition files into import-connected groups (undirected, transitive).
// Multi-file groups first (by first path), then singletons by (dirname, basename).
export function groupRelatedFiles(files) {
  const fileSet = new Set(files.map((file) => file.path));
  const indexByPath = new Map(files.map((file, i) => [file.path, i]));
  const parent = files.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };

  files.forEach((file, i) => {
    for (const target of localImports(file.path, file.content, fileSet)) {
      const rootA = find(i);
      const rootB = find(indexByPath.get(target));
      if (rootA !== rootB) parent[rootB] = rootA;
    }
  });

  const components = new Map();
  files.forEach((file, i) => {
    const root = find(i);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(file);
  });

  const groups = [...components.values()].map((group) => group.sort(byPath));
  const multi = groups.filter((group) => group.length > 1).sort((a, b) => byPath(a[0], b[0]));
  const singles = groups.filter((group) => group.length === 1).sort((a, b) => {
    const [pa, pb] = [a[0].path, b[0].path];
    const [da, db] = [path.posix.dirname(pa), path.posix.dirname(pb)];
    if (da !== db) return da < db ? -1 : 1;
    const [ba, bb] = [path.posix.basename(pa), path.posix.basename(pb)];
    if (ba !== bb) return ba < bb ? -1 : 1;
    return byPath(a[0], b[0]);
  });
  return [...multi, ...singles];
}
