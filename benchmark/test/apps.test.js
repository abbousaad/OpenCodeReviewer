import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// Both versions of every case must pass the app's own tests: a planted bug
// keeps the app working, so it cannot be spotted by a failing test.
for (const name of readdirSync('cases')) {
  for (const version of ['fixed', 'vulnerable']) {
    test(`${name}/${version} passes its own tests`, { timeout: 120000 }, () => {
      const run = spawnSync(process.execPath, ['--test'], {
        cwd: path.join('cases', name, version), encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' },
      });
      assert.equal(run.status, 0, run.stdout + run.stderr);
    });
  }
}
