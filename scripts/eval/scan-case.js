// Scan one benchmark version blind: copy it into a fresh temp dir named
// `repo` (so the reviewer never sees the version folder name, the ground
// truth, the exploits, or the sibling version) and run the shared engine.
// See docs/superpowers/specs/2026-11-30-eval-harness-design.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planScan, reviewScan } from '../../src/core/scan.js';

export async function scanCaseVersion(versionDir, { config, signal } = {}) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-eval-'));
  const repo = path.join(parent, 'repo');
  try {
    fs.cpSync(versionDir, repo, { recursive: true });
    const start = Date.now();
    const plan = await planScan(repo, config);
    const report = await reviewScan(plan, { config, signal });
    return { report, timeMs: Date.now() - start };
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
}
