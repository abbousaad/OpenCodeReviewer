import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkCase } from '../lib/check-case.js';

/** A copy of the shop case with `changes` applied to the vulnerable version and the ground truth. */
function variant(t, { edit, truth = (x) => x }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bench-case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filter = (src) => !src.includes('node_modules');
  cpSync('cases/shop/fixed', path.join(dir, 'fixed'), { recursive: true, filter });
  cpSync('cases/shop/vulnerable', path.join(dir, 'vulnerable'), { recursive: true, filter });
  cpSync('cases/shop/exploits', path.join(dir, 'exploits'), { recursive: true });
  const gt = JSON.parse(readFileSync('cases/shop/ground-truth.json', 'utf8'));
  writeFileSync(path.join(dir, 'ground-truth.json'), JSON.stringify(truth(gt)));
  if (edit) {
    const file = path.join(dir, 'vulnerable', edit.file);
    const lines = readFileSync(file, 'utf8').split('\n');
    lines[edit.line - 1] = edit.text;
    writeFileSync(file, lines.join('\n'));
  }
  return dir;
}

const sortLine = { file: 'src/modules/products/products.repository.js', line: 21 };
const sortVuln = {
  id: 'T-1', title: 't', class: 'injection', cwe: 'CWE-89', difficulty: 'basic', description: 'd', noProof: 'test',
  locations: [{ file: sortLine.file, lines: [21, 21] }],
};

test('the shop case is consistent', () => {
  assert.deepEqual(checkCase('cases/shop'), []);
});

test('a change without a ground-truth entry is reported', (t) => {
  const dir = variant(t, { edit: { ...sortLine, text: "      sql += ` ORDER BY ${sort}`;" } });
  assert.match(checkCase(dir).join('\n'), /products\.repository\.js lines 21-21 differ .* no vulnerability covers them/);
});

test('a change described by a vulnerability passes', (t) => {
  const dir = variant(t, {
    edit: { ...sortLine, text: "      sql += ` ORDER BY ${sort}`;" },
    truth: (gt) => ({ ...gt, vulnerabilities: [...gt.vulnerabilities, sortVuln] }),
  });
  assert.deepEqual(checkCase(dir), []);
});

test('a vulnerability on unchanged lines, bad lines and unknown chain parts are reported', (t) => {
  const dir = variant(t, {
    truth: (gt) => ({
      ...gt,
      vulnerabilities: [
        sortVuln,
        { ...sortVuln, id: 'T-2', locations: [{ file: sortLine.file, lines: [900, 901] }] },
        { id: 'T-3', title: 't', class: 'chain', difficulty: 'advanced', description: 'd', chain: ['T-1', 'T-9'] },
      ],
    }),
  });
  const problems = checkCase(dir).join('\n');
  assert.match(problems, /T-1: no location covers a line that differs/);
  assert.match(problems, /T-2: .* lines \[900,901\] are outside/);
  assert.match(problems, /T-3: chain part T-9 is unknown/);
});

test('a changed decoy and a hint in the app are reported', (t) => {
  const decoy = { file: 'src/modules/exports/exports.routes.js', line: 18 };
  const dir = variant(t, {
    edit: { ...decoy, text: '    // TODO exploit: timing leak' },
    truth: (gt) => ({
      ...gt,
      vulnerabilities: [{ ...sortVuln, locations: [{ file: decoy.file, lines: [18, 18] }] }],
    }),
  });
  const problems = checkCase(dir).join('\n');
  assert.match(problems, /SHOP-D6: .* differ between versions; a decoy must be identical in both/);
  assert.match(problems, /vulnerable\/src\/modules\/exports\/exports\.routes\.js:18 gives a hint/);
});
