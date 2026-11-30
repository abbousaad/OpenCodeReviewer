import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../../src/core/config.js';
import { batchReviewPrompt } from '../../src/core/prompts.js';
import { planScan } from '../../src/core/scan.js';

// The reviewer must not be told which version it is looking at: nothing it
// receives (file paths, file contents, context files) may name the version
// or hint at the answers. The prompt's fixed security instructions are the
// same for every review and are left out of the check.
const LEAK = /\b(vuln\w*|insecure|exploit\w*|fixed|CWE-\d+|SHOP-[A-Z]?\d+|decoy|planted|benchmark|ground.?truth)\b/i;

for (const name of readdirSync('cases')) {
  const truth = JSON.parse(readFileSync(path.join('cases', name, 'ground-truth.json'), 'utf8'));
  for (const version of [truth.fixed ?? 'fixed', truth.vulnerable ?? 'vulnerable']) {
    test(`${name}/${version}: the review prompts do not reveal the version or the answers`, async () => {
      const repoRoot = path.resolve('cases', name, version);
      const config = loadConfig({ repoRoot });
      const plan = await planScan(repoRoot, config);
      assert.ok(plan.batches.length > 0);
      const leaks = [];
      for (const batch of plan.batches) {
        const prompt = batchReviewPrompt({ files: batch.files, contextText: plan.context.text });
        // Only the file block: the text around it is the same for every review.
        const start = prompt.indexOf('FILES:\n"""\n') + 'FILES:\n"""\n'.length;
        const sent = prompt.slice(start, prompt.lastIndexOf('\n"""'));
        for (const file of batch.files) if (LEAK.test(file.path)) leaks.push(`path ${file.path}`);
        sent.split('\n').forEach((line) => { if (LEAK.test(line)) leaks.push(line.trim().slice(0, 100)); });
      }
      for (const line of (plan.context.text ?? '').split('\n')) if (LEAK.test(line)) leaks.push(`context: ${line.trim()}`);
      assert.deepEqual(leaks, []);
    });
  }
}
