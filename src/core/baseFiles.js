import { execFileSync } from 'node:child_process';
import { ConfigError } from './config.js';

/**
 * Read files as they are at the base commit of a CI review, so a change cannot
 * rewrite the rules and settings it is reviewed with. Paths are relative to
 * `repoRoot`, like the working-tree reads they replace. Returns
 * `{ commit, read(rel) -> text | null }`; throws a ConfigError when `base` is
 * not a readable commit.
 */
export function baseReader(repoRoot, base) {
  const git = (args) => execFileSync('git', ['-C', repoRoot, ...args], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  let commit;
  try {
    commit = git(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]).toString().trim();
  } catch {
    throw new ConfigError(`Cannot read the business rules and settings from the base ${base}. Fetch it, for example with a full clone or git fetch origin.`);
  }
  return {
    commit,
    read(rel) {
      let entry;
      try {
        entry = git(['ls-tree', '-z', commit, '--', `./${rel}`]).toString();
      } catch {
        return null; // outside the repository
      }
      const match = /^(\d+) blob ([0-9a-f]+)\t/.exec(entry);
      // A symbolic link's blob is its target path, never file contents.
      if (!match || match[1] === '120000') return null;
      return git(['cat-file', 'blob', match[2]]).toString('utf8');
    },
  };
}
