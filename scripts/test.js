import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildBatches } from '../src/core/batcher.js';
import { splitLines } from '../src/core/chunk.js';
import { ConfigError, loadConfig } from '../src/core/config.js';
import { batchDiffs } from '../src/core/diff.js';
import { extractSpecifiers, groupRelatedFiles, localImports, resolveImport } from '../src/core/imports.js';
import { batchReviewPrompt, parseFindings } from '../src/core/prompts.js';
import { applyFindingPolicy, blocksGate, isTestFile } from '../src/core/findings.js';
import { checkFindings } from '../src/core/checker.js';
import { baseReader } from '../src/core/baseFiles.js';
import { maskSecrets } from '../src/core/secrets.js';
import { buildReport, renderMarkdown } from '../src/core/report.js';
import { runUnits } from '../src/core/reviewer.js';
import { matchReport, checkCweClasses } from './eval/match.js';
import { scoreRun, aggregate } from './eval/metrics.js';
import { writeResults, formatTable } from './eval/results.js';
import { demotedFindings, scoreRuns, trimFinding } from './eval/run.js';
import { rescore } from './eval/rescore.js';
import { refineFindings } from '../src/core/refine.js';
import { applySuppressions, headLine, normalizeCode, parseBaseline, parseIgnores, writeBaseline } from '../src/core/suppress.js';
import { deflateRawSync } from 'node:zlib';
import { opencodeBin, runOpenCode } from '../src/core/opencodeClient.js';

// Tests never reach a real OpenCode: a test without a fake gets "not found".
process.env.OPENCODE_BIN = path.join(os.tmpdir(), 'opencode-not-in-tests');

// Dashboards started in a test, stopped before its fixture folder is removed:
// a server still writing there makes the removal fail and keeps the runner alive.
const servers = new WeakMap();

async function stopServers(t) {
  for (const server of servers.get(t) ?? []) {
    if (server.exitCode !== null || server.signalCode !== null) continue;
    server.kill();
    await once(server, 'exit');
  }
}

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'oc-reviewer-'));
  t.after(async () => {
    await stopServers(t);
    rmSync(root, { recursive: true, force: true });
  });
  const bin = path.join(root, 'bin');
  const repo = path.join(root, 'repo');
  mkdirSync(bin);
  mkdirSync(repo);
  writeFileSync(path.join(bin, 'opencode'), `#!/usr/bin/env node
const args = process.argv.slice(2);
const standalone = process.env.MOCK_STANDALONE === '1';
const trace = (event) => process.env.MOCK_TRACE
  && require('node:fs').appendFileSync(process.env.MOCK_TRACE, event + ' ' + Date.now() + '\\n');
if (args[1] === '--help') {
  trace('help');
  console.log(standalone ? '  --standalone   Run with a private server' : 'opencode run [message..]');
  process.exit(0);
}
// OpenCode 2.x keeps a run's usage in its session export, not in step_finish events.
if (args[0] === 'session' && args[1] === 'export') {
  if (process.env.MOCK_REPLY !== 'v2' || args.at(-1) !== 'ses_mock' || args.includes('--standalone') !== standalone) process.exit(1);
  console.log(JSON.stringify({ info: { cost: 0.00025, tokens: {
    input: 200, output: 40, reasoning: 20, cache: { read: 60, write: 10 },
  } } }));
  process.exit(0);
}
const prompt = require('node:fs').readFileSync(0, 'utf8');
if (args.includes('--standalone') !== standalone) process.exit(2);
if (args[args.indexOf('--format') + 1] !== 'json') process.exit(2);
for (const forbidden of (process.env.MOCK_FORBID || '').split(',').filter(Boolean)) {
  if (prompt.includes(forbidden)) process.exit(2);
}
const agent = args[args.indexOf('--agent') + 1];
if (agent === 'check') {
  // The checking pass: MOCK_CHECK is the verdict (default confirmed, so blocking findings stay blocking).
  const text = JSON.stringify({ verdict: process.env.MOCK_CHECK || 'confirmed', line: 1, reason: 'ok' });
  console.log(JSON.stringify({ type: 'text', part: { text } }));
  process.exit(0);
}
// Reviews run as the tool-less "review" agent from opencode.json.
if (agent !== 'review') process.exit(2);
// The prompt must arrive on stdin, never as an argument.
if (args.indexOf('-m') !== args.length - 2) process.exit(2);
const model = args.at(-1);
for (const rule of ['A10:2025', 'API1:2023', 'API10:2023']) {
  if (!prompt.includes(rule)) process.exit(2);
}
for (const expected of (process.env.MOCK_CONTEXT || '').split(',').filter(Boolean)) {
  if (!prompt.includes(expected)) process.exit(2);
}
const reply = process.env.MOCK_REPLY;
if (process.env.MOCK_EXPECT_KEY !== undefined && process.env.DEEPSEEK_API_KEY !== process.env.MOCK_EXPECT_KEY) process.exit(2);
trace('start');
// The first N calls crash (MOCK_FAILS, or 1 for fail-once); later calls answer normally.
const fails = reply === 'fail-once' ? 1 : Number(process.env.MOCK_FAILS || 0);
if (fails) {
  const fs = require('node:fs');
  const calls = fs.existsSync(process.env.MOCK_FAIL_MARKER) ? Number(fs.readFileSync(process.env.MOCK_FAIL_MARKER, 'utf8')) : 0;
  fs.writeFileSync(process.env.MOCK_FAIL_MARKER, String(calls + 1));
  if (calls < fails) process.exit(1);
}
if (process.env.MOCK_DELAY_MS) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.MOCK_DELAY_MS));
}
trace('end');
const emit = (type, part) => console.log(JSON.stringify({ type, sessionID: 'ses_mock', part }));
if (reply !== 'no-usage' && reply !== 'v2') {
  for (const [id, reason] of [['one', 'tool-calls'], ['two', 'stop']]) {
    emit('step_start', {});
    if (reply === 'partial' && id === 'two') continue;
    emit('step_finish', { id, reason, cost: process.env.MOCK_NO_COST ? 0 : 0.000125, tokens: {
      input: 100, output: 20, reasoning: 10, cache: { read: 30, write: 5 },
    } });
  }
}
if (reply === 'failure') process.exit(1);
if (reply === 'malformed' || (reply === 'retry-major' && !prompt.includes('OUTPUT RETRY'))) {
  emit('text', { text: 'unexpected output' });
} else {
  const severity = reply === 'retry-major' ? 'major' : ['major', 'minor'].includes(reply) ? reply : null;
  const message = model + (prompt.includes('OUTSIDE_CONTEXT') ? ' leaked context' : '');
  const text = JSON.stringify({
    findings: process.env.MOCK_FINDINGS ? JSON.parse(process.env.MOCK_FINDINGS)
      : severity ? [{ severity, message, category: 'security' }] : [],
    summary: 'Ownership check unverified in this fixture.',
  });
  emit('text', { text: text.slice(0, 7) });
  emit('text', { text: text.slice(7) });
}
`, { mode: 0o755 });
  const env = { ...process.env, OPENCODE_BIN: path.join(bin, 'opencode'), DATA_DIR: path.join(root, 'data') };
  for (const name of ['REVIEW_PASSWORD', 'DEEPSEEK_API_KEY', 'OC_MODEL', 'SEVERITY_GATE']) delete env[name];
  return { root, repo, env };
}

async function startDashboard(t, env) {
  const server = spawn(process.execPath, ['src/server.js'], {
    env: { HOST: '127.0.0.1', PORT: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  server.stderr.on('data', (data) => { stderr += data; });
  if (!servers.has(t)) {
    servers.set(t, []);
    t.after(() => stopServers(t));
  }
  servers.get(t).push(server);
  // The data directory line comes last in the startup output.
  const started = new Promise((resolve) => server.stdout.on('data', (data) => {
    stdout += data;
    if (stdout.includes('data directory:')) resolve();
  }));
  await Promise.race([
    started,
    once(server, 'exit').then(([code]) => assert.fail(`Dashboard exited with status ${code}: ${stderr}`)),
  ]);
  const base = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base);
  return { base, server, stdout };
}

test('CI checks quoted filenames and fails closed', (t) => {
  const { root, repo, env } = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  const commit = (...args) => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture', ...args);
  git('init', '-q');
  // The rules live on the base: CI reads them from there, not from the change.
  writeFileSync(path.join(repo, 'REVIEW_CONTEXT.md'), 'ARCHITECTURE_RULE');
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'OWNER_ACCESS_RULE');
  git('add', '.');
  commit();
  const filename = 'café.js';
  writeFileSync(path.join(repo, filename), 'export const changed = true;\n');
  git('add', '.');
  commit();

  for (const [reply, gate, status] of [
    ['', 'major', 0],
    ['major', 'major', 1],
    ['failure', 'major', 3],
    ['fail-once', 'major', 0],
    ['malformed', 'major', 3],
    ['retry-major', 'major', 1],
    ['partial', 'major', 0],
    ['no-usage', 'major', 0],
    ['v2', 'major', 0],
    ['critical', 'typo', 2],
  ]) {
    const run = spawnSync(process.execPath, ['src/cli.js', 'ci', repo], {
      env: {
        ...env,
        CI_MERGE_REQUEST_TARGET_BRANCH_NAME: '',
        GITHUB_BASE_REF: 'unavailable-ci-target',
        GITEA_BASE_REF: '',
        BASE_REF: '',
        REVIEW_BASE_REF: 'HEAD^',
        REVIEW_HEAD_REF: 'HEAD',
        REPORT_DIR: repo,
        MOCK_REPLY: reply,
        MOCK_CONTEXT: 'ARCHITECTURE_RULE,OWNER_ACCESS_RULE',
        MOCK_STANDALONE: '0',
        MOCK_FAIL_MARKER: path.join(root, `failed-${reply}`),
        SEVERITY_GATE: gate,
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(run.status, status, run.stderr);
    if (gate === 'typo') {
      assert.match(run.stderr, /Invalid severity gate/);
    } else {
      const report = JSON.parse(readFileSync(path.join(repo, 'review-report.json'), 'utf8'));
      assert.deepEqual(report.meta.changedFiles, [filename]);
      assert.equal(report.errors.length, status === 3 ? 1 : 0);
      assert.equal(report.status, status === 3 ? 'incomplete' : 'complete');
      assert.match(run.stdout, /using context: REVIEW_CONTEXT\.md, BUSINESS_LOGIC\.md/);
      let steps = 2;
      if (reply === 'no-usage') steps = 0;
      if (reply === 'partial') steps = 1;
      // A crashed call is retried once; a malformed reply gets one stricter retry.
      if (['failure', 'malformed', 'retry-major'].includes(reply)) steps = 4;
      assert.equal(report.usage.inputTokens, steps ? steps * 135 : null);
      assert.equal(report.usage.outputTokens, steps ? steps * 30 : null);
      assert.equal(report.usage.totalTokens, steps ? steps * 165 : null);
      assert.equal(report.usage.costUsd, steps ? steps * 0.000125 : null);
      assert.equal(report.usage.partial, ['failure', 'fail-once', 'partial', 'no-usage'].includes(reply));
      if (reply === 'failure') assert.match(report.errors[0].error, /The retry also failed/);
      const markdown = readFileSync(path.join(repo, 'review-report.md'), 'utf8');
      const cost = (steps * 0.000125).toLocaleString('en-US', {
        style: 'currency', currency: 'USD', maximumFractionDigits: 8,
      });
      assert.ok(markdown.includes(steps ? cost : '**Tokens:** Unavailable'));
      if (status === 3) {
        assert.match(markdown, /\*\*Review incomplete\.\*\*/);
        assert.doesNotMatch(markdown, /Found \*\*0\*\*/);
      } else {
        assert.match(markdown, /Ownership check unverified in this fixture/);
      }
      if (reply === 'retry-major') assert.equal(report.counts.major, 1);
    }
  }
});

test('CI reads business rules and settings from the base, not the change', { timeout: 20000 }, (t) => {
  const { root, repo, env } = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  git('init', '-q');
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'OWNER_ACCESS_RULE');
  writeFileSync(path.join(repo, 'app.js'), 'export const a = 1;\n');
  git('add', '.');
  commit();
  // The change rewrites the rule it breaks and tries to exclude its own code.
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'PR_REWRITTEN_RULE');
  writeFileSync(path.join(repo, 'review.config.json'), JSON.stringify({ exclude: ['evil.js'] }));
  writeFileSync(path.join(repo, 'evil.js'), 'export const evil = true;\n');
  git('add', '.');
  commit();

  const ci = (extraEnv, ...args) => spawnSync(process.execPath, ['src/cli.js', 'ci', repo, ...args], {
    env: { ...env, REPORT_DIR: repo, MOCK_STANDALONE: '0', MOCK_REPLY: '', ...extraEnv },
    encoding: 'utf8',
    timeout: 15000,
  });
  const run = ci({ MOCK_CONTEXT: 'OWNER_ACCESS_RULE', MOCK_FORBID: 'PR_REWRITTEN_RULE' }, '--base', 'HEAD^');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /business rules and settings from the base [0-9a-f]{12}/);
  assert.match(run.stderr, /BUSINESS_LOGIC\.md differs from the base; the base version is used/);
  assert.match(run.stderr, /review\.config\.json differs from the base/);
  const report = JSON.parse(readFileSync(path.join(repo, 'review-report.json'), 'utf8'));
  assert.ok(report.meta.changedFiles.includes('evil.js')); // the change's own exclude is ignored

  // A pull request whose target branch was never fetched fails instead of reviewing without rules.
  const unfetched = ci({ GITHUB_BASE_REF: 'not-fetched', REVIEW_BASE_REF: '', CI_MERGE_REQUEST_TARGET_BRANCH_NAME: '', GITEA_BASE_REF: '', BASE_REF: '' });
  assert.equal(unfetched.status, 2, unfetched.stderr);
  assert.match(unfetched.stderr, /Cannot read the business rules and settings from the base not-fetched/);
});

// One critical security finding on app.js at `line`; the checking pass confirms it, so it blocks.
const sqlFinding = (line) => JSON.stringify([{ severity: 'critical', file: 'app.js', line, category: 'security', message: 'SQL injection' }]);

/** A Git repository whose base and head commits are written by `base` and `head` (maps of file → text). */
function suppressionRepo(t, base, head) {
  const { root, repo, env } = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  const commit = (files) => {
    for (const [rel, text] of Object.entries(files)) writeFileSync(path.join(repo, rel), text);
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  };
  git('init', '-q');
  commit(base);
  commit(head);
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  // `line` is the line of the one SQL finding, or the list of findings the model returns.
  const ci = (line, ...args) => {
    const findings = typeof line === 'number' ? sqlFinding(line) : JSON.stringify(line);
    const run = spawnSync(process.execPath, ['src/cli.js', 'ci', repo, '--base', 'HEAD^', ...args], {
      env: { ...env, REPORT_DIR: reports, MOCK_STANDALONE: '0', MOCK_REPLY: '', MOCK_FINDINGS: findings },
      encoding: 'utf8',
      timeout: 15000,
    });
    let report = null;
    try {
      report = JSON.parse(readFileSync(path.join(reports, 'review-report.json'), 'utf8'));
    } catch {
      // No report on a config error.
    }
    return { ...run, report };
  };
  return { root, repo, env, ci };
}

// Review calls the mock made, from its MOCK_TRACE file.
const modelCalls = (tracePath) => {
  try {
    return readFileSync(tracePath, 'utf8').split('\n').filter((l) => l.startsWith('start ')).length;
  } catch {
    return 0;
  }
};

const baselineFor = (code) => JSON.stringify({ version: 1, entries: [{ file: 'app.js', category: 'security', code, reason: 'accepted risk' }] });

test('scan: an inline review-ignore at or above the gate passes the run', { timeout: 20000 }, (t) => {
  const { root, repo, env } = fixture(t);
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  const scan = () => spawnSync(process.execPath, ['src/cli.js', 'scan', repo], {
    env: { ...env, REPORT_DIR: reports, MOCK_STANDALONE: '0', MOCK_REPLY: '', MOCK_FINDINGS: sqlFinding(2) },
    encoding: 'utf8',
    timeout: 15000,
  });
  const report = () => JSON.parse(readFileSync(path.join(reports, 'review-report.json'), 'utf8'));

  writeFileSync(path.join(repo, 'app.js'), '// a note\nquery(sql);\n');
  const blocked = scan();
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.equal(report().suppressedCount, 0);

  writeFileSync(path.join(repo, 'app.js'), '// review-ignore -- fixture\nquery(sql);\n');
  const run = scan();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(report().suppressedCount, 1);
  assert.match(run.stdout, /\[OpenCodeReviewer\] 1 finding\(s\) suppressed/);

  writeFileSync(path.join(repo, '.review-baseline.json'), '{not json');
  const tracePath = path.join(root, 'trace');
  const malformed = spawnSync(process.execPath, ['src/cli.js', 'scan', repo], {
    env: { ...env, REPORT_DIR: reports, MOCK_STANDALONE: '0', MOCK_REPLY: '', MOCK_FINDINGS: sqlFinding(2), MOCK_TRACE: tracePath },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(malformed.status, 2, malformed.stderr);
  assert.match(malformed.stderr, /\[OpenCodeReviewer\] \.review-baseline\.json: not valid JSON/);
  assert.equal(modelCalls(tracePath), 0);
});

test('CI: a review-ignore added by the change is ignored and listed as pending', { timeout: 20000 }, (t) => {
  const { ci } = suppressionRepo(t, { 'app.js': 'query(sql);\n' }, { 'app.js': '// review-ignore -- fixture\nquery(sql);\n' });
  const run = ci(2);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.report.suppressedCount, 0);
  assert.equal(run.report.pendingSuppressions[0].code, 'query(sql);');
  assert.match(run.stderr, /review-ignore on app\.js \(security\) is new in this change; it counts once merged/);
});

test('CI: a review-ignore on the base still applies after the code moved', { timeout: 20000 }, (t) => {
  const { ci } = suppressionRepo(t,
    { 'app.js': '// review-ignore\nquery(sql);\n' },
    { 'app.js': 'const a = 1;\nconst b = 2;\nconst c = 3;\n// review-ignore\nquery(sql);\n' });
  const run = ci(5);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.report.suppressedCount, 1);

  // Without a marker on the base, the same finding blocks.
  const { ci: unmarked } = suppressionRepo(t,
    { 'app.js': 'query(sql);\n' },
    { 'app.js': 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nquery(sql);\n' });
  assert.equal(unmarked(5).status, 1);
});

test('CI: the baseline is read from the base, not the change', { timeout: 20000 }, (t) => {
  const { ci } = suppressionRepo(t,
    { 'app.js': 'query(sql);\n' },
    { 'app.js': 'const a = 1;\nquery(sql);\n', '.review-baseline.json': baselineFor('query(sql);') });
  const added = ci(2);
  assert.equal(added.status, 1, added.stderr);
  assert.equal(added.report.suppressedCount, 0);

  const { ci: onBase } = suppressionRepo(t,
    { 'app.js': 'query(sql);\n', '.review-baseline.json': baselineFor('query(sql);') },
    { 'app.js': 'const a = 1;\nquery(sql);\n' });
  const run = onBase(2);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.report.suppressedCount, 1);
  assert.equal(run.report.findings[0].suppressed.by, 'baseline');
});

test('CI: a new finding near a baselined one is not merged into it and still fails the gate', { timeout: 20000 }, (t) => {
  const { ci } = suppressionRepo(t,
    { 'app.js': 'x;\nquery(sql);\n', '.review-baseline.json': baselineFor('query(sql);') },
    { 'app.js': 'x;\nquery(sql);\ny;\nexec(req.query.cmd);\n' });
  const run = ci([
    { severity: 'critical', file: 'app.js', line: 2, category: 'security', message: 'old accepted SQL injection' },
    { severity: 'critical', file: 'app.js', line: 4, category: 'security', message: 'NEW command injection' },
  ]);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.report.suppressedCount, 1);
  const byLine = Object.fromEntries(run.report.findings.map((f) => [f.line, f]));
  assert.equal(byLine[2].suppressed.by, 'baseline');
  assert.equal(byLine[4].suppressed, undefined);
  assert.equal(byLine[4].message, 'NEW command injection');
});

test('CI reads the flagged line from the head commit, not the working copy', { timeout: 20000 }, (t) => {
  // The working copy shows the baselined line where the head commit has new code.
  const { repo, ci } = suppressionRepo(t,
    { 'app.js': 'x;\nquery(sql);\n', '.review-baseline.json': baselineFor('query(sql);') },
    { 'app.js': 'x;\nexec(req.query.cmd);\n' });
  writeFileSync(path.join(repo, 'app.js'), 'x;\nquery(sql);\n');
  const run = ci(2, '--head', 'HEAD');
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.report.suppressedCount, 0);

  // A marker in the head commit is pending even when the working copy lacks it.
  const { repo: repo2, ci: ci2 } = suppressionRepo(t,
    { 'app.js': 'x;\nquery(sql);\n' },
    { 'app.js': '// review-ignore -- why\nquery(sql);\n' });
  writeFileSync(path.join(repo2, 'app.js'), 'x;\nquery(sql);\n');
  const pending = ci2(2, '--head', 'HEAD');
  assert.equal(pending.status, 1, pending.stderr);
  assert.deepEqual(pending.report.pendingSuppressions, [{ file: 'app.js', category: 'security', code: 'query(sql);', reason: 'why' }]);
});

test('CI: a malformed baseline on the base fails with exit code 2', { timeout: 20000 }, (t) => {
  const { ci } = suppressionRepo(t,
    { 'app.js': 'query(sql);\n', '.review-baseline.json': JSON.stringify({ version: 2, entries: [] }) },
    { 'app.js': 'const a = 1;\nquery(sql);\n' });
  const run = ci(2);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /\[OpenCodeReviewer\] \.review-baseline\.json: "version" must be 1/);
  assert.equal(run.report, null);
});

test('CI: a malformed baseline on the base fails before any model call', { timeout: 20000 }, (t) => {
  const { root, repo, env } = suppressionRepo(t,
    { 'app.js': 'query(sql);\n', '.review-baseline.json': '{not json' },
    { 'app.js': 'const a = 1;\nquery(sql);\n' });
  const tracePath = path.join(root, 'trace');
  const run = spawnSync(process.execPath, ['src/cli.js', 'ci', repo, '--base', 'HEAD^'], {
    env: { ...env, REPORT_DIR: root, MOCK_STANDALONE: '0', MOCK_REPLY: '', MOCK_FINDINGS: sqlFinding(2), MOCK_TRACE: tracePath },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /\.review-baseline\.json: not valid JSON/);
  assert.equal(modelCalls(tracePath), 0);
});

test('CI --diff turns suppressions off and says so', { timeout: 20000 }, (t) => {
  const { root, repo, env } = fixture(t);
  writeFileSync(path.join(repo, 'app.js'), '// review-ignore\nquery(sql);\n');
  const patch = path.join(root, 'change.patch');
  writeFileSync(patch, [
    'diff --git a/app.js b/app.js',
    '--- a/app.js',
    '+++ b/app.js',
    '@@ -1 +1,2 @@',
    '+// review-ignore',
    ' query(sql);',
    '',
  ].join('\n'));
  const run = spawnSync(process.execPath, ['src/cli.js', 'ci', repo, '--diff', patch], {
    env: { ...env, REPORT_DIR: repo, MOCK_STANDALONE: '0', MOCK_REPLY: '', MOCK_FINDINGS: sqlFinding(2) },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(run.status, 1, run.stderr);
  const report = JSON.parse(readFileSync(path.join(repo, 'review-report.json'), 'utf8'));
  assert.equal(report.suppressionsOff, true);
  assert.equal(report.suppressedCount, 0);
  assert.match(readFileSync(path.join(repo, 'review-report.md'), 'utf8'), /Suppressions:\*\* off/);
  assert.match(run.stderr, /suppressions are off/i);
});

test('baseReader reads files at a commit and skips links and paths outside the repository', (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'base-reader-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  git('init', '-q');
  mkdirSync(path.join(repo, 'docs'));
  writeFileSync(path.join(repo, 'docs', 'RULES.md'), 'BASE_TEXT');
  symlinkSync('/etc/hosts', path.join(repo, 'BUSINESS_LOGIC.md'));
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  writeFileSync(path.join(repo, 'docs', 'RULES.md'), 'CHANGED_TEXT');
  const { read } = baseReader(repo, 'HEAD');
  assert.equal(read('docs/RULES.md'), 'BASE_TEXT');
  assert.equal(read('missing.md'), null);
  assert.equal(read('BUSINESS_LOGIC.md'), null);
  assert.equal(read('../outside.md'), null);
  assert.throws(() => baseReader(repo, 'no-such-ref'), /Cannot read the business rules/);
});

test('CI reviews a unified diff without a Git checkout', (t) => {
  const { root, repo, env } = fixture(t);
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'OWNER_ACCESS_RULE');
  const patch = path.join(root, 'change.patch');
  const run = (extraEnv) => spawnSync(process.execPath, ['src/cli.js', 'ci', repo, '--diff', patch], {
    env: {
      ...env,
      GITEA_BASE_REF: 'unavailable-ci-target',
      REVIEW_BASE_REF: 'unavailable-explicit-ref',
      REPORT_DIR: repo,
      MOCK_REPLY: 'major',
      MOCK_CONTEXT: 'OWNER_ACCESS_RULE,+++ not a file header',
      MOCK_STANDALONE: '0',
      SEVERITY_GATE: 'major',
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  writeFileSync(patch, [
    'Index: src/app.js',
    '--- src/app.js\t(revision 1)',
    '+++ src/app.js\t(revision 2)',
    '@@ -1 +1 @@',
    '--- old line',
    '+++ not a file header',
    '--- /dev/null',
    '+++ assets/image.txt',
    '@@ -0,0 +1 @@',
    '+this file is filtered out',
    '',
  ].join('\n'));

  const completed = run();
  assert.equal(completed.status, 1, completed.stderr);
  const report = JSON.parse(readFileSync(path.join(repo, 'review-report.json'), 'utf8'));
  assert.equal(report.meta.kind, 'patch');
  assert.deepEqual(report.meta.changedFiles, ['src/app.js']);
  assert.equal(report.counts.major, 1);

  writeFileSync(patch, '--- src/app.js\n+++ src/app.js\n@@ -1 +1 @@\n-old\n');
  const invalid = run();
  assert.equal(invalid.status, 3, invalid.stderr);
  assert.match(invalid.stderr, /Incomplete unified diff hunk/);

  // A clipped line means unreviewed code: keep the findings but fail closed.
  writeFileSync(patch, `--- src/app.js\n+++ src/app.js\n@@ -1 +1 @@\n-old\n+${'x'.repeat(60000)}\n`);
  const clipped = run({ MOCK_REPLY: '', MOCK_CONTEXT: 'OWNER_ACCESS_RULE' });
  assert.equal(clipped.status, 3, clipped.stderr);
  assert.match(clipped.stderr, /clipped before review in: src\/app\.js/);
  const clippedReport = JSON.parse(readFileSync(path.join(repo, 'review-report.json'), 'utf8'));
  assert.equal(clippedReport.status, 'incomplete');
  assert.deepEqual(clippedReport.meta.truncatedFiles, ['src/app.js']);
  assert.match(clippedReport.errors[0].error, /was clipped/);
});

test('dashboard protects review jobs and uses the model selected for each job', { timeout: 10000 }, async (t) => {
  const { root, repo, env } = fixture(t);
  const outside = path.join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'context.md'), 'OUTSIDE_CONTEXT');
  symlinkSync(outside, path.join(repo, 'escape'));
  symlinkSync(path.join(outside, 'context.md'), path.join(repo, 'REVIEW_CONTEXT.md'));
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'OWNER_ACCESS_RULE');
  writeFileSync(path.join(repo, 'source.js'), 'export const reviewed = true;\n');
  for (let i = 1; i <= 6; i++) {
    writeFileSync(path.join(repo, `extra-${i}.js`), '// Batch fixture\n');
  }

  const { base } = await startDashboard(t, {
    ...env,
    REPO_DIR: repo,
    REVIEW_PASSWORD: 'test-password',
    SEVERITY_GATE: 'major',
    MOCK_REPLY: 'minor',
    MOCK_CONTEXT: 'OWNER_ACCESS_RULE',
    MOCK_STANDALONE: '1',
  });
  const endpoint = base + '/api/review';
  const authorization = 'Basic ' + Buffer.from('ocr-admin:test-password').toString('base64');
  const headers = { authorization };
  const post = (repoRoot, model, severityGate) => fetch(endpoint, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ repoRoot, model, severityGate }),
  });
  assert.equal((await fetch(base + '/healthz')).status, 200);
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await post(outside)).status, 403);
  assert.equal((await post(path.join(repo, 'escape'))).status, 403);
  assert.equal((await post(repo, undefined, 'typo')).status, 400);
  const sendBody = (body) => fetch(endpoint, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body,
  });
  const malformed = await sendBody('{bad');
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'Send a valid JSON body.' });
  const oversized = await sendBody(JSON.stringify({ repoRoot: 'x'.repeat(3 * 1024 * 1024) }));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: 'The request body is too large.' });
  for (const model of ['test/first', 'test/second']) {
    const response = await post(repo, model);
    assert.equal(response.status, 202);
    const { id } = await response.json();
    const stream = await fetch(`${endpoint}/${id}/stream`, { headers });
    assert.equal(stream.status, 200);
    const events = (await stream.text()).trim().split('\n\n')
      .map(message => JSON.parse(message.slice('data: '.length)));
    assert.deepEqual(events.filter(event => event.type === 'context').map(event => event.path), ['BUSINESS_LOGIC.md']);
    const event = events.at(-1);
    assert.equal(event.type, 'complete');
    assert.equal(event.report.model, model);
    assert.equal(event.report.findings[0].message, model);
    assert.equal(event.report.meta.reviewedFiles.length, 7);
    assert.deepEqual(event.report.usage, {
      inputTokens: 540,
      outputTokens: 120,
      costUsd: 0.0005,
      partial: false,
      tokensPartial: false,
      totalTokens: 660,
    });
  }
});

test('oversized files are split into line ranges instead of truncated', async (t) => {
  const { repo } = fixture(t);
  const lines = Array.from({ length: 400 }, (_, i) => `export const v${i} = 'é${i}';\n`);
  writeFileSync(path.join(repo, 'big.js'), lines.join(''));
  writeFileSync(path.join(repo, 'small.js'), 'export const small = 1;\n');
  writeFileSync(path.join(repo, 'minified.js'), 'x'.repeat(5000) + '\nok();\n');

  const config = { include: ['**/*.js'], exclude: [], batch: { maxFiles: 6, maxBytes: 2000 } };
  const { batches, truncated } = await buildBatches(repo, config);
  const parts = batches.flatMap(b => b.files).filter(f => f.path === 'big.js');
  assert.ok(parts.length > 1);
  assert.equal(parts.map(f => f.content).join(''), lines.join(''));
  let next = 1;
  for (const part of parts) {
    assert.ok(Buffer.byteLength(part.content) <= 2000);
    assert.equal(part.startLine, next);
    assert.equal(part.totalLines, 400);
    next = part.endLine + 1;
  }
  assert.equal(next, 401);
  assert.deepEqual(truncated, ['minified.js']);

  const [clipped] = splitLines('€'.repeat(10), 7);
  assert.equal(clipped.text, '€€');
  assert.equal(clipped.truncated, true);
});

test('oversized diffs are split into valid hunks covering every change', (t) => {
  const { repo } = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  const oldLines = Array.from({ length: 600 }, (_, i) => `line ${i}\n`);
  const newLines = oldLines.flatMap((line, i) => {
    if (i % 7 === 0) return [];
    if (i % 5 === 0) return [`changed ${i}\n`, `added ${i}\n`];
    return [line];
  });
  const file = path.join(repo, 'file.txt');
  git('init', '-q');
  writeFileSync(file, oldLines.join(''));
  git('add', 'file.txt');
  writeFileSync(file, newLines.join(''));
  const diffText = git('diff', '-U2', '--', 'file.txt');

  const maxBytes = 1500;
  const units = batchDiffs([{ file: 'file.txt', diffText }], maxBytes);
  assert.ok(units.length > 2);
  const header = diffText.slice(0, diffText.indexOf('\n@@') + 1);
  units.forEach((unit, i) => {
    assert.equal(unit.label, `file.txt (part ${i + 1}/${units.length})`);
    assert.equal(unit.truncated, false);
    assert.ok(unit.diffText.startsWith(header));
    assert.ok(Buffer.byteLength(unit.diffText) <= maxBytes);
  });

  // Reassemble every part's hunks into one patch: git must accept it and reproduce the change.
  const patch = header + units.map(u => u.diffText.slice(header.length)).join('');
  writeFileSync(path.join(repo, 'split.patch'), patch);
  git('checkout', '--', 'file.txt');
  git('apply', '--unidiff-zero', 'split.patch');
  assert.equal(readFileSync(file, 'utf8'), newLines.join(''));

  const long = header + '@@ -1 +1 @@\n-a\n+' + 'b'.repeat(4000) + '\n';
  const [clipped] = batchDiffs([{ file: 'file.txt', diffText: long }], maxBytes);
  assert.equal(clipped.truncated, true);
  assert.ok(Buffer.byteLength(clipped.diffText) <= maxBytes);
});

test('config layers apply in order and the reviewed repo cannot set the gate or model', (t) => {
  const { root, repo } = fixture(t);
  const saved = { OC_MODEL: process.env.OC_MODEL, SEVERITY_GATE: process.env.SEVERITY_GATE };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.OC_MODEL;
  delete process.env.SEVERITY_GATE;

  writeFileSync(path.join(repo, 'review.config.json'), JSON.stringify({
    exclude: ['**/skip/**'],
    batch: { maxFiles: 2 },
    severityGate: 'critical',
    model: 'attacker/model',
    concurrency: 16,
  }));
  const fromRepo = loadConfig({ repoRoot: repo });
  assert.deepEqual(fromRepo.exclude, ['**/skip/**']);
  assert.deepEqual(fromRepo.batch, { maxFiles: 2, maxBytes: 48000 });
  assert.equal(fromRepo.severityGate, 'major');
  assert.equal(fromRepo.model, 'deepseek/deepseek-flash');
  assert.equal(fromRepo.sources.at(-1), realpathSync(path.join(repo, 'review.config.json')));
  assert.equal(fromRepo.warnings.length, 1);
  assert.equal(fromRepo.concurrency, 3);
  assert.match(fromRepo.warnings[0], /ignored severityGate, model, concurrency/);

  const explicit = path.join(root, 'ci.config.json');
  writeFileSync(explicit, JSON.stringify({ severityGate: 'minor', batch: { maxBytes: 1000 } }));
  const withFile = loadConfig({ repoRoot: repo, configPath: explicit });
  assert.equal(withFile.severityGate, 'minor');
  assert.deepEqual(withFile.batch, { maxFiles: 2, maxBytes: 1000 });

  process.env.SEVERITY_GATE = 'info';
  process.env.OC_MODEL = 'env/model';
  const withEnv = loadConfig({ repoRoot: repo, configPath: explicit });
  assert.equal(withEnv.severityGate, 'info');
  assert.equal(withEnv.model, 'env/model');
  const withFlags = loadConfig({
    repoRoot: repo,
    configPath: explicit,
    overrides: { severityGate: 'critical', model: 'flag/model' },
  });
  assert.equal(withFlags.severityGate, 'critical');
  assert.equal(withFlags.model, 'flag/model');
  delete process.env.SEVERITY_GATE;
  delete process.env.OC_MODEL;

  // A repo config symlinked from outside the repo is ignored.
  rmSync(path.join(repo, 'review.config.json'));
  symlinkSync(explicit, path.join(repo, 'review.config.json'));
  assert.equal(loadConfig({ repoRoot: repo }).severityGate, 'major');
  assert.deepEqual(loadConfig({ repoRoot: repo }).batch, { maxFiles: 6, maxBytes: 48000 });

  for (const [content, message] of [
    ['{bad', /is not valid JSON/],
    ['[]', /must contain a JSON object/],
    ['{"exlude": []}', /exlude is not a known key/],
    ['{"batch": {"maxFiles": 0}}', /batch\.maxFiles must be a positive integer/],
    ['{"include": "**/*.js"}', /include must be a list of nonempty strings/],
    ['{"severityGate": "typo"}', /severityGate must be one of/],
    ['{"concurrency": 0}', /concurrency must be an integer from 1 to 16/],
  ]) {
    writeFileSync(explicit, content);
    assert.throws(() => loadConfig({ configPath: explicit }), (err) => err instanceof ConfigError && message.test(err.message));
  }
  assert.throws(() => loadConfig({ configPath: path.join(root, 'missing.json') }), /Could not read config file/);
});

test('CI flags override the environment, and invalid flags or config exit 2', (t) => {
  const { root, repo, env } = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty');
  git('init', '-q');
  commit();
  writeFileSync(path.join(repo, 'changed.js'), 'export const changed = true;\n');
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'OWNER_ACCESS_RULE');
  git('add', '.');
  commit();
  const ci = (args, extraEnv = {}) => spawnSync(process.execPath, ['src/cli.js', 'ci', repo, '--base', 'HEAD^', ...args], {
    env: { ...env, REPORT_DIR: repo, MOCK_STANDALONE: '0', MOCK_REPLY: 'major', SEVERITY_GATE: 'critical', ...extraEnv },
    encoding: 'utf8',
    timeout: 5000,
  });
  const report = () => JSON.parse(readFileSync(path.join(repo, 'review-report.json'), 'utf8'));

  // The environment's critical gate passes a major finding. --gate major fails it.
  assert.equal(ci([]).status, 0);
  const flagged = ci(['--gate', 'major', '--model', 'test/flag']);
  assert.equal(flagged.status, 1, flagged.stderr);
  assert.equal(report().severityGate, 'major');
  assert.equal(report().model, 'test/flag');
  assert.equal(report().findings[0].message, 'test/flag');

  const explicit = path.join(root, 'ci.config.json');
  writeFileSync(explicit, JSON.stringify({ exclude: ['changed.js'] }));
  const excluded = ci(['--config', explicit]);
  assert.equal(excluded.status, 0, excluded.stderr);
  assert.deepEqual(report().meta.changedFiles, []);
  assert.match(excluded.stdout, /config: .*ci\.config\.json/);

  writeFileSync(explicit, '{"batch": {"maxFiles": "six"}}');
  for (const [args, message] of [
    [['--gate', 'typo'], /--gate must be one of/],
    [['--model', 'no-slash'], /--model must be in provider\/model format/],
    [['--config', ''], /require nonempty values/],
    [['--concurrency', '0'], /--concurrency must be an integer from 1 to 16/],
    [['--concurrency', '17'], /--concurrency must be an integer from 1 to 16/],
    [['--concurrency', '2.5'], /--concurrency must be an integer from 1 to 16/],
    [['--config', explicit], /batch\.maxFiles must be a positive integer/],
    [['--config', path.join(root, 'missing.json')], /Could not read config file/],
  ]) {
    const run = ci(args);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, message);
  }
});

test('runUnits keeps at most `concurrency` units in flight and results in order', async () => {
  for (const concurrency of [1, 3]) {
    let active = 0;
    let maxActive = 0;
    const completed = [];
    const units = Array.from({ length: 10 }, (_, i) => ({
      label: `unit ${i}`,
      run: async () => {
        maxActive = Math.max(maxActive, ++active);
        await new Promise((resolve) => setTimeout(resolve, (i * 7) % 20));
        active--;
        if (i === 4) throw new Error('boom');
        return { label: `unit ${i}`, findings: [{ i }], summary: '' };
      },
    }));
    const results = await runUnits(units, {
      concurrency,
      onProgress: (p) => p.phase === 'done' && completed.push(p.completed),
    });
    assert.equal(maxActive, concurrency);
    assert.deepEqual(results.map((r) => r.label), units.map((u) => u.label));
    assert.equal(results[4].error, 'boom');
    assert.equal(results.filter((r) => r.error).length, 1);
    assert.deepEqual(completed, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  }
  assert.deepEqual(await runUnits([], { concurrency: 4 }), []);
});

test('CI reviews diff batches in parallel up to --concurrency', { timeout: 20000 }, (t) => {
  const { root, repo, env } = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty');
  git('init', '-q');
  commit();
  for (let i = 1; i <= 6; i++) writeFileSync(path.join(repo, `file-${i}.js`), `export const value${i} = ${i};\n`);
  git('add', '.');
  commit();
  // Small diff batches put each file in its own unit.
  const explicit = path.join(root, 'ci.config.json');
  writeFileSync(explicit, JSON.stringify({ diff: { maxHunkBytesPerCall: 200 } }));

  for (const concurrency of [1, 3]) {
    const tracePath = path.join(root, `trace-${concurrency}.log`);
    const run = spawnSync(process.execPath, [
      'src/cli.js', 'ci', repo, '--base', 'HEAD^', '--config', explicit, '--concurrency', String(concurrency),
    ], {
      env: { ...env, REPORT_DIR: repo, MOCK_STANDALONE: '0', MOCK_REPLY: 'minor', MOCK_TRACE: tracePath, MOCK_DELAY_MS: '400' },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /6 changed file\(s\) to review in 6 batch\(es\)/);
    assert.match(run.stdout, new RegExp(`concurrency=${concurrency}`));
    assert.match(run.stdout, /\[6\/6 done\]/);

    const events = readFileSync(tracePath, 'utf8').trim().split('\n').map((line) => line.split(' '));
    assert.equal(events.filter(([type]) => type === 'help').length, 1);
    let active = 0;
    let maxActive = 0;
    // On equal timestamps, count an end before a start so overlap is not overstated.
    for (const [type] of events.filter(([type]) => type !== 'help')
      .sort((a, b) => a[1] - b[1] || (a[0] === 'end' ? -1 : 1))) {
      active += type === 'start' ? 1 : -1;
      maxActive = Math.max(maxActive, active);
    }
    assert.equal(maxActive, concurrency);

    const report = JSON.parse(readFileSync(path.join(repo, 'review-report.json'), 'utf8'));
    assert.deepEqual(report.findings.map((f) => f.file), report.findings.map((f) => f.file).toSorted());
    assert.equal(report.findings.length, 6);
  }
});

test('CI --dry-run lists the batches a real run reviews without calling the model', { timeout: 20000 }, (t) => {
  const { root, repo, env } = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty');
  git('init', '-q');
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'OWNER_ACCESS_RULE');
  git('add', '.');
  commit();
  for (let i = 1; i <= 4; i++) writeFileSync(path.join(repo, `file-${i}.js`), `export const value${i} = ${i};\n`);
  writeFileSync(path.join(repo, 'skipped.js'), 'export const skipped = true;\n');
  git('add', '.');
  commit();
  const explicit = path.join(root, 'ci.config.json');
  writeFileSync(explicit, JSON.stringify({ diff: { maxHunkBytesPerCall: 400 }, exclude: ['skipped.js'] }));
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  const tracePath = path.join(root, 'trace.log');
  const ci = (...args) => spawnSync(process.execPath, ['src/cli.js', 'ci', repo, '--base', 'HEAD^', '--config', explicit, ...args], {
    env: { ...env, REPORT_DIR: reports, MOCK_STANDALONE: '0', MOCK_REPLY: '', MOCK_TRACE: tracePath },
    encoding: 'utf8',
    timeout: 15000,
  });

  const dry = ci('--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.throws(() => readFileSync(tracePath), { code: 'ENOENT' });
  assert.deepEqual(readdirSync(reports), []);
  assert.match(dry.stdout, /dry run: no model calls, no report files/);
  assert.match(dry.stdout, /using context: BUSINESS_LOGIC\.md/);
  assert.doesNotMatch(dry.stdout, /skipped\.js/);
  const planned = [...dry.stdout.matchAll(/batch \d+\/\d+: (.+) — \d+ file\(s\), [\d.]+ KB diff, ~([\d,]+) input tokens/g)];
  assert.ok(planned.length > 1);
  const listed = [...dry.stdout.matchAll(/^ {4}(\S+)$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(listed, ['file-1.js', 'file-2.js', 'file-3.js', 'file-4.js']);
  const total = Number(dry.stdout.match(/total: ~([\d,]+) estimated input tokens/)[1].replaceAll(',', ''));
  assert.equal(total, planned.reduce((sum, m) => sum + Number(m[2].replaceAll(',', '')), 0));

  const real = ci();
  assert.equal(real.status, 0, real.stderr);
  const reviewed = [...real.stdout.matchAll(/\[\d+\/\d+ done\] (.+) — /g)].map((m) => m[1]).sort();
  assert.deepEqual(reviewed, planned.map((m) => m[1]).sort());
});

test('a retried batch goes through the finding policy and cannot flip the gate', { timeout: 20000 }, async (t) => {
  const fails = path.join(os.tmpdir(), `ocr-fails-pol-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(fails, { force: true }));
  const style = JSON.stringify([{ severity: 'major', category: 'style', message: 'naming' }]);
  const c = await dashboardClient(t, { MOCK_FINDINGS: style, MOCK_FAILS: '2', MOCK_FAIL_MARKER: fails });
  writeFileSync(path.join(c.repo, 'second.js'), 'export const second = true;\n');
  assert.equal((await c.call('PUT', '/api/settings', { settings: { batch: { maxFiles: 1 }, concurrency: 1 } })).status, 200);
  const { data: started } = await c.call('POST', '/api/review', { repoRoot: c.repo });
  const first = await c.waitFor(started.id, ['completed']);
  assert.equal(first.report.errors.length, 1);
  assert.equal(first.gateFailed, false);
  assert.equal((await c.call('POST', `/api/review/${started.id}/retry`)).status, 202);
  const done = await c.waitFor(started.id, ['completed']);
  assert.equal(done.report.totalFindings, 2);
  assert.equal(done.gateFailed, false);
  assert.equal(done.report.leadCount, 2);
});

test('dashboard runs apply suppressions and fail on a malformed baseline', { timeout: 20000 }, async (t) => {
  const tracePath = path.join(os.tmpdir(), `ocr-trace-sup-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(tracePath, { force: true }));
  const c = await dashboardClient(t, { MOCK_REPLY: '', MOCK_FINDINGS: sqlFinding(2), MOCK_TRACE: tracePath });
  writeFileSync(path.join(c.repo, 'app.js'), '// review-ignore -- fixture\nquery(sql);\n');
  const { data: started } = await c.call('POST', '/api/review', { repoRoot: c.repo });
  const done = await c.waitFor(started.id, ['completed']);
  assert.equal(done.report.suppressedCount, 1);
  assert.equal(done.gateFailed, false);

  writeFileSync(path.join(c.repo, '.review-baseline.json'), '{not json');
  const calls = modelCalls(c.env.MOCK_TRACE);
  const { data: bad } = await c.call('POST', '/api/review', { repoRoot: c.repo });
  const failed = await c.waitFor(bad.id, ['error']);
  assert.match(failed.error, /\.review-baseline\.json: not valid JSON/);
  assert.equal(modelCalls(c.env.MOCK_TRACE), calls);
});

test('a retry re-applies suppressions to the earlier findings', { timeout: 20000 }, async (t) => {
  const fails = path.join(os.tmpdir(), `ocr-fails-sup-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(fails, { force: true }));
  const c = await dashboardClient(t, { MOCK_REPLY: '', MOCK_FINDINGS: sqlFinding(2), MOCK_FAILS: '2', MOCK_FAIL_MARKER: fails });
  writeFileSync(path.join(c.repo, 'app.js'), '// review-ignore -- fixture\nquery(sql);\n');
  assert.equal((await c.call('PUT', '/api/settings', { settings: { batch: { maxFiles: 1 }, concurrency: 1 } })).status, 200);
  const { data: started } = await c.call('POST', '/api/review', { repoRoot: c.repo });
  const first = await c.waitFor(started.id, ['completed']);
  assert.equal(first.report.errors.length, 1);
  assert.equal(first.report.suppressedCount, 1);

  // The marker is removed before the retry, so the earlier finding blocks again.
  writeFileSync(path.join(c.repo, 'app.js'), '// a note here\nquery(sql);\n');
  assert.equal((await c.call('POST', `/api/review/${started.id}/retry`)).status, 202);
  const done = await c.waitFor(started.id, ['completed']);
  assert.equal(done.report.errors.length, 0);
  assert.equal(done.report.suppressedCount, 0);
  assert.ok(done.report.findings.every((f) => !f.suppressed));
  assert.equal(done.gateFailed, true);
});

test('scan keeps findings on a split file blocking instead of checking one chunk', { timeout: 30000 }, (t) => {
  const { root, repo, env } = fixture(t);
  writeFileSync(path.join(repo, 'big.js'), Array.from({ length: 200 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n');
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  const small = path.join(root, 'small.json');
  writeFileSync(small, JSON.stringify({ batch: { maxFiles: 1, maxBytes: 1000 } }));
  const run = spawnSync(process.execPath, ['src/cli.js', 'scan', repo, '--config', small], {
    env: {
      ...env, REPORT_DIR: reports, MOCK_STANDALONE: '0', MOCK_CHECK: 'unconfirmed',
      MOCK_FINDINGS: JSON.stringify([{ severity: 'major', file: 'big.js', line: 1, category: 'security', message: 'real' }]),
    },
    encoding: 'utf8',
    timeout: 20000,
  });
  const report = JSON.parse(readFileSync(path.join(reports, 'review-report.json'), 'utf8'));
  assert.ok(report.meta.reviewedFiles.length === 1 && report.totalFindings >= 1, run.stderr);
  assert.equal(report.gateFailed, true);
  assert.equal(report.leadCount, 0);
});

test('maskSecrets replaces secret values on their own lines and leaves ordinary strings', () => {
  const ghToken = `ghp_${'a'.repeat(36)}`;
  const cases = [
    ["const k = 'AKIAIOSFODNN7EXAMPLE';", "const k = '[REDACTED aws-access-key]';"],
    [`token: '${ghToken}'`, "token: '[REDACTED github-token]'"],
    [`key = 'sk_live_${'b'.repeat(24)}'`, "key = '[REDACTED stripe-key]'"],
    [`apiKey: 'sk-${'c'.repeat(32)}'`, "apiKey: '[REDACTED api-key]'"],
    [`const g = 'AIza${'d'.repeat(35)}';`, "const g = '[REDACTED google-api-key]';"],
    ['auth = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N"', 'auth = "[REDACTED jwt]"'],
    ["db = 'postgres://app:hunter2pass@db:5432/x'", "db = 'postgres://app:[REDACTED url-password]@db:5432/x'"],
    ["jwtSecret: 'Sup3rS3cretValue',", "jwtSecret: '[REDACTED secret]',"],
    ['"client_secret": "abcdefghijklmnopqrst"', '"client_secret": "[REDACTED secret]"'],
    ['+DB_PASSWORD=s3cr3t-value-123', '+DB_PASSWORD=[REDACTED secret]'],
    ['export API_TOKEN=Abc123456789', 'export API_TOKEN=[REDACTED secret]'],
    // Ordinary strings stay readable.
    ["passwordHash: 'password_hash',", "passwordHash: 'password_hash',"],
    ["const tokenHeader = 'Authorization';", "const tokenHeader = 'Authorization';"],
    ['API_TOKEN=changeme', 'API_TOKEN=changeme'],
    ['const password = process.env.DB_PASSWORD;', 'const password = process.env.DB_PASSWORD;'],
    ['  usage.outputTokens = output.reduce((sum, count) => sum + count, 0);', '  usage.outputTokens = output.reduce((sum, count) => sum + count, 0);'],
    ['-e DEEPSEEK_API_KEY="$DEEPSEEK_API_KEY"', '-e DEEPSEEK_API_KEY="$DEEPSEEK_API_KEY"'],
    ['token: "<your-token-here>"', 'token: "<your-token-here>"'],
  ];
  for (const [input, expected] of cases) assert.equal(maskSecrets(input).text, expected, input);
  const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\nabc\n-----END RSA PRIVATE KEY-----\nconst after = 1;';
  const masked = maskSecrets(key);
  assert.equal(masked.text, '[REDACTED private-key]\n\n\n\nconst after = 1;'); // same line count
  assert.equal(masked.count, 1);
  assert.equal(maskSecrets(`a = 'AKIAIOSFODNN7EXAMPLE'; b = '${ghToken}'`).count, 2);
});

test('maskSecrets masks short, unquoted and property-style secret values', () => {
  const cases = [
    ["const password = 'hunter2';", "const password = '[REDACTED secret]';"],
    ['spring.datasource.password=S3cretPass1', 'spring.datasource.password=[REDACTED secret]'],
    ['db_password=S3cretPass1', 'db_password=[REDACTED secret]'],
    ['  password: S3cretPass1', '  password: [REDACTED secret]'],
    ['DB_PASSWORD=abc12345#tail99', 'DB_PASSWORD=[REDACTED secret]'],
    ['DB_PASSWORD=p4ss#word123 # staging', 'DB_PASSWORD=[REDACTED secret] # staging'],
    // References and code stay readable.
    ['  token: req.headers.authorization,', '  token: req.headers.authorization,'],
    ['password = get_password()', 'password = get_password()'],
    ['  password: ${DB_PASSWORD}', '  password: ${DB_PASSWORD}'],
  ];
  for (const [input, expected] of cases) assert.equal(maskSecrets(input).text, expected, input);
});

test('maskSecrets runs in linear time on long runs of name characters', () => {
  for (const input of ['a' + '.tokenx'.repeat(4000), 'A'.repeat(28000), 'x-password'.repeat(3000)]) {
    const start = performance.now();
    maskSecrets(input);
    assert.ok(performance.now() - start < 100, `${input.slice(0, 20)}… took too long`);
  }
});

test('maskSecrets leaves code between private key markers in string literals', () => {
  const code = [
    "const BEGIN = '-----BEGIN RSA PRIVATE KEY-----';",
    'export function parse(pem) {',
    '  return pem.split(BEGIN)[1];',
    '}',
    "const END = '-----END RSA PRIVATE KEY-----';",
  ].join('\n');
  assert.deepEqual(maskSecrets(code), { text: code, count: 0 });
});

test('maskSecrets keeps diff markers on the lines of a masked private key', () => {
  const diff = '+-----BEGIN RSA PRIVATE KEY-----\n+MIIEpAIBAAKCAQEA\n+-----END RSA PRIVATE KEY-----\n+const after = 1;';
  assert.equal(maskSecrets(diff).text, '+[REDACTED private-key]\n+\n+\n+const after = 1;');
});

test('secrets in code and business rules never reach the model, and the report counts them', { timeout: 30000 }, (t) => {
  const { root, repo, env } = fixture(t);
  writeFileSync(path.join(repo, 'app.js'), "export const awsKey = 'AKIAIOSFODNN7EXAMPLE';\nexport const ok = true;\n");
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'OWNER_ACCESS_RULE\nStaging login: postgres://admin:Staging2024pw@db/x\n');
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  const run = spawnSync(process.execPath, ['src/cli.js', 'scan', repo], {
    env: {
      ...env,
      REPORT_DIR: reports,
      MOCK_STANDALONE: '0',
      MOCK_CONTEXT: 'OWNER_ACCESS_RULE,[REDACTED aws-access-key],[REDACTED url-password]',
      MOCK_FORBID: 'AKIAIOSFODNN7EXAMPLE,Staging2024pw',
      // A blocking finding sends the file to the checker too, which must also see it masked.
      MOCK_FINDINGS: JSON.stringify([{ severity: 'major', file: 'app.js', line: 1, category: 'security', message: 'hardcoded AWS key' }]),
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(run.status, 1, run.stderr); // the hardcoded key is still reported
  const report = JSON.parse(readFileSync(path.join(reports, 'review-report.json'), 'utf8'));
  assert.equal(report.errors.length, 0);
  assert.equal(report.secretsMasked, 2);
  assert.equal(report.findings[0].status, 'confirmed'); // the checker ran on the masked file
  assert.match(readFileSync(path.join(reports, 'review-report.md'), 'utf8'), /\*\*Secrets masked:\*\* 2 value\(s\)/);
  // The checker's evidence snippet is masked too, so the report never holds the key.
  assert.match(report.findings[0].evidence.snippet, /\[REDACTED aws-access-key\]/);
  assert.doesNotMatch(readFileSync(path.join(reports, 'review-report.json'), 'utf8'), /AKIAIOSFODNN7EXAMPLE/);
});

test('a secret in the business rules is counted once, however many batches run', { timeout: 30000 }, (t) => {
  const { root, repo, env } = fixture(t);
  writeFileSync(path.join(repo, 'review.config.json'), JSON.stringify({ batch: { maxFiles: 1 } }));
  writeFileSync(path.join(repo, 'a.js'), 'export const a = 1;\n');
  writeFileSync(path.join(repo, 'b.js'), 'export const b = 2;\n');
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'Staging login: postgres://admin:Staging2024pw@db/x\n');
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  const run = spawnSync(process.execPath, ['src/cli.js', 'scan', repo], {
    env: { ...env, REPORT_DIR: reports, MOCK_STANDALONE: '0' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(readFileSync(path.join(reports, 'review-report.json'), 'utf8'));
  assert.equal(report.summaries.length, 2);
  assert.equal(report.secretsMasked, 1);
});

test('a failed batch adds nothing to the masked count, so a rerun does not count it twice', { timeout: 30000 }, (t) => {
  const { root, repo, env } = fixture(t);
  const fails = path.join(root, 'fails');
  writeFileSync(path.join(repo, 'app.js'), "export const awsKey = 'AKIAIOSFODNN7EXAMPLE';\n");
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  const run = spawnSync(process.execPath, ['src/cli.js', 'scan', repo], {
    env: { ...env, REPORT_DIR: reports, MOCK_STANDALONE: '0', MOCK_FAILS: '2', MOCK_FAIL_MARKER: fails },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(run.status, 3, run.stderr);
  const report = JSON.parse(readFileSync(path.join(reports, 'review-report.json'), 'utf8'));
  assert.equal(report.errors.length, 1);
  assert.equal(report.secretsMasked, 0);
});

test('scan demotes style findings and unconfirmed security findings to leads', { timeout: 30000 }, (t) => {
  const { root, repo, env } = fixture(t);
  writeFileSync(path.join(repo, 'app.js'), 'export const app = true;\n');
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  const run = spawnSync(process.execPath, ['src/cli.js', 'scan', repo], {
    env: {
      ...env,
      REPORT_DIR: reports,
      MOCK_STANDALONE: '0',
      MOCK_CHECK: 'unconfirmed',
      MOCK_FINDINGS: JSON.stringify([
        { severity: 'major', file: 'app.js', line: 1, category: 'security', message: 'auth missing' },
        { severity: 'major', file: 'app.js', line: 40, category: 'style', message: 'naming' },
      ]),
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(readFileSync(path.join(reports, 'review-report.json'), 'utf8'));
  assert.equal(report.gateFailed, false);
  assert.ok(report.leadCount >= 2);
  assert.equal(report.findings.find((f) => f.category === 'security').status, 'not_reproduced');
  assert.equal(report.findings.find((f) => f.category === 'style').status, 'lead'); // category, not status, keeps it off the gate
});

test('scan reviews the whole repository like a dashboard run, with --path and --dry-run', { timeout: 30000 }, async (t) => {
  const { root, repo, env } = fixture(t);
  mkdirSync(path.join(repo, 'api'));
  writeFileSync(path.join(repo, 'app.js'), 'export const app = true;\n');
  writeFileSync(path.join(repo, 'api', 'routes.js'), 'export const routes = [];\n');
  writeFileSync(path.join(repo, 'api', 'auth.js'), 'export const auth = () => true;\n');
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'OWNER_ACCESS_RULE');
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  const tracePath = path.join(root, 'trace.log');
  const scan = (reply, ...args) => spawnSync(process.execPath, ['src/cli.js', 'scan', repo, ...args], {
    env: {
      ...env,
      REPORT_DIR: reports,
      MOCK_REPLY: reply,
      MOCK_CONTEXT: 'OWNER_ACCESS_RULE',
      MOCK_STANDALONE: '0',
      MOCK_TRACE: tracePath,
      MOCK_FAIL_MARKER: path.join(root, `failed-${reply}`),
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  const readReport = () => JSON.parse(readFileSync(path.join(reports, 'review-report.json'), 'utf8'));

  // Usage errors exit 2 before any model call.
  for (const args of [['--path', '../'], ['--path', 'missing'], ['--path', 'app.js'], ['--base', 'HEAD'], ['--diff', 'x.patch']]) {
    assert.equal(scan('', ...args).status, 2, args.join(' '));
  }
  const ciWithPath = spawnSync(process.execPath, ['src/cli.js', 'ci', repo, '--path', 'api'], { env, encoding: 'utf8' });
  assert.equal(ciWithPath.status, 2);

  const dry = scan('', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.throws(() => readFileSync(tracePath), { code: 'ENOENT' });
  assert.deepEqual(readdirSync(reports), []);
  assert.match(dry.stdout, /3 file\(s\) to review in 1 batch\(es\)/);
  assert.match(dry.stdout, /batch 1\/1: .+ — 3 file\(s\), [\d.]+ KB source, ~[\d,]+ input tokens/);
  const listed = [...dry.stdout.matchAll(/^ {4}(\S+)$/gm)].map((m) => m[1]);
  assert.deepEqual(listed.slice().sort(), ['api/auth.js', 'api/routes.js', 'app.js']);

  for (const [reply, status] of [['', 0], ['major', 1], ['failure', 3]]) {
    const run = scan(reply);
    assert.equal(run.status, status, `${reply}: ${run.stderr}`);
    const report = readReport();
    assert.equal(report.mode, 'standalone');
    assert.deepEqual(report.meta.reviewedFiles.slice().sort(), ['api/auth.js', 'api/routes.js', 'app.js']);
    assert.equal(report.status, status === 3 ? 'incomplete' : 'complete');
  }

  const scoped = scan('minor', '--path', 'api/');
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.match(scoped.stdout, /2 file\(s\) in api\/ to review/);
  const scopedReport = readReport();
  assert.deepEqual(scopedReport.meta.reviewedFiles.slice().sort(), ['api/auth.js', 'api/routes.js']);
  assert.match(scopedReport.meta.description, /\(api\/ only\)$/);

  // The same repository reviewed by the dashboard gives the same report.
  const cli = scan('minor');
  assert.equal(cli.status, 0, cli.stderr);
  const fromCli = readReport();
  const { base } = await startDashboard(t, {
    ...env,
    REPO_DIR: repo,
    REVIEW_PASSWORD: 'test-password',
    MOCK_REPLY: 'minor',
    MOCK_CONTEXT: 'OWNER_ACCESS_RULE',
    MOCK_STANDALONE: '1',
  });
  const headers = { authorization: 'Basic ' + Buffer.from('ocr-admin:test-password').toString('base64') };
  const started = await fetch(base + '/api/review', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ repoRoot: repo }),
  });
  assert.equal(started.status, 202);
  const { id } = await started.json();
  const events = (await (await fetch(`${base}/api/review/${id}/stream`, { headers })).text()).trim().split('\n\n')
    .map((message) => JSON.parse(message.slice('data: '.length)));
  const fromDashboard = events.at(-1).report;
  // The dashboard resolves symlinks in the repository path (/var → /private/var on macOS).
  assert.equal(fromCli.meta.description, `Full review of ${repo}`);
  assert.equal(fromDashboard.meta.description, `Full review of ${realpathSync(repo)}`);
  const comparable = ({ generatedAt, meta: { description, ...meta }, ...report }) => ({ ...report, meta });
  assert.deepEqual(comparable(fromCli), comparable(fromDashboard));
});

test('dashboard requires a new password before the default login can do anything', { timeout: 20000 }, async (t) => {
  const { repo, env } = fixture(t);
  const dashboardEnv = { ...env, REPO_DIR: repo };
  let { base, server, stdout } = await startDashboard(t, dashboardEnv);
  const json = { 'content-type': 'application/json' };
  const login = (password, headers = {}) => fetch(base + '/api/auth/login', {
    method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify({ username: 'ocr-admin', password }),
  });
  const cookieOf = (res) => res.headers.get('set-cookie').split(';')[0];

  assert.match(stdout, /Sign in as ocr-admin \/ ocr-admin/);
  assert.equal((await fetch(base + '/api/review')).status, 401);
  const page = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/login.html');
  assert.equal((await fetch(base + '/login.html')).status, 200);
  // The sign-in page loads the theme script before anyone is signed in.
  assert.equal((await fetch(base + '/theme.js')).status, 200);
  assert.match((await fetch(base + '/login.html')).headers.get('content-security-policy'), /default-src 'self'/);

  // DNS rebinding pages use their own hostname; cross-origin and non-JSON posts are refused.
  // fetch() drops a custom Host header, so send this one with node:http.
  const rebound = await new Promise((resolve, reject) => {
    http.get(base + '/login.html', { headers: { host: 'evil.example:80' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(rebound, 403);
  assert.equal((await login('ocr-admin', { origin: 'http://evil.example' })).status, 403);
  const form = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'username=ocr-admin',
  });
  assert.equal(form.status, 415);

  const first = await login('ocr-admin');
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { mustChangePassword: true, passwordFromEnv: false });
  const setCookie = first.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = cookieOf(first);
  const blocked = await fetch(base + '/api/review', { headers: { cookie } });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).mustChangePassword, true);
  const basicDefault = 'Basic ' + Buffer.from('ocr-admin:ocr-admin').toString('base64');
  assert.equal((await fetch(base + '/api/review', { headers: { authorization: basicDefault } })).status, 403);

  const change = (currentPassword, newPassword) => fetch(base + '/api/auth/password', {
    method: 'POST', headers: { ...json, cookie }, body: JSON.stringify({ currentPassword, newPassword }),
  });
  assert.equal((await change('ocr-admin', 'too-short')).status, 400);
  assert.equal((await change('wrong', 'a-new-long-password')).status, 400);
  assert.equal((await change('ocr-admin', 'ocr-admin')).status, 400);
  const changed = await change('ocr-admin', 'a-new-long-password');
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).mustChangePassword, false);
  assert.equal((await fetch(base + '/api/review', { headers: { cookie } })).status, 200);
  assert.equal((await fetch(base + '/', { headers: { cookie } })).status, 200);
  const saved = JSON.parse(readFileSync(path.join(env.DATA_DIR, 'auth.json'), 'utf8'));
  assert.equal(saved.username, 'ocr-admin');
  assert.ok(!JSON.stringify(saved).includes('a-new-long-password'));
  if (process.platform !== 'win32') {
    assert.equal(statSync(path.join(env.DATA_DIR, 'auth.json')).mode & 0o777, 0o600);
  }

  const logout = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { ...json, cookie }, body: '{}' });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(base + '/api/review', { headers: { cookie } })).status, 401);

  // The new password survives a restart, and the default no longer works.
  server.kill();
  await once(server, 'exit');
  ({ base, server, stdout } = await startDashboard(t, dashboardEnv));
  assert.doesNotMatch(stdout, /Sign in as ocr-admin/);
  assert.equal((await login('ocr-admin')).status, 401);
  const again = await login('a-new-long-password');
  assert.equal(again.status, 200);
  assert.equal((await again.json()).mustChangePassword, false);
  const basic = 'Basic ' + Buffer.from('ocr-admin:a-new-long-password').toString('base64');
  assert.equal((await fetch(base + '/api/review', { headers: { authorization: basic } })).status, 200);

  // Five failures lock the address out, even for the right password.
  for (let i = 0; i < 4; i++) assert.equal((await login('wrong-password')).status, 401);
  const locked = await login('wrong-password');
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('retry-after')) > 0);
  assert.equal((await login('a-new-long-password')).status, 429);
});

test('REVIEW_PASSWORD replaces the default login and cannot be changed in the dashboard', { timeout: 10000 }, async (t) => {
  const { repo, env } = fixture(t);
  const { base, stdout } = await startDashboard(t, { ...env, REPO_DIR: repo, REVIEW_PASSWORD: 'from-the-environment' });
  assert.doesNotMatch(stdout, /Sign in as ocr-admin/);
  const json = { 'content-type': 'application/json' };
  assert.equal((await fetch(base + '/api/auth/login', {
    method: 'POST', headers: json, body: JSON.stringify({ username: 'ocr-admin', password: 'ocr-admin' }),
  })).status, 401);
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: json, body: JSON.stringify({ username: 'ocr-admin', password: 'from-the-environment' }),
  });
  assert.deepEqual(await res.json(), { mustChangePassword: false, passwordFromEnv: true });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const change = await fetch(base + '/api/auth/password', {
    method: 'POST',
    headers: { ...json, cookie },
    body: JSON.stringify({ currentPassword: 'from-the-environment', newPassword: 'another-long-password' }),
  });
  assert.equal(change.status, 409);
  assert.throws(() => readFileSync(path.join(env.DATA_DIR, 'auth.json')), { code: 'ENOENT' });
});

test('dashboard settings are validated, saved, applied to runs and never echo secrets', { timeout: 20000 }, async (t) => {
  const { repo, env } = fixture(t);
  writeFileSync(path.join(repo, 'source.js'), 'export const reviewed = true;\n');
  writeFileSync(path.join(repo, 'BUSINESS_LOGIC.md'), 'OWNER_ACCESS_RULE');
  const secret = 'sk-test-secret-value';
  const dashboardEnv = {
    ...env, REPO_DIR: repo, REVIEW_PASSWORD: 'test-password', MOCK_REPLY: 'minor', MOCK_STANDALONE: '1', MOCK_EXPECT_KEY: secret,
  };
  let { base, server } = await startDashboard(t, dashboardEnv);
  const headers = {
    authorization: 'Basic ' + Buffer.from('ocr-admin:test-password').toString('base64'),
    'content-type': 'application/json',
  };
  const bodies = [];
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) });
    const text = await res.text();
    bodies.push(text);
    return { status: res.status, data: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text };
  };

  const initial = await call('GET', '/api/settings');
  assert.equal(initial.status, 200);
  assert.equal(initial.data.settings.model, 'deepseek/deepseek-flash');
  assert.equal(initial.data.settings.concurrency, 3);
  assert.deepEqual(initial.data.locked, {});
  assert.deepEqual(initial.data.secrets.deepseekApiKey, { label: 'DeepSeek API key', set: false, fromEnv: false });
  assert.ok(initial.data.models.some((m) => m.id === 'deepseek/deepseek-v4-pro'));

  const invalid = await call('PUT', '/api/settings', {
    settings: { concurrency: 40, batch: { maxFiles: 0 }, include: 'src/**', bogus: 1, model: 'no-slash' },
    secrets: { deepseekApiKey: 'has spaces', other: 'x' },
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(Object.keys(invalid.data.fields).sort(), [
    'batch.maxFiles', 'bogus', 'concurrency', 'include', 'model', 'secrets.deepseekApiKey', 'secrets.other',
  ]);
  assert.throws(() => readFileSync(path.join(env.DATA_DIR, 'settings.json')), { code: 'ENOENT' });

  const saved = await call('PUT', '/api/settings', {
    settings: { model: 'test/saved', concurrency: 2, batch: { maxFiles: 1 }, exclude: ['**/skip/**'] },
    secrets: { deepseekApiKey: secret, githubToken: 'ghp_example' },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.settings.model, 'test/saved');
  assert.deepEqual(saved.data.settings.batch, { maxFiles: 1, maxBytes: 48000 });
  assert.equal(saved.data.secrets.deepseekApiKey.set, true);
  assert.equal(saved.data.secrets.githubToken.set, true);
  if (process.platform !== 'win32') {
    assert.equal(statSync(path.join(env.DATA_DIR, 'secrets.json')).mode & 0o777, 0o600);
  }
  assert.equal((await call('GET', '/api/config')).data.model, 'test/saved');

  // A run uses the saved model and batch size, and OpenCode receives the saved key.
  mkdirSync(path.join(repo, 'skip'));
  writeFileSync(path.join(repo, 'skip', 'ignored.js'), 'export const ignored = true;\n');
  writeFileSync(path.join(repo, 'second.js'), 'export const second = true;\n');
  const started = await call('POST', '/api/review', { repoRoot: repo });
  assert.equal(started.status, 202);
  const stream = await fetch(`${base}/api/review/${started.data.id}/stream`, { headers });
  const events = (await stream.text()).trim().split('\n\n').map((m) => JSON.parse(m.slice('data: '.length)));
  const done = events.at(-1);
  assert.equal(done.type, 'complete');
  assert.deepEqual(done.report.errors, []);
  assert.equal(done.report.model, 'test/saved');
  assert.deepEqual(done.report.meta.reviewedFiles.sort(), ['second.js', 'source.js']);
  assert.equal(events.filter((e) => e.type === 'batch-done').length, 2);

  // Settings survive a restart; null resets a key and clears a secret.
  server.kill();
  await once(server, 'exit');
  ({ base, server } = await startDashboard(t, dashboardEnv));
  assert.equal((await call('GET', '/api/settings')).data.settings.model, 'test/saved');
  const reset = await call('PUT', '/api/settings', { settings: { model: null }, secrets: { githubToken: null } });
  assert.equal(reset.data.settings.model, 'deepseek/deepseek-flash');
  assert.equal(reset.data.secrets.githubToken.set, false);
  assert.equal(reset.data.secrets.deepseekApiKey.set, true);

  for (const body of bodies) {
    assert.ok(!body.includes(secret) && !body.includes('ghp_example'), 'a response contained a secret');
  }
});

test('environment variables lock the matching settings', { timeout: 10000 }, async (t) => {
  const { repo, env } = fixture(t);
  const { base } = await startDashboard(t, {
    ...env, REPO_DIR: repo, REVIEW_PASSWORD: 'test-password', OC_MODEL: 'env/model', DEEPSEEK_API_KEY: 'from-env',
  });
  const headers = {
    authorization: 'Basic ' + Buffer.from('ocr-admin:test-password').toString('base64'),
    'content-type': 'application/json',
  };
  const view = await (await fetch(base + '/api/settings', { headers })).json();
  assert.deepEqual(view.locked, { model: 'OC_MODEL' });
  assert.equal(view.settings.model, 'env/model');
  assert.deepEqual(view.secrets.deepseekApiKey, { label: 'DeepSeek API key', set: true, fromEnv: true });
  const res = await fetch(base + '/api/settings', {
    method: 'PUT', headers, body: JSON.stringify({ settings: { model: 'test/other' }, secrets: { deepseekApiKey: 'x' } }),
  });
  assert.equal(res.status, 400);
  const { fields } = await res.json();
  assert.deepEqual(fields, { model: 'is set by OC_MODEL', 'secrets.deepseekApiKey': 'is set by DEEPSEEK_API_KEY' });
});

test('saved settings sit between the bundled file and the reviewed repo file', (t) => {
  const { repo } = fixture(t);
  const saved = { OC_MODEL: process.env.OC_MODEL, SEVERITY_GATE: process.env.SEVERITY_GATE };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.OC_MODEL;
  delete process.env.SEVERITY_GATE;
  writeFileSync(path.join(repo, 'review.config.json'), JSON.stringify({ exclude: ['from-repo'] }));
  const cfg = loadConfig({ repoRoot: repo, settings: { exclude: ['from-settings'], severityGate: 'minor' } });
  assert.deepEqual(cfg.exclude, ['from-repo']);
  assert.equal(cfg.severityGate, 'minor');
  assert.ok(cfg.sources.includes('saved settings'));
  assert.equal(loadConfig({ overrides: { severityGate: 'info' }, settings: { severityGate: 'minor' } }).severityGate, 'info');
  assert.throws(() => loadConfig({ settings: { concurrency: 0 } }), /Saved settings: concurrency must be an integer/);
});

async function dashboardClient(t, extraEnv = {}) {
  const { root, repo, env } = fixture(t);
  writeFileSync(path.join(repo, 'source.js'), 'export const reviewed = true;\n');
  const dashboardEnv = { ...env, REPO_DIR: repo, REVIEW_PASSWORD: 'test-password', MOCK_REPLY: 'minor', MOCK_STANDALONE: '1', ...extraEnv };
  const started = await startDashboard(t, dashboardEnv);
  const headers = {
    authorization: 'Basic ' + Buffer.from('ocr-admin:test-password').toString('base64'),
    'content-type': 'application/json',
  };
  const client = {
    root, repo, env: dashboardEnv, ...started,
    async call(method, url, body) {
      const res = await fetch(client.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, data: text && /^[[{]/.test(text) ? JSON.parse(text) : text };
    },
    async waitFor(id, statuses, timeout = 8000) {
      const until = Date.now() + timeout;
      while (Date.now() < until) {
        const { data } = await client.call('GET', `/api/review/${id}`);
        if (statuses.includes(data.status)) return data;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.fail(`run ${id} did not reach ${statuses}`);
    },
    async restart() {
      client.server.kill();
      await once(client.server, 'exit');
      Object.assign(client, await startDashboard(t, dashboardEnv));
    },
  };
  return client;
}

test('dashboard queues runs beyond maxParallelReviews and runs them one at a time', { timeout: 20000 }, async (t) => {
  const trace = path.join(os.tmpdir(), `ocr-trace-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(trace, { force: true }));
  const c = await dashboardClient(t, { MOCK_DELAY_MS: '400', MOCK_TRACE: trace });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const res = await c.call('POST', '/api/review', { repoRoot: c.repo });
    assert.equal(res.status, 202);
    ids.push(res.data.id);
  }
  const list = (await c.call('GET', '/api/review')).data;
  assert.equal(list.length, 3);
  assert.ok(list.every((r) => !('report' in r) && !('log' in r)), 'the list leaves out reports and logs');
  const byId = Object.fromEntries(list.map((r) => [r.id, r]));
  assert.equal(byId[ids[0]].status, 'running');
  assert.deepEqual([byId[ids[1]].status, byId[ids[1]].position], ['queued', 1]);
  assert.deepEqual([byId[ids[2]].status, byId[ids[2]].position], ['queued', 2]);
  assert.equal((await c.call('GET', '/api/stats')).data.queued, 2);

  for (const id of ids) await c.waitFor(id, ['completed']);
  // Model calls never overlap across runs with one review at a time.
  const events = readFileSync(trace, 'utf8').trim().split('\n').map((l) => l.split(' ')).filter(([e]) => e !== 'help');
  let inFlight = 0;
  for (const [event] of events) {
    inFlight += event === 'start' ? 1 : -1;
    assert.ok(inFlight <= 1, 'two runs called the model at the same time');
  }
  const stats = (await c.call('GET', '/api/stats')).data;
  assert.equal(stats.allTime.runs, 3);
  assert.equal(stats.allTime.costUsd.toFixed(6), (3 * 0.00025).toFixed(6));
  assert.equal(stats.thisMonth.runs, 3);
});

test('runs can be cancelled while queued or running, and only finished runs can be deleted', { timeout: 20000 }, async (t) => {
  const c = await dashboardClient(t, { MOCK_DELAY_MS: '1500' });
  for (let i = 1; i <= 4; i++) writeFileSync(path.join(c.repo, `more-${i}.js`), `export const n = ${i};\n`);
  await c.call('PUT', '/api/settings', { settings: { concurrency: 1, batch: { maxFiles: 1 } } });
  const first = (await c.call('POST', '/api/review', { repoRoot: c.repo })).data.id;
  const second = (await c.call('POST', '/api/review', { repoRoot: c.repo })).data.id;

  assert.equal((await c.call('DELETE', `/api/review/${second}`, {})).status, 409);
  const dropped = await c.call('POST', `/api/review/${second}/cancel`, {});
  assert.equal(dropped.status, 202);
  assert.equal(dropped.data.status, 'cancelled');

  await c.waitFor(first, ['running']);
  const stopping = await c.call('POST', `/api/review/${first}/cancel`, {});
  assert.equal(stopping.status, 202);
  assert.equal(stopping.data.status, 'cancelling');
  const cancelled = await c.waitFor(first, ['cancelled']);
  assert.equal(cancelled.report.meta.cancelled, true);
  assert.ok(cancelled.report.meta.skippedBatches >= 3, 'no new batches start after a cancel');
  assert.equal((await c.call('POST', `/api/review/${first}/cancel`, {})).status, 409);

  const stream = await fetch(`${c.base}/api/review/${first}/stream`, { headers: { authorization: 'Basic ' + Buffer.from('ocr-admin:test-password').toString('base64') } });
  const last = (await stream.text()).trim().split('\n\n').map((m) => JSON.parse(m.slice(6))).at(-1);
  assert.equal(last.type, 'cancelled');
  assert.equal(last.report.meta.cancelled, true);

  assert.equal((await c.call('DELETE', `/api/review/${first}`, {})).status, 204);
  assert.equal((await c.call('GET', `/api/review/${first}`)).status, 404);
  assert.equal((await c.call('DELETE', `/api/review/${first}`, {})).status, 404);
  assert.equal((await c.call('DELETE', '/api/review/not-a-uuid', {})).status, 404);
  assert.equal((await c.call('GET', '/api/review/..%2F..%2Fauth')).status, 404);
  assert.equal((await c.call('POST', '/api/review/00000000-0000-4000-8000-000000000000/cancel', {})).status, 404);
});

test('runs survive a restart, interrupted runs are marked, and old runs are pruned', { timeout: 30000 }, async (t) => {
  const c = await dashboardClient(t);
  const done = (await c.call('POST', '/api/review', { repoRoot: c.repo })).data.id;
  await c.waitFor(done, ['completed']);

  // A run that was active when the server stopped cannot resume.
  const stale = '11111111-1111-4111-8111-111111111111';
  writeFileSync(path.join(c.env.DATA_DIR, 'runs', `${stale}.json`), JSON.stringify({
    id: stale, repoRoot: c.repo, model: 'test/x', severityGate: 'major', status: 'running',
    progress: { total: 2, done: 1, current: 'b' }, createdAt: '2000-01-01T00:00:00.000Z', log: [],
  }));
  await c.restart();

  const saved = await c.call('GET', `/api/review/${done}`);
  assert.equal(saved.status, 200);
  assert.equal(saved.data.status, 'completed');
  assert.equal(saved.data.report.findings.length, 1);
  const md = await c.call('GET', `/api/review/${done}/report.md`);
  assert.equal(md.status, 200);
  assert.equal((await c.call('GET', `/api/review/${done}/report.json`)).data.totalFindings, 1);
  assert.equal((await c.call('GET', `/api/review/${stale}`)).data.status, 'interrupted');
  assert.equal((await c.call('GET', '/api/stats')).data.allTime.runs, 1);
  if (process.platform !== 'win32') {
    assert.equal(statSync(path.join(c.env.DATA_DIR, 'runs', `${done}.json`)).mode & 0o777, 0o600);
  }

  assert.equal((await c.call('PUT', '/api/settings', { settings: { runsToKeep: 2 } })).status, 200);
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const id = (await c.call('POST', '/api/review', { repoRoot: c.repo })).data.id;
    await c.waitFor(id, ['completed']);
    ids.push(id);
  }
  const list = (await c.call('GET', '/api/review')).data.map((r) => r.id);
  assert.deepEqual(list.sort(), ids.sort(), 'only the newest runs are kept');
  assert.equal(readdirSync(path.join(c.env.DATA_DIR, 'runs')).filter((f) => f.endsWith('.json')).length, 2);
  // Pruned runs still count toward the spend totals.
  assert.equal((await c.call('GET', '/api/stats')).data.allTime.runs, 3);
});

test('the repo picker lists directories and Git repos inside the review root only', { timeout: 10000 }, async (t) => {
  const c = await dashboardClient(t);
  mkdirSync(path.join(c.repo, 'app', '.git'), { recursive: true });
  mkdirSync(path.join(c.repo, 'group', 'service', '.git'), { recursive: true });
  mkdirSync(path.join(c.repo, 'group', 'notes'));
  mkdirSync(path.join(c.repo, 'node_modules', 'dep'), { recursive: true });
  mkdirSync(path.join(c.root, 'secret'));
  symlinkSync(path.join(c.root, 'secret'), path.join(c.repo, 'escape'));
  const { data } = await c.call('GET', '/api/repos/candidates');
  const names = data.candidates.map((r) => r.name);
  assert.equal(data.candidates[0].depth, 0);
  assert.ok(names.includes('app') && data.candidates.find((r) => r.name === 'app').git);
  assert.ok(names.includes(path.join('group', 'service')));
  assert.ok(!names.includes(path.join('group', 'notes')), 'nested folders appear only when they are Git repos');
  assert.ok(!names.some((n) => n.startsWith('node_modules') || n === 'escape'));
});


/** Build a ZIP in memory. Entries: { name, data, deflate?, unixMode?, declaredSize? }. */
function makeZip(entries) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    const body = e.deflate ? deflateRawSync(data) : data;
    const name = Buffer.from(e.name);
    const size = e.declaredSize ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(e.deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(e.deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((e.unixMode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

test('repositories: local folders, ZIP uploads and safe removal', { timeout: 20000 }, async (t) => {
  const c = await dashboardClient(t, { MAX_UPLOAD_FILE_MB: '0.001' });
  const auth = { authorization: 'Basic ' + Buffer.from('ocr-admin:test-password').toString('base64') };
  const upload = (buf, name = 'demo', type = 'application/zip') => fetch(`${c.base}/api/repos/upload?name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { ...auth, 'content-type': type }, body: buf,
  }).then(async (r) => ({ status: r.status, data: await r.json() }));

  // Local folders must be inside the review root, and are saved once.
  const outside = path.join(c.root, 'outside');
  mkdirSync(outside);
  assert.equal((await c.call('POST', '/api/repos', { source: 'local', path: outside })).status, 403);
  const local = await c.call('POST', '/api/repos', { source: 'local', path: c.repo, name: 'My app' });
  assert.equal(local.status, 201);
  assert.equal((await c.call('POST', '/api/repos', { source: 'local', path: c.repo })).status, 409);

  // A ZIP with one top-level folder is unwrapped; ignored folders, symlinks and big files are skipped.
  const zip = makeZip([
    { name: 'project/src/app.js', data: 'export const fromZip = 1;\n', deflate: true },
    { name: 'project/README.md', data: '# demo' },
    { name: 'project/node_modules/dep/index.js', data: 'x' },
    { name: 'project/link', data: '/etc/passwd', unixMode: 0o120777 },
    { name: 'project/big.js', data: 'x'.repeat(5000) },
  ]);
  const up = await upload(zip);
  assert.equal(up.status, 201, JSON.stringify(up.data));
  assert.equal(up.data.source, 'upload');
  assert.equal(up.data.files, 2);
  assert.deepEqual(up.data.skipped, { 'ignored folders': 1, 'links or special files': 1, 'files over the size limit': 1 });
  const stored = path.join(c.env.DATA_DIR, 'repos', up.data.id);
  assert.equal(readFileSync(path.join(stored, 'src', 'app.js'), 'utf8'), 'export const fromZip = 1;\n');
  assert.throws(() => statSync(path.join(stored, 'link')), { code: 'ENOENT' });

  // Zip slip, absolute paths, lying sizes and non-ZIP bodies are rejected and leave nothing behind.
  const before = readdirSync(path.join(c.env.DATA_DIR, 'repos')).sort();
  for (const bad of [
    makeZip([{ name: '../escape.js', data: 'x' }]),
    makeZip([{ name: 'a/../../escape.js', data: 'x' }]),
    makeZip([{ name: '/etc/cron.d/x', data: 'x' }]),
    makeZip([{ name: 'bomb.js', data: 'y'.repeat(800), deflate: true, declaredSize: 10 }]),
    Buffer.from('not a zip'),
  ]) {
    const res = await upload(bad);
    assert.equal(res.status, 400, JSON.stringify(res.data));
  }
  assert.equal((await upload(zip, 'x', 'text/plain')).status, 415);
  assert.deepEqual(readdirSync(path.join(c.env.DATA_DIR, 'repos')).sort(), before);
  assert.throws(() => statSync(path.join(c.env.DATA_DIR, 'escape.js')), { code: 'ENOENT' });
  // A cross-site page cannot upload.
  const crossSite = await fetch(`${c.base}/api/repos/upload`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/zip', origin: 'https://evil.example' }, body: zip,
  });
  assert.equal(crossSite.status, 403);

  // A saved repo is reviewed by id, and the run and spend point back to it.
  const run = await c.call('POST', '/api/review', { repoId: up.data.id });
  assert.equal(run.status, 202);
  assert.equal(run.data.repoName, 'demo');
  assert.equal((await c.call('DELETE', `/api/repos/${up.data.id}`, {})).status, 409, 'cannot remove a repo under review');
  await c.waitFor(run.data.id, ['completed']);
  const listed = (await c.call('GET', '/api/repos')).data.repos.find((r) => r.id === up.data.id);
  assert.equal(listed.lastRun.id, run.data.id);
  assert.equal(listed.spend.runs, 1);
  assert.equal((await c.call('POST', '/api/review', { repoId: 'nope' })).status, 404);

  // Removing an upload deletes its copy; removing a local repo never touches the folder.
  assert.equal((await c.call('DELETE', `/api/repos/${up.data.id}`, {})).status, 204);
  assert.throws(() => statSync(stored), { code: 'ENOENT' });
  assert.equal((await c.call('DELETE', `/api/repos/${local.data.id}`, {})).status, 204);
  assert.ok(statSync(path.join(c.repo, 'source.js')).isFile());
  assert.equal((await c.call('GET', '/api/repos')).data.repos.length, 0);
  // Past runs stay readable after their repo is removed.
  assert.equal((await c.call('GET', `/api/review/${run.data.id}`)).status, 200);
});

test('Git clone URLs must be https, credential-free and on an allowed host', { timeout: 10000 }, async (t) => {
  const c = await dashboardClient(t, { GIT_ALLOWED_HOSTS: 'github.com' });
  for (const [url, status] of [
    ['http://github.com/a/b.git', 400],
    ['file:///etc', 400],
    ['ext::sh -c id', 400],
    ['https://user:pass@github.com/a/b.git', 400],
    ['https://github.com/a/b.git?x=1', 400],
    ['https://169.254.169.254/latest', 403],
    ['https://internal.example/a.git', 403],
  ]) {
    const res = await c.call('POST', '/api/repos', { source: 'git', url });
    assert.equal(res.status, status, `${url}: ${JSON.stringify(res.data)}`);
  }
  assert.equal((await c.call('POST', '/api/repos', { source: 'git', url: 'https://github.com/a/b.git', branch: '--upload-pack=x' })).status, 400);
  assert.equal((await c.call('GET', '/api/repos')).data.repos.length, 0);
});

test('the model call timeout defaults to 300 s, is validated, and OC_TIMEOUT_MS overrides it', (t) => {
  const saved = process.env.OC_TIMEOUT_MS;
  t.after(() => {
    if (saved === undefined) delete process.env.OC_TIMEOUT_MS;
    else process.env.OC_TIMEOUT_MS = saved;
  });
  delete process.env.OC_TIMEOUT_MS;
  assert.equal(loadConfig().timeoutSeconds, 300);
  assert.equal(loadConfig({ settings: { timeoutSeconds: 600 } }).timeoutSeconds, 600);
  assert.throws(() => loadConfig({ settings: { timeoutSeconds: 5 } }), /timeoutSeconds must be an integer from 30 to 3600/);
  process.env.OC_TIMEOUT_MS = '450000';
  assert.equal(loadConfig({ settings: { timeoutSeconds: 600 } }).timeoutSeconds, 450);
  process.env.OC_TIMEOUT_MS = '1000';
  assert.throws(() => loadConfig(), /Invalid timeoutSeconds: 1\. .*OC_TIMEOUT_MS is in milliseconds/);
});

test('a price in the config replaces a missing OpenCode price', (t) => {
  const { root, repo, env } = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty');
  git('init', '-q');
  commit();
  writeFileSync(path.join(repo, 'changed.js'), 'export const changed = true;\n');
  git('add', '.');
  commit();
  const explicit = path.join(root, 'ci.config.json');
  const ci = () => spawnSync(process.execPath, ['src/cli.js', 'ci', repo, '--base', 'HEAD^', '--config', explicit, '--model', 'test/priced'], {
    env: { ...env, REPORT_DIR: repo, MOCK_STANDALONE: '0', MOCK_REPLY: '', MOCK_NO_COST: '1' },
    encoding: 'utf8',
    timeout: 5000,
  });
  const report = () => JSON.parse(readFileSync(path.join(repo, 'review-report.json'), 'utf8'));

  writeFileSync(explicit, '{}');
  assert.equal(ci().status, 0);
  assert.equal(report().usage.costUsd, null);
  assert.equal(report().usage.partial, true);

  // 2 steps × 135 input and 30 output tokens, at $2 and $10 per million.
  writeFileSync(explicit, JSON.stringify({ prices: { 'test/priced': { input: 2, output: 10 } } }));
  const priced = ci();
  assert.equal(priced.status, 0, priced.stderr);
  assert.equal(report().usage.costUsd.toFixed(8), ((270 * 2 + 60 * 10) / 1e6).toFixed(8));
  assert.equal(report().usage.partial, false);
  assert.equal(report().usage.priced, 'settings');
  assert.match(readFileSync(path.join(repo, 'review-report.md'), 'utf8'), /price set for this model in the settings/);

  for (const prices of [{ 'no-slash': { input: 1, output: 1 } }, { 'test/priced': { input: -1, output: 1 } }, { 'test/priced': { input: 1 } }]) {
    writeFileSync(explicit, JSON.stringify({ prices }));
    const run = ci();
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /prices must be an object of provider\/model/);
  }
});

test('failed batches can be retried into the same report', { timeout: 20000 }, async (t) => {
  const fails = path.join(os.tmpdir(), `ocr-fails-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(fails, { force: true }));
  // The first batch crashes on its call and on the automatic retry; the second succeeds.
  const c = await dashboardClient(t, { MOCK_REPLY: 'major', MOCK_FAILS: '2', MOCK_FAIL_MARKER: fails });
  writeFileSync(path.join(c.repo, 'second.js'), 'export const second = true;\n');
  assert.equal((await c.call('PUT', '/api/settings', { settings: { batch: { maxFiles: 1 }, concurrency: 1 } })).status, 200);

  const { data: started } = await c.call('POST', '/api/review', { repoRoot: c.repo });
  const first = await c.waitFor(started.id, ['completed']);
  assert.equal(first.report.errors.length, 1);
  assert.match(first.report.errors[0].error, /The retry also failed/);
  assert.equal(first.reportStatus, 'incomplete');
  assert.equal(first.report.totalFindings, 1);
  // A finding at the gate fails the run even though a batch failed.
  assert.equal(first.gateFailed, true);

  const retried = await c.call('POST', `/api/review/${started.id}/retry`);
  assert.equal(retried.status, 202, JSON.stringify(retried.data));
  const done = await c.waitFor(started.id, ['completed']);
  assert.equal(done.reportStatus, 'complete');
  assert.deepEqual(done.report.errors, []);
  assert.equal(done.report.totalFindings, 2);
  assert.equal(done.report.summaries.length, 2);
  assert.deepEqual(done.progress, { total: 2, done: 2, current: null });
  assert.ok(done.log.some((e) => e.type === 'retry' && e.batches === 1));
  // Usage covers both successful calls; the ledger counts the run once.
  assert.equal(done.usage.inputTokens, 2 * 2 * 135);
  const stats = (await c.call('GET', '/api/stats')).data;
  assert.equal(stats.allTime.runs, 1);
  assert.equal(stats.allTime.inputTokens, 2 * 2 * 135);

  assert.equal((await c.call('POST', `/api/review/${started.id}/retry`)).status, 409, 'nothing left to retry');

  // A changed repository cannot be matched to the old batches.
  rmSync(fails, { force: true });
  const { data: again } = await c.call('POST', '/api/review', { repoRoot: c.repo });
  await c.waitFor(again.id, ['completed']);
  writeFileSync(path.join(c.repo, 'third.js'), 'export const third = true;\n');
  const changed = await c.call('POST', `/api/review/${again.id}/retry`);
  assert.equal(changed.status, 409);
  assert.match(changed.data.error, /changed since this run/);
});

test('extractSpecifiers finds relative imports and ignores packages', () => {
  const src = [
    "import a from './a.js';",
    "import './side-effect';",
    "export { x } from '../b';",
    "const c = require('./c');",
    "const d = await import('./d.js');",
    "import express from 'express';",
  ].join('\n');
  assert.deepEqual(extractSpecifiers(src).sort(), ['../b', './a.js', './c', './d.js', './side-effect']);
});

test('resolveImport tries extensions and index files within the file set', () => {
  const files = new Set(['src/a.js', 'src/b.ts', 'src/dir/index.js']);
  assert.equal(resolveImport('src/app.js', './a', files), 'src/a.js');
  assert.equal(resolveImport('src/app.js', './b', files), 'src/b.ts');   // .js absent, .ts present
  assert.equal(resolveImport('src/app.js', './dir', files), 'src/dir/index.js');
  assert.equal(resolveImport('src/app.js', 'express', files), null);
  assert.equal(resolveImport('src/app.js', '../outside', files), null);
});

test('localImports returns resolved paths and is empty for non-JS files', () => {
  const files = new Set(['src/app.js', 'src/auth.js', 'src/q.sql']);
  assert.deepEqual(localImports('src/app.js', "import './auth';\nimport 'pg';", files), ['src/auth.js']);
  assert.deepEqual(localImports('src/q.sql', "-- import './app'", files), []);
});

const f = (p, content = '') => ({ path: p, content });

test('groupRelatedFiles clusters files connected across folders', () => {
  const groups = groupRelatedFiles([
    f('src/app.js', "import './modules/auth/auth.routes.js';"),
    f('src/modules/auth/auth.routes.js', "import './auth.service.js';"),
    f('src/modules/auth/auth.service.js', ''),
    f('src/lonely.js', ''),
  ]);
  const cluster = groups.find((g) => g.length > 1).map((x) => x.path);
  assert.deepEqual(cluster, ['src/app.js', 'src/modules/auth/auth.routes.js', 'src/modules/auth/auth.service.js']);
  assert.deepEqual(groups.at(-1).map((x) => x.path), ['src/lonely.js']);
});

test('groupRelatedFiles handles a cycle and is deterministic', () => {
  const input = [f('a.js', "import './b.js';"), f('b.js', "import './a.js';")];
  const once = groupRelatedFiles(input);
  assert.deepEqual(once.map((g) => g.map((x) => x.path)), [['a.js', 'b.js']]);
  assert.deepEqual(groupRelatedFiles(input), once); // stable
});

test('groupRelatedFiles output is independent of input order', () => {
  const input = [
    f('src/app.js', "import './modules/auth/auth.routes.js';"),
    f('src/modules/auth/auth.routes.js', "import './auth.service.js';"),
    f('src/modules/auth/auth.service.js', ''),
    f('src/lonely.js', ''),
    f('docs/readme.md', ''),
    f('a.js', "import './b.js';"),
    f('b.js', "import './a.js';"),
  ];
  const paths = (gs) => gs.map((g) => g.map((x) => x.path));
  const expected = paths(groupRelatedFiles(input));
  assert.deepEqual(paths(groupRelatedFiles([...input].reverse())), expected);
  const rotated = [...input.slice(3), ...input.slice(0, 3)];
  assert.deepEqual(paths(groupRelatedFiles(rotated)), expected);
});

test('groupRelatedFiles groups non-JS singletons by folder', () => {
  const groups = groupRelatedFiles([f('b/schema.sql'), f('a/two.js'), f('a/one.js')]);
  assert.deepEqual(groups.map((g) => g[0].path), ['a/one.js', 'a/two.js', 'b/schema.sql']);
});

test('groupRelatedFiles orders singletons by (dirname, basename), not full path', () => {
  // Plain full-path sort would put 'a-x/c.js' first ('-' 0x2D < '/' 0x2F).
  const groups = groupRelatedFiles([f('a-x/c.js'), f('a/b.js')]);
  assert.deepEqual(groups.map((g) => g[0].path), ['a/b.js', 'a-x/c.js']);
});

async function fixtureRepo(t, tree) { // tree: { 'relpath': 'content' }
  const root = mkdtempSync(path.join(os.tmpdir(), 'batch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(tree)) {
    mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }
  return root;
}
const batchOf = (batches, p) => batches.findIndex((b) => b.files.some((f) => f.path === p));

test('related files across folders share a batch', async (t) => {
  const root = await fixtureRepo(t, {
    'src/app.js': "import './modules/auth/auth.routes.js';\n",
    'src/modules/auth/auth.routes.js': "export const r = 1;\n",
    'src/z-unrelated.js': "export const z = 1;\n",
  });
  const { batches } = await buildBatches(root, loadConfig({ repoRoot: root }));
  assert.equal(batchOf(batches, 'src/app.js'), batchOf(batches, 'src/modules/auth/auth.routes.js'));
});

test('import-related files stay together even when an unrelated file sorts between them', async (t) => {
  const root = await fixtureRepo(t, {
    'src/app.js': "import './z/widget.js';\n",
    'src/m-middle.js': 'export const m = 1;\n',
    'src/z/widget.js': 'export const w = 1;\n',
  });
  const config = { ...loadConfig({ repoRoot: root }), batch: { maxFiles: 2, maxBytes: 48000 } };
  const { batches } = await buildBatches(root, config);
  // Alphabetical packing would give [app, m-middle] [widget]; clustering gives [app, widget] [m-middle].
  const b = batchOf(batches, 'src/app.js');
  assert.equal(b, batchOf(batches, 'src/z/widget.js'));
  assert.notEqual(batchOf(batches, 'src/m-middle.js'), b);
});

test('a cluster that fits an empty batch but not the current one starts a fresh batch intact', async (t) => {
  const pad = (head, n) => head + 'x'.repeat(n - Buffer.byteLength(head));
  const root = await fixtureRepo(t, {
    'a1.js': pad("import './a2.js';\n", 200), // cluster A: 200 + 200 = 400 bytes
    'a2.js': pad('', 200),
    'b1.js': pad("import './b2.js';\n", 400), // cluster B: 400 + 400 = 800 bytes
    'b2.js': pad('', 400),
  });
  // maxBytes 1000: A (400) + B (800) = 1200 > 1000, but B alone (800) fits an empty batch.
  const config = { ...loadConfig({ repoRoot: root }), batch: { maxFiles: 6, maxBytes: 1000 } };
  const { batches } = await buildBatches(root, config);
  const bb = batchOf(batches, 'b1.js');
  assert.equal(bb, batchOf(batches, 'b2.js'));
  assert.notEqual(bb, batchOf(batches, 'a1.js'));
  assert.deepEqual(batches[bb].files.map((x) => x.path), ['b1.js', 'b2.js']);
  assert.equal(batchOf(batches, 'a1.js'), batchOf(batches, 'a2.js'));
});

test('a cluster larger than a batch spans consecutive batches, unmixed', async (t) => {
  const big = 'x'.repeat(20000);
  const root = await fixtureRepo(t, {
    'a.js': "import './b.js';\n" + big,
    'b.js': "import './c.js';\n" + big,
    'c.js': big,
    'solo.js': 'export const s = 1;\n',
  });
  const config = loadConfig({ repoRoot: root }); // maxBytes 48000 -> a,b,c span 2 batches
  const { batches } = await buildBatches(root, config);
  const clusterBatches = ['a.js', 'b.js', 'c.js'].map((p) => batchOf(batches, p));
  assert.ok(Math.max(...clusterBatches) - Math.min(...clusterBatches) >= 1); // spans >1 batch
  const mixed = batches.some((b) => b.files.some((f) => f.path === 'solo.js') && b.files.some((f) => ['a.js','b.js','c.js'].includes(f.path)));
  assert.equal(mixed, false);
});

test('maxFiles=1 gives one file per batch without looping', async (t) => {
  const root = await fixtureRepo(t, { 'a.js': "import './b.js';\n", 'b.js': 'export const b=1;\n' });
  const config = { ...loadConfig({ repoRoot: root }), batch: { maxFiles: 1, maxBytes: 48000 } };
  const { batches } = await buildBatches(root, config);
  assert.ok(batches.every((b) => b.files.length === 1));
});

test('buildBatches is deterministic and lists every file once', async (t) => {
  const root = await fixtureRepo(t, { 'a.js': "import './b.js';\n", 'b.js': '', 'c/d.js': '', 'c/e.sql': '' });
  const config = loadConfig({ repoRoot: root });
  const first = await buildBatches(root, config);
  const second = await buildBatches(root, config);
  assert.deepEqual(first.files, second.files);
  assert.deepEqual(first.batches.map((b) => b.files.map((f) => f.path)), second.batches.map((b) => b.files.map((f) => f.path)));
  assert.deepEqual([...first.files].sort(), ['a.js', 'b.js', 'c/d.js', 'c/e.sql']);
  // files is the de-duplicated paths in first-appearance order across batches (cluster, then singletons by dir/base).
  const appearance = [...new Set(first.batches.flatMap((b) => b.files.map((x) => x.path)))];
  assert.deepEqual(first.files, appearance);
  assert.deepEqual(first.files, ['a.js', 'b.js', 'c/d.js', 'c/e.sql']);
});

// --- P1-03 eval: deterministic matcher (Task 1) ---
const GT = {
  vulnerabilities: [
    { id: 'B1', class: 'access-control', difficulty: 'basic', locations: [{ file: 'a.js', lines: [10, 12] }] },
    { id: 'B1b', class: 'access-control', difficulty: 'basic', locations: [{ file: 'a.js', lines: [14, 16] }] },
    { id: 'B2', class: 'injection', difficulty: 'intermediate', locations: [{ file: 'b.js', lines: [5, 5] }] },
    { id: 'C1', class: 'chain', chain: ['B1', 'B2'], locations: [{ file: 'a.js', lines: [10, 12] }] },
  ],
  decoys: [{ id: 'D1', locations: [{ file: 'a.js', lines: [30, 31], fixedLines: [28, 29] }] }],
};
const find = (file, line, over = {}) => ({ file, line, severity: 'major', category: 'security', message: 'x', suggestion: '', ...over });

test('matchReport: only qualifying findings count', () => {
  const m = matchReport([
    find('a.js', 11),                              // hits B1
    find('a.js', 11, { severity: 'minor' }),       // gate: severity
    find('a.js', 11, { category: 'style' }),       // gate: category
    find('a.js', null),                            // gate: null line
  ], GT, { claims: false });
  assert.deepEqual(m.caughtVulnIds, ['B1']);
  assert.equal(m.qualifyingCount, 1);
  assert.equal(m.hits, 1);
});

test('matchReport: window, nearest-vuln dedupe, false alarms', () => {
  const m = matchReport([find('a.js', 12), find('a.js', 50), find('b.js', 7)], GT, { claims: false });
  // line 12 is in range of both B1[10,12] and B1b[11,19]; nearest is B1 — counted once
  assert.deepEqual(m.caughtVulnIds.sort(), ['B1', 'B2']);
  assert.equal(m.hits, 2);
  assert.equal(m.falseAlarms.length, 1);           // a.js:50 hits nothing
  assert.equal(m.falseAlarms[0].decoy, null);
});

test('matchReport: decoy hit uses fixedLines on the fixed version', () => {
  assert.deepEqual(matchReport([find('a.js', 30)], GT, { version: 'vulnerable', claims: false }).decoyHitIds, ['D1']);
  assert.deepEqual(matchReport([find('a.js', 28)], GT, { version: 'fixed', claims: false }).decoyHitIds, ['D1']);
  const m = matchReport([find('a.js', 30)], GT, { claims: false });
  assert.equal(m.falseAlarms[0].decoy, 'D1');      // decoy hit is also a false alarm
});

// --- P1-09 eval: the claim must fit the bug ---
const CLAIM_GT = {
  vulnerabilities: [
    { id: 'S20', class: 'business-logic', cwe: 'CWE-841', rule: 'R9', locations: [{ file: 'o.js', lines: [150, 153] }] },
    { id: 'S04', class: 'access-control', cwe: 'CWE-862', rule: 'R3', locations: [{ file: 'o.js', lines: [157, 158] }] },
    { id: 'S11', class: 'injection', cwe: 'CWE-89', locations: [{ file: 'p.js', lines: [20, 20] }] },
    { id: 'C1', class: 'chain', rule: 'R4, R5', locations: [{ file: 'q.js', lines: [5, 5] }] },
  ],
  decoys: [{ id: 'D1', locations: [{ file: 'o.js', lines: [149, 149] }] }],
};
const CWE = JSON.parse(readFileSync('benchmark/cwe-classes.json', 'utf8'));
const claim = (file, line, over) => find(file, line, { rule: null, cwe: null, ...over });
const opts = { cweClasses: CWE };

test("matchReport: a wrong rule on a bug's line is a false alarm", () => {
  const m = matchReport([claim('o.js', 152, { rule: 'R3' })], CLAIM_GT, opts);
  assert.deepEqual(m.caughtVulnIds, []);
  assert.equal(m.hits, 0);
  assert.equal(m.qualifyingCount, 1);
  assert.equal(m.falseAlarms[0].rejectedFrom, 'S20');
  assert.equal(m.falseAlarms[0].rejectReason, 'rule R3 ≠ R9');
});

test("matchReport: the bug's rule credits a finding whatever its CWE", () => {
  assert.deepEqual(matchReport([claim('o.js', 151, { rule: 'R9', cwe: 'CWE-89' })], CLAIM_GT, opts).caughtVulnIds, ['S20']);
});

test('matchReport: without a bug rule the CWE class decides', () => {
  assert.deepEqual(matchReport([claim('p.js', 20, { rule: 'R2', cwe: 'CWE-943' })], CLAIM_GT, opts).caughtVulnIds, ['S11']);
  const m = matchReport([claim('p.js', 20, { cwe: 'CWE-400' })], CLAIM_GT, opts);
  assert.deepEqual(m.caughtVulnIds, []);
  assert.equal(m.falseAlarms[0].rejectReason, 'CWE-400 not in injection');
});

test('matchReport: a finding with no rule and no CWE does not fit', () => {
  const m = matchReport([claim('o.js', 151, {})], CLAIM_GT, opts);
  assert.deepEqual(m.caughtVulnIds, []);
  assert.equal(m.falseAlarms[0].rejectReason, 'no rule or CWE');
});

test('matchReport: the nearest bug that fits is credited', () => {
  assert.deepEqual(matchReport([claim('o.js', 155, { rule: 'R3' })], CLAIM_GT, opts).caughtVulnIds, ['S04']);
  const m = matchReport([claim('o.js', 154, { rule: 'R12' })], CLAIM_GT, opts);
  assert.deepEqual(m.caughtVulnIds, []);
  assert.equal(m.falseAlarms[0].rejectedFrom, 'S20');
});

test('matchReport: a chain bug is credited from any of its rules', () => {
  assert.deepEqual(matchReport([claim('q.js', 5, { rule: 'R5' })], CLAIM_GT, opts).caughtVulnIds, ['C1']);
});

test('matchReport: loosely written rules and CWEs are parsed', () => {
  const caught = (f) => matchReport([f], CLAIM_GT, opts).caughtVulnIds;
  assert.deepEqual(caught(claim('o.js', 151, { rule: 'r9 (shipping)' })), ['S20']);
  assert.deepEqual(caught(claim('o.js', 151, { rule: 'R3, R9' })), ['S20']);
  assert.deepEqual(caught(claim('p.js', 20, { cwe: 'CWE-89: SQL Injection' })), ['S11']);
  assert.deepEqual(caught(claim('p.js', 20, { cwe: 89 })), ['S11']);
  assert.deepEqual(caught(claim('p.js', 20, { cwe: 'A03:2021 CWE-89' })), ['S11']);
  assert.deepEqual(caught(claim('p.js', 20, { cwe: 'API8:2023 / cwe_89' })), ['S11']);
});

test('matchReport: a rejected finding on a decoy keeps both', () => {
  const m = matchReport([claim('o.js', 149, { rule: 'R3' })], CLAIM_GT, opts);
  assert.equal(m.falseAlarms[0].rejectedFrom, 'S20');
  assert.equal(m.falseAlarms[0].decoy, 'D1');
  assert.deepEqual(m.decoyHitIds, ['D1']);
});

test('matchReport: the fixed version uses the same claim check', () => {
  const m = matchReport([claim('o.js', 152, { rule: 'R3' })], CLAIM_GT, { ...opts, version: 'fixed' });
  assert.deepEqual(m.caughtVulnIds, []);
  assert.equal(m.falseAlarms.length, 1);
  assert.equal(m.falseAlarms[0].rejectedFrom, 'S20');
});

test('matchReport: claims: false matches on location alone', () => {
  const m = matchReport([claim('o.js', 152, { rule: 'R3' }), claim('o.js', 400, {})], CLAIM_GT, { claims: false });
  assert.deepEqual(m.caughtVulnIds, ['S20']);
  assert.equal(m.falseAlarms[0].rejectedFrom, null);
  assert.equal(m.falseAlarms[0].rejectReason, null);
});

test('checkCweClasses names every class missing from the table', () => {
  assert.throws(() => checkCweClasses({ vulnerabilities: [{ class: 'xss' }, { class: 'csrf' }, { class: 'ssrf' }] }, CWE), /no entry for class: csrf, xss/);
  checkCweClasses(JSON.parse(readFileSync('benchmark/cases/shop/ground-truth.json', 'utf8')), CWE);
});

test('demotedFindings names a bug only when the claim fits', () => {
  const f = (rule) => ({ ...claim('o.js', 151, { rule }), status: 'not_reproduced' });
  const run = (rule) => demotedFindings([f(rule)], CLAIM_GT, { window: 3, version: 'vulnerable', run: 1, cweClasses: CWE })[0].vuln;
  assert.equal(run('R3'), null);
  assert.equal(run('R9'), 'S20');
});

// --- P1-09 eval: saved findings and re-scoring ---
const scanReport = (findings) => ({ findings, meta: { reviewedFiles: ['o.js', 'p.js'], truncatedFiles: [] }, usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.01 } });
const wrongClaim = () => ({ ...claim('o.js', 152, { rule: 'R3' }), status: 'lead' });
const handScans = () => [
  { timeMs: 100, vulnerable: scanReport([wrongClaim(), { ...claim('p.js', 20, { cwe: 'CWE-89' }), status: 'confirmed' }]), fixed: scanReport([wrongClaim()]) },
  { timeMs: 120, vulnerable: scanReport([wrongClaim(), { ...claim('p.js', 30, { cwe: 'CWE-89' }), status: 'not_reproduced', checkedReason: 'r' }]), fixed: scanReport([]) },
];
const savedResults = (claims = true) => JSON.parse(JSON.stringify({
  case: 'tiny', generatedAt: '2026-12-08T00:00:00.000Z', model: 'm', runs: 2, window: 3,
  ...scoreRuns(handScans(), CLAIM_GT, { window: 3, cweClasses: CWE, claims }),
  findings: handScans(),
}));

test('scoreRuns counts rejected findings per bug on the vulnerable version', () => {
  const scored = scoreRuns(handScans(), CLAIM_GT, { window: 3, cweClasses: CWE });
  assert.deepEqual(scored.rejected, { S20: 2 });
});

test('trimFinding keeps only the scored fields', () => {
  const trimmed = trimFinding({ ...claim('o.js', 1, { rule: 'R1', cwe: 'CWE-1' }), status: 'lead', checkedReason: 'r', id: 'x', evidence: 'e' });
  assert.deepEqual(Object.keys(trimmed).sort(), ['category', 'checkedReason', 'cwe', 'file', 'line', 'message', 'rule', 'severity', 'status']);
});

test('rescore reproduces the numbers of the run that saved the findings', () => {
  const saved = savedResults();
  const again = JSON.parse(JSON.stringify(rescore(saved, CLAIM_GT, { cweClasses: CWE })));
  for (const key of ['aggregate', 'perVuln', 'falseAlarms', 'demoted', 'rejected']) assert.deepEqual(again[key], saved[key], key);
  assert.equal(again.matcher, 'claim');
  assert.equal(again.generatedAt, saved.generatedAt);
  assert.ok(again.rescoredAt);
});

test('rescore --location-only credits the wrong claim again', () => {
  const claimAware = rescore(savedResults(), CLAIM_GT, { cweClasses: CWE });
  const location = rescore(savedResults(), CLAIM_GT, { cweClasses: CWE, claims: false });
  assert.ok(location.aggregate.recall.mean > claimAware.aggregate.recall.mean);
  assert.equal(location.matcher, 'location');
  assert.deepEqual(location.rejected, {});
});

test('rescore refuses a results file without saved findings', (t) => {
  assert.throws(() => rescore({ case: 'shop' }, CLAIM_GT, { cweClasses: CWE }), /cannot be re-scored/);
  const root = mkdtempSync(path.join(os.tmpdir(), 'rescore-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = path.join(root, 'old.json');
  writeFileSync(old, readFileSync('benchmark/eval-results/2026-12-04T16-45-19-199Z.json'));
  const run = spawnSync(process.execPath, ['scripts/eval/rescore.js', old, '--out', path.join(root, 'out')], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.ok(run.stderr.includes(old));
  assert.throws(() => statSync(path.join(root, 'out')), { code: 'ENOENT' });
});

test('rescore --out never overwrites the snapshot it re-scores or latest.json', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'rescore-out-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const caseDir = path.join(root, 'tiny');
  mkdirSync(caseDir);
  writeFileSync(path.join(caseDir, 'ground-truth.json'), JSON.stringify(CLAIM_GT));
  const saved = savedResults();
  const { history, latest } = writeResults(root, saved);
  const before = [readFileSync(history, 'utf8'), readFileSync(latest, 'utf8')];
  const run = spawnSync(process.execPath, ['scripts/eval/rescore.js', history, '--location-only', '--case-dir', caseDir, '--out', root], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual([readFileSync(history, 'utf8'), readFileSync(latest, 'utf8')], before);
  const written = readdirSync(root).filter((f) => f.endsWith('.json') && f !== path.basename(history) && f !== 'latest.json');
  assert.equal(written.length, 1);
  assert.equal(JSON.parse(readFileSync(path.join(root, written[0]), 'utf8')).matcher, 'location');
});

test('formatTable shows the matcher and rejections', () => {
  const base = savedResults();
  assert.match(formatTable({ ...base, matcher: 'claim', rejected: { 'SHOP-20': 3, 'SHOP-04': 1 } }), /Matcher: {7}claim \(rejected on a bug's line: SHOP-04 ×1, SHOP-20 ×3\)/);
  assert.match(formatTable({ ...base, matcher: 'claim', rejected: {} }), /Matcher: {7}claim \(none rejected\)/);
  assert.match(formatTable({ ...base, matcher: 'location' }), /Matcher: {7}location only/);
  const { matcher, ...legacy } = base;
  assert.doesNotMatch(formatTable(legacy), /Matcher:/);
});

// --- P1-03 eval: metrics + aggregation (Task 2) ---
const mkGT = () => ({
  vulnerabilities: [
    { id: 'B1', title: 'b1', class: 'access-control', difficulty: 'basic', locations: [{ file: 'a.js', lines: [10, 12] }] },
    { id: 'B2', title: 'b2', class: 'injection', difficulty: 'advanced', locations: [{ file: 'b.js', lines: [5, 5] }] },
    { id: 'C1', title: 'c', class: 'chain', chain: ['B1', 'B2'], locations: [{ file: 'a.js', lines: [10, 12] }] },
  ],
  decoys: [{ id: 'D1', locations: [{ file: 'a.js', lines: [30, 31] }] }],
});
const mkReport = (over = {}) => ({ meta: { reviewedFiles: ['a.js', 'b.js'], truncatedFiles: [] }, usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 }, ...over });

test('scoreRun computes metrics and avoids NaN on empties', () => {
  const vulnMatch = { caughtVulnIds: ['B1'], decoyHitIds: [], falseAlarms: [{}], hits: 1, qualifyingCount: 2 };
  const fixedMatch = { caughtVulnIds: [], decoyHitIds: [], falseAlarms: [], hits: 0, qualifyingCount: 0 };
  const r = scoreRun({ vulnMatch, fixedMatch, groundTruth: mkGT(), vulnReport: mkReport(), fixedReport: mkReport(), timeMs: 500 });
  assert.equal(r.recall, 0.5);                 // 1 of 2 non-chain vulns
  assert.equal(r.precision, 0.5);              // 1 hit of 2 qualifying
  assert.ok(Math.abs(r.f1 - 0.5) < 1e-9);
  assert.equal(r.pairedRecall, 0.5);           // B1 caught on vuln, absent on fixed
  assert.equal(r.coverage, 1);
  assert.deepEqual(r.byClass['injection'], { recall: 0, total: 1 });

  const empty = scoreRun({ vulnMatch: { caughtVulnIds: [], decoyHitIds: [], falseAlarms: [], hits: 0, qualifyingCount: 0 },
    fixedMatch, groundTruth: mkGT(), vulnReport: mkReport(), fixedReport: mkReport(), timeMs: 1 });
  assert.equal(empty.precision, 0);
  assert.equal(empty.f1, 0);
});

test('aggregate reports mean, spread and per-vuln caught k/N', () => {
  const base = { vulnMatch: { caughtVulnIds: ['B1'], decoyHitIds: [], falseAlarms: [], hits: 1, qualifyingCount: 1 },
    fixedMatch: { caughtVulnIds: [], decoyHitIds: [], falseAlarms: [], hits: 0, qualifyingCount: 0 },
    groundTruth: mkGT(), vulnReport: mkReport(), fixedReport: mkReport(), timeMs: 10 };
  const miss = { ...base, vulnMatch: { caughtVulnIds: [], decoyHitIds: [], falseAlarms: [], hits: 0, qualifyingCount: 0 } };
  const agg = aggregate([scoreRun(base), scoreRun(miss)]);
  assert.equal(agg.recall.mean, 0.25);         // (0.5 + 0) / 2
  assert.equal(agg.recall.min, 0);
  assert.equal(agg.recall.max, 0.5);
  assert.equal(agg.perVuln.find((v) => v.id === 'B1').caughtRuns, '1/2');
});

// --- P1-03 eval: results writer + table (Task 3) ---
test('writeResults writes latest + timestamped, formatTable summarizes', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'eval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const results = { case: 'shop', generatedAt: '2026-11-30T00:00:00.000Z', model: 'm', runs: 1,
    aggregate: { recall: { mean: 0.5, min: 0.5, max: 0.5, stdev: 0 }, precision: { mean: 1, min: 1, max: 1, stdev: 0 },
      f1: 0.666, pairedRecall: 0.5, decoyFpRate: 0, fixedFalseAlarms: 0, coverage: 1,
      tokens: { input: 1, output: 1 }, costUsd: 0.02, timeMs: 10, byClass: {}, byDifficulty: {} },
    perVuln: [], falseAlarms: [], perRun: [] };
  const { latest } = writeResults(dir, results);
  assert.equal(JSON.parse(readFileSync(latest, 'utf8')).aggregate.recall.mean, 0.5);
  assert.equal(readdirSync(dir).length, 2);
  assert.match(formatTable(results), /recall/i);
});

// --- P1-03 eval: harness orchestrator (Task 4) ---
test('eval harness scores a case blind, deterministically, with no key', { timeout: 30000 }, async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'evalcase-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const caseDir = path.join(root, 'tiny');
  for (const v of ['fixed', 'vulnerable']) {
    mkdirSync(path.join(caseDir, v), { recursive: true });
    writeFileSync(path.join(caseDir, v, 'a.js'), Array.from({ length: 10 }, (_, i) => `const l${i + 1} = ${i + 1};`).join('\n') + '\n');
  }
  writeFileSync(path.join(caseDir, 'ground-truth.json'), JSON.stringify({
    case: 'tiny', fixed: 'fixed', vulnerable: 'vulnerable', rules: 'none',
    vulnerabilities: [{ id: 'T1', title: 't', class: 'access-control', cwe: 'CWE-639', difficulty: 'basic', description: 'x', locations: [{ file: 'a.js', lines: [3, 3] }] }],
    decoys: [{ id: 'TD1', title: 'd', locations: [{ file: 'a.js', lines: [8, 8] }] }],
  }));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'opencode'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[1] === '--help') { console.log('opencode run\\n  --standalone  Run privately'); process.exit(0); }
const prompt = require('node:fs').readFileSync(0, 'utf8');
if (/ground-truth/.test(prompt)) { require('node:fs').writeFileSync(process.env.LEAK_MARKER, 'leak'); }
const emit = (type, part) => console.log(JSON.stringify({ type, part }));
emit('step_finish', { id: 'a', reason: 'stop', cost: 0.001, tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } });
emit('text', { text: JSON.stringify({ findings: [
  { file: 'a.js', line: 3, severity: 'major', category: 'security', message: 'bug', suggestion: '', cwe: 'CWE-639' },
  { file: 'a.js', line: 8, severity: 'major', category: 'security', message: 'decoy', suggestion: '' },
] }) });
`, { mode: 0o755 });
  const leak = path.join(root, 'leak');
  const env = { ...process.env, OPENCODE_BIN: path.join(bin, 'opencode'), LEAK_MARKER: leak, DEEPSEEK_API_KEY: 'sk-eval-secret-xyz' };
  delete env.OC_MODEL; delete env.OPENCODE_CONFIG;
  const run = spawnSync(process.execPath, ['scripts/eval/run.js', '--case-dir', caseDir, '--runs', '2', '--out', path.join(root, 'out')],
    { env, encoding: 'utf8', timeout: 25000 });
  assert.equal(run.status, 0, run.stderr);
  const results = JSON.parse(readFileSync(path.join(root, 'out', 'latest.json'), 'utf8'));
  assert.equal(results.aggregate.recall.mean, 1);           // T1 caught both runs
  assert.equal(results.aggregate.recall.stdev, 0);          // deterministic
  assert.ok(results.aggregate.fixedFalseAlarms >= 1);       // decoy flagged on fixed too
  assert.throws(() => readFileSync(leak), { code: 'ENOENT' }); // blind: ground truth never reached the model
  assert.equal(JSON.stringify(results).includes('sk-eval-secret'), false); // key never serialized
});

// --- P1-03 eval: GUI scoreboard endpoint (Task 5) ---
test('benchmark endpoint serves results and an empty state', { timeout: 20000 }, async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'evaldata-'));
  const resultsDir = mkdtempSync(path.join(os.tmpdir(), 'evalres-'));
  t.after(() => { rmSync(dataDir, { recursive: true, force: true }); rmSync(resultsDir, { recursive: true, force: true }); });
  const { base } = await startDashboard(t, { DATA_DIR: dataDir, REVIEW_PASSWORD: 'test-password', EVAL_RESULTS_DIR: resultsDir });
  const headers = { authorization: 'Basic ' + Buffer.from('ocr-admin:test-password').toString('base64') };

  const empty = await fetch(`${base}/api/benchmark`, { headers });
  assert.equal(empty.status, 200);
  assert.equal((await empty.json()).results, null);      // no results file yet → empty state, not 500
  writeFileSync(path.join(resultsDir, 'latest.json'), JSON.stringify({ case: 'shop', aggregate: { recall: { mean: 0.5 } } }));
  const filled = await (await fetch(`${base}/api/benchmark`, { headers })).json();
  assert.equal(filled.results.aggregate.recall.mean, 0.5);
  assert.equal((await fetch(`${base}/benchmark`, { headers })).status, 200);
});

// --- P1-03 eval: fix pass — CLI arg validation ---
test('eval run.js rejects invalid numeric args before scanning', () => {
  const runCli = (...a) => spawnSync(process.execPath, ['scripts/eval/run.js', ...a], { encoding: 'utf8', timeout: 10000 });
  const badRuns = runCli('--runs', '0');
  assert.notEqual(badRuns.status, 0);
  assert.match(badRuns.stderr, /runs/i);
  const badWindow = runCli('--window', 'foo');
  assert.notEqual(badWindow.status, 0);
  assert.match(badWindow.stderr, /window/i);
});

// --- P1-03 eval: fix pass — history exposes metrics for the trend ---
test('benchmark endpoint exposes recall/precision per history entry', { timeout: 20000 }, async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'evaldata-'));
  const resultsDir = mkdtempSync(path.join(os.tmpdir(), 'evalres-'));
  t.after(() => { rmSync(dataDir, { recursive: true, force: true }); rmSync(resultsDir, { recursive: true, force: true }); });
  const agg = (r, p) => JSON.stringify({ case: 'shop', aggregate: { recall: { mean: r }, precision: { mean: p } } });
  writeFileSync(path.join(resultsDir, '2026-01-01.json'), agg(0.4, 0.9));
  writeFileSync(path.join(resultsDir, '2026-02-01.json'), agg(0.6, 0.8));
  writeFileSync(path.join(resultsDir, 'latest.json'), agg(0.6, 0.8));
  const { base } = await startDashboard(t, { DATA_DIR: dataDir, REVIEW_PASSWORD: 'test-password', EVAL_RESULTS_DIR: resultsDir });
  const headers = { authorization: 'Basic ' + Buffer.from('ocr-admin:test-password').toString('base64') };
  const { history } = await (await fetch(`${base}/api/benchmark`, { headers })).json();
  assert.equal(history.length, 2);                       // latest.json excluded
  const jan = history.find((h) => h.name === '2026-01-01.json');
  assert.equal(jan.recall, 0.4);
  assert.equal(jan.precision, 0.9);
});

const gateFailedFor = (findings) =>
  buildReport({ mode: 'test', meta: {}, results: [{ label: 'x', findings, summary: '' }], config: { severityGate: 'major' } }).gateFailed;

test('normalizeFinding carries rule and defaults status to lead', () => {
  const f = parseFindings(JSON.stringify({ findings: [
    { file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', rule: 'R3' },
  ] }), ['a.js']).findings[0];
  assert.equal(f.status, 'lead');
  assert.equal(f.rule, 'R3');
});

test('normalizeFinding ignores a model-supplied status', () => {
  const f = parseFindings(JSON.stringify({ findings: [
    { file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', status: 'confirmed' },
  ] }), ['a.js']).findings[0];
  assert.equal(f.status, 'lead');
});

test('the gate ignores not_reproduced/not_testable but unverified or legacy findings still block', () => {
  const mk = (over) => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', ...over });
  assert.equal(gateFailedFor([mk({ status: 'not_reproduced' })]), false);
  assert.equal(gateFailedFor([mk({ status: 'not_testable' })]), false);
  assert.equal(gateFailedFor([mk({ status: 'lead' })]), true);
  assert.equal(gateFailedFor([mk({ status: 'blocking' })]), true); // legacy snapshot
  assert.equal(gateFailedFor([mk()]), true); // no status -> unverified (backward compat)
});

test('eval matcher does not credit a not_reproduced finding as a hit', () => {
  const gt = { vulnerabilities: [{ id: 'B1', class: 'access-control', difficulty: 'basic', locations: [{ file: 'a.js', lines: [1, 1] }] }], decoys: [] };
  const f = (over) => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', ...over });
  assert.deepEqual(matchReport([f({ status: 'not_reproduced' })], gt, { claims: false }).caughtVulnIds, []);
  assert.deepEqual(matchReport([f({ status: 'blocking' })], gt, { claims: false }).caughtVulnIds, ['B1']); // legacy snapshot
});

const FP = (o) => ({ file: 'a.js', line: 10, severity: 'major', category: 'security', message: 'm', suggestion: '', status: 'lead', ...o });

test('non-security categories do not block the gate, bug/logic do (category is a blocksGate input)', () => {
  const out = applyFindingPolicy([FP({ category: 'style' }), FP({ category: 'performance', line: 40 }), FP({ category: 'bug', line: 70 }), FP({ category: 'logic', line: 90 })]);
  const byLine = Object.fromEntries(out.map((f) => [f.line, f.status]));
  // category no longer sets status; it is a blocksGate input
  for (const line of [10, 40, 70, 90]) assert.equal(byLine[line], 'lead');
  const cfg = { severityGate: 'major', securityOnly: true, proofGate: false };
  const blocks = Object.fromEntries(out.map((f) => [f.line, blocksGate(f, cfg)]));
  assert.deepEqual(blocks, { 10: false, 40: false, 70: true, 90: true });
});

test('test files are marked not_testable; look-alike paths are not', () => {
  assert.equal(isTestFile('src/modules/x.test.js'), true);
  assert.equal(isTestFile('test/integrations.test.js'), true);
  assert.equal(isTestFile('src/latest/x.js'), false);
  assert.equal(isTestFile('src/contest.js'), false);
  const out = applyFindingPolicy([FP({ file: 'x.test.js' }), FP({ file: 'src/latest/x.js', line: 10 })]);
  assert.equal(out.find((f) => f.file === 'x.test.js').status, 'not_testable');
  assert.equal(out.find((f) => f.file === 'src/latest/x.js').status, 'lead');
});

test('duplicates merge, keeping highest severity and strongest status', () => {
  const out = applyFindingPolicy([
    FP({ line: 10, severity: 'minor', message: 'a' }),
    FP({ line: 11, severity: 'critical', message: 'b' }),
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].severity, 'critical');
  assert.equal(out[0].status, 'lead');
  assert.match(out[0].message, /a/);
  assert.match(out[0].message, /b/);
});

test('different-category findings never merge, so a real finding keeps its identity', () => {
  const out = applyFindingPolicy([
    FP({ line: 10, category: 'style', severity: 'minor', message: 'nit' }),
    FP({ line: 12, category: 'security', severity: 'major', message: 'real' }),
  ]);
  assert.equal(out.length, 2);
  const sec = out.find((f) => f.category === 'security');
  assert.equal(sec.line, 12);
  assert.equal(sec.status, 'lead');
});

test('merged duplicates take line/category/suggestion from the highest-severity member', () => {
  const out = applyFindingPolicy([
    FP({ line: 10, severity: 'minor', suggestion: 'low', rule: 'R1', message: 'a' }),
    FP({ line: 12, severity: 'critical', suggestion: 'high', rule: 'R2', message: 'b' }),
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].line, 12);
  assert.equal(out[0].severity, 'critical');
  assert.equal(out[0].suggestion, 'high');
  assert.equal(out[0].rule, 'R2');
});

test('markdown separates leads and the severity line counts blocking only', () => {
  const mk = (o) => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', ...o });
  const report = buildReport({ mode: 'test', meta: {}, results: [{ label: 'x', summary: '', findings: [
    mk({ message: 'REAL', status: 'lead' }),
    mk({ message: 'LEADONLY', severity: 'critical', status: 'not_reproduced', line: 5 }),
  ] }], config: { severityGate: 'major' } });
  const md = renderMarkdown(report);
  assert.match(md, /Found \*\*1\*\* finding\(s\)/);
  assert.match(md, /0 critical, 1 major/);
  assert.match(md, /## Leads \(not blocking\)/);
  assert.ok(md.indexOf('REAL') < md.indexOf('## Leads (not blocking)'));
  assert.ok(md.indexOf('LEADONLY') > md.indexOf('## Leads (not blocking)'));
  assert.equal(report.counts.critical, 1); // data shape unchanged
});

test('skills and prompt carry precision discipline and the rule ask', () => {
  const web = readFileSync(new URL('../skills/owasp-web-review/SKILL.md', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../skills/owasp-api-review/SKILL.md', import.meta.url), 'utf8');
  for (const text of [web, api]) {
    assert.match(text, /unseen|not shown|applied elsewhere|mount/i);
    assert.match(text, /lead|do not flag|non-blocking|hardening/i);
  }
  const prompt = batchReviewPrompt({ files: [{ path: 'a.js', content: 'x' }], contextText: '- **R1** rule' });
  assert.match(prompt, /set "rule" to the id/i);
});

// In-process fake `opencode` that answers the `check` agent with CHECK_VERDICT.
function withFakeChecker(verdict) {
  const bin = mkdtempSync(path.join(os.tmpdir(), 'fake-check-'));
  writeFileSync(path.join(bin, 'opencode'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) process.exit(0);
const verdict = ${JSON.stringify(verdict)};
if (!args.includes('check') || verdict === 'CRASH') { process.stderr.write('boom'); process.exit(1); }
process.stdin.resume();
process.stdin.on('end', () => {
  const text = JSON.stringify({ verdict, line: 2, reason: 'because' });
  console.log(JSON.stringify({ type: 'step_start', part: {} }));
  console.log(JSON.stringify({ type: 'step_finish', part: { id: 's', reason: 'stop', cost: 0.0001, tokens: { input: 10, output: 2 } } }));
  console.log(JSON.stringify({ type: 'text', part: { text } }));
});
`, { mode: 0o755 });
  return { bin, config: { model: 'x/y', severityGate: 'major', timeoutSeconds: 30 } };
}

async function runChecker(findings, files, verdict, usage) {
  const { bin, config } = withFakeChecker(verdict);
  const saved = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = path.join(bin, 'opencode');
  try {
    return await checkFindings(findings, { files, config, usage });
  } finally {
    process.env.OPENCODE_BIN = saved;
    rmSync(bin, { recursive: true, force: true });
  }
}

test('checkFindings demotes unconfirmed, keeps confirmed, and is fail-safe', async () => {
  const files = { 'a.js': "import './b.js';\nexport const x=1;\n", 'b.js': 'export const y=1;\n' };
  const blocking = { file: 'a.js', line: 2, severity: 'major', category: 'security', message: 'm', status: 'lead' };
  const lead = { ...blocking, line: 1, status: 'not_reproduced' };
  const minor = { ...blocking, severity: 'minor' };
  const confirmed = await runChecker([blocking], files, 'confirmed');
  assert.equal(confirmed[0].status, 'confirmed');
  assert.equal(confirmed[0].checkedLine, 2);
  const unconfirmed = await runChecker([blocking], files, 'unconfirmed');
  assert.equal(unconfirmed[0].status, 'not_reproduced');
  assert.equal(unconfirmed[0].checkedReason, 'because');
  const mixed = await runChecker([lead, minor], files, 'unconfirmed');
  assert.deepEqual(mixed, [lead, minor]); // leads and below-gate findings are not re-checked
  const onError = await runChecker([blocking], files, 'CRASH');
  assert.equal(onError[0].status, 'lead'); // fail-safe: still blocks by default
});

test('checkFindings reports the usage of each checker call', async () => {
  const files = { 'a.js': "export const x=1;\nexport const y=2;\n" };
  const blocking = { file: 'a.js', line: 2, severity: 'major', category: 'security', message: 'm', status: 'lead' };
  const minor = { ...blocking, severity: 'minor' };
  const usage = [];
  await runChecker([blocking, minor], files, 'confirmed', usage);
  assert.equal(usage.length, 1); // the below-gate finding makes no call
  assert.equal(usage[0].inputTokens, 10);
  assert.equal(usage[0].costUsd, 0.0001);
});

test('checkFindings shows imports, importers and same-folder files, within a budget', async () => {
  const bin = mkdtempSync(path.join(os.tmpdir(), 'fake-check-'));
  const log = path.join(bin, 'prompt.txt');
  writeFileSync(path.join(bin, 'opencode'), `#!/usr/bin/env node
if (process.argv.includes('--help')) process.exit(0);
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(log)}, fs.readFileSync(0, 'utf8'));
console.log(JSON.stringify({ type: 'text', part: { text: '{"verdict":"unconfirmed","line":null,"reason":"guarded"}' } }));
`, { mode: 0o755 });
  const files = {
    'src/orders/orders.service.js': "import '../db.js';\nexport const ship = () => 1;\n",
    'src/db.js': 'DB_FILE\n',
    'src/app.js': "import './orders/orders.service.js';\nAPP_FILE\n",
    'src/orders/orders.routes.js': 'ROUTES_FILE\n',
    'src/other/huge.js': 'HUGE_FILE' + 'x'.repeat(70_000),
    'src/orders/huge.js': 'BIG_SIBLING' + 'x'.repeat(70_000),
  };
  const finding = { file: 'src/orders/orders.service.js', line: 2, severity: 'major', category: 'security', message: 'm', status: 'lead' };
  const saved = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = path.join(bin, 'opencode');
  try {
    const [checked] = await checkFindings([finding], { files, config: { model: 'x/y', severityGate: 'major', timeoutSeconds: 30 } });
    assert.equal(checked.status, 'not_reproduced');
    const prompt = readFileSync(log, 'utf8');
    for (const marker of ['DB_FILE', 'APP_FILE', 'ROUTES_FILE']) assert.ok(prompt.includes(marker), marker);
    assert.ok(!prompt.includes('HUGE_FILE')); // unrelated
    assert.ok(!prompt.includes('BIG_SIBLING')); // over the budget
    assert.match(prompt, /mounted or declared/);
    assert.match(prompt, /generic hardening/);
  } finally {
    process.env.OPENCODE_BIN = saved;
    rmSync(bin, { recursive: true, force: true });
  }
});

test('demotedFindings lists not_reproduced findings and the bug each would have caught', () => {
  const gt = { vulnerabilities: [{ id: 'B1', locations: [{ file: 'a.js', lines: [10, 12] }] }], decoys: [] };
  const findings = [
    { file: 'a.js', line: 11, severity: 'major', category: 'security', message: 'lost', status: 'not_reproduced', checkedReason: 'r' },
    { file: 'b.js', line: 1, severity: 'major', category: 'security', message: 'noise', status: 'not_reproduced' },
    { file: 'a.js', line: 11, severity: 'major', category: 'security', message: 'kept', status: 'confirmed' },
  ];
  const demoted = demotedFindings(findings, gt, { window: 3, version: 'vulnerable', run: 2, claims: false });
  assert.deepEqual(demoted.map((d) => [d.message, d.vuln, d.run, d.reason]), [['lost', 'B1', 2, 'r'], ['noise', null, 2, null]]);
});

test('checkFindings leaves a finding a lead when the checker reply is unparseable', async () => {
  const files = { 'a.js': 'export const x=1;\n' };
  const blocking = { file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', status: 'lead' };
  const out = await runChecker([blocking], files, 'not json');
  assert.equal(out[0].status, 'lead');
});

test('run page separates leads from blocking findings', () => {
  const js = readFileSync('src/public/run.js', 'utf8');
  const html = readFileSync('src/public/run.html', 'utf8');
  assert.match(html, /id="leads-panel"/);
  assert.match(html, /id="leads"/);
  assert.match(html, /Leads \(not blocking\)/);
  assert.match(js, /\$\('leads'\)/);
  assert.match(js, /checkedReason/);
  const m = js.match(/function splitByStatus[\s\S]*?\n}\n/);
  assert.ok(m, 'run.js defines splitByStatus');
  const splitByStatus = new Function(`${m[0]}; return splitByStatus;`)();
  const a = { status: 'lead', category: 'security' }, b = { status: 'not_reproduced', category: 'security' }, c = { category: 'security' };
  const d = { status: 'confirmed', category: 'security' }, e = { status: 'lead', category: 'style' };
  const r = splitByStatus([a, b, c, d, e], {});
  assert.deepEqual(r.blocking, [a, c, d]); // missing status is unverified, still blocks
  assert.deepEqual(r.leads, [b, e]);
  const strict = splitByStatus([a, d], { proofGate: true });
  assert.deepEqual(strict.blocking, [d]);
});

test('run page shows suppressed findings without lead styling', () => {
  const js = readFileSync('src/public/run.js', 'utf8');
  const m = js.match(/function renderFileGroups[\s\S]*?\n}\n/);
  assert.ok(m, 'run.js defines renderFileGroups');
  const render = new Function('escapeHtml', 'severityChips', 'countBySeverity', `${m[0]}; return renderFileGroups;`)(
    (v) => String(v).replace(/</g, '&lt;'), () => '', () => ({}));
  const f = { file: 'a.js', line: 2, severity: 'major', category: 'security', message: '<m>', checkedReason: 'not proven',
    suppressed: { by: 'inline', reason: '<why>' } };
  const html = render([f], 'suppressed');
  assert.doesNotMatch(html, /class="finding major lead"/);
  assert.doesNotMatch(html, /why a lead/);
  assert.match(html, /suppressed ›<\/span> inline — &lt;why>/);
  assert.match(render([{ ...f, suppressed: undefined }], 'lead'), /class="finding major lead"[\s\S]*why a lead/);
  assert.match(js, /renderFileGroups\(list, 'suppressed'\)/);
});

const B = (o) => ({ file: 'a.js', line: 5, severity: 'major', category: 'security', message: 'm', ...o });
const cfg = (o) => ({ severityGate: 'major', securityOnly: true, proofGate: false, ...o });

test('blocksGate: default (proofGate off) matches P2① — lead blocks, not_reproduced does not', () => {
  assert.equal(blocksGate(B({ status: 'lead' }), cfg()), true);
  assert.equal(blocksGate(B({ status: 'confirmed' }), cfg()), true);
  assert.equal(blocksGate(B({ status: 'not_reproduced' }), cfg()), false);
  assert.equal(blocksGate(B({ status: 'not_testable' }), cfg()), false);
  assert.equal(blocksGate(B({ status: 'dismissed' }), cfg()), false);
  assert.equal(blocksGate(B({ status: 'lead', severity: 'minor' }), cfg()), false); // below gate
  assert.equal(blocksGate(B({ status: 'lead', category: 'style' }), cfg()), false); // out of scope
  assert.equal(blocksGate(B({ status: 'lead', category: 'style' }), cfg({ securityOnly: false })), true);
});

test('blocksGate: legacy/absent status maps to preserve P2①', () => {
  assert.equal(blocksGate(B({ status: 'blocking' }), cfg()), true);   // legacy blocking → lead → blocks
  assert.equal(blocksGate(B({}), cfg()), true);                        // absent → lead → blocks
  assert.equal(blocksGate(B({ status: 'lead' /* legacy meaning demoted */ }), cfg()), true); // new lead blocks
});

test('blocksGate: strict proofGate blocks only confirmed', () => {
  assert.equal(blocksGate(B({ status: 'confirmed' }), cfg({ proofGate: true })), true);
  assert.equal(blocksGate(B({ status: 'lead' }), cfg({ proofGate: true })), false);
  assert.equal(blocksGate(B({ status: 'not_reproduced' }), cfg({ proofGate: true })), false);
});

const parse1 = (f) => parseFindings(JSON.stringify({ findings: [f] }), ['a.js']).findings[0];

test('normalizeFinding adds schema fields with safe defaults', () => {
  const f = parse1({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm',
    cwe: 'CWE-862', owasp: 'API1:2023', cvss: 7.5 });
  assert.equal(f.status, 'lead');
  assert.equal(f.cwe, 'CWE-862');
  assert.equal(f.owasp, 'API1:2023');
  assert.equal(f.cvss, 7.5);
  assert.equal(f.evidence, null);
  assert.equal(f.proof, null);
  assert.equal(typeof f.id, 'string');
  const bad = parse1({ file: 'a.js', line: 1, severity: 'major', message: 'm', cwe: 42, cvss: 'high' });
  assert.equal(bad.cwe, null);
  assert.equal(bad.cvss, null);
  for (const v of [11, -1, NaN, Infinity]) {
    assert.equal(parse1({ file: 'a.js', line: 1, severity: 'major', message: 'm', cvss: v }).cvss, null, `cvss ${v}`);
  }
});

test('finding id is stable across line-number rewording and distinct otherwise', () => {
  const base = { file: 'a.js', line: 1, severity: 'major', category: 'security' };
  const a = parse1({ ...base, message: 'BOLA at line 25' });
  const b = parse1({ ...base, message: 'BOLA at line 31' });   // only digits differ
  const c = parse1({ ...base, message: 'SSRF in fetch' });
  assert.equal(a.id, b.id);
  assert.notEqual(a.id, c.id);
  const parse2 = (f) => parseFindings(JSON.stringify({ findings: [f] }), ['a.js', 'b.js']).findings[0];
  const m = { ...base, message: 'BOLA at line 25' };
  assert.notEqual(parse2(m).id, parse2({ ...m, file: 'b.js' }).id);               // file differs
  assert.notEqual(parse2(m).id, parse2({ ...m, category: 'bug' }).id);            // category/rule differs
});

test('the JSON contract asks for cwe/owasp/cvss', () => {
  const p = batchReviewPrompt({ files: [{ path: 'a.js', content: 'x' }], contextText: '' });
  assert.match(p, /cwe/i);
  assert.match(p, /owasp/i);
  assert.match(p, /cvss/i);
});

const buildReportFor = (findings, config) =>
  buildReport({ mode: 'test', meta: {}, results: [{ label: 'x', findings, summary: '' }], config });

test('applyFindingPolicy marks test-file findings not_testable', () => {
  const out = applyFindingPolicy([{ file: 'x.test.js', line: 1, severity: 'major', category: 'security', message: 'm', status: 'lead' }]);
  assert.equal(out[0].status, 'not_testable');
});

test('checkFindings sets confirmed/proof/evidence, not_reproduced, and is fail-safe to lead', async () => {
  const files = { 'a.js': 'export const x=1;\n' };
  const f = () => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', status: 'lead' });
  const confirmed = (await runChecker([f()], files, 'confirmed'))[0];
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.proof.method, 'checking-pass');
  assert.equal(confirmed.proof.line, 2);
  assert.match(confirmed.evidence.snippet, /export const x=1;/);
  assert.equal((await runChecker([f()], files, 'unconfirmed'))[0].status, 'not_reproduced');
  assert.equal((await runChecker([f()], files, 'CRASH'))[0].status, 'lead'); // fail-safe
});

test('report gate uses blocksGate: default blocks lead not not_reproduced; strict blocks only confirmed', () => {
  const mk = (status) => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', status });
  const gate = (findings, over) => buildReportFor(findings, { severityGate: 'major', securityOnly: true, proofGate: false, ...over }).gateFailed;
  assert.equal(gate([mk('lead')]), true);
  assert.equal(gate([mk('not_reproduced')]), false);
  assert.equal(gate([mk('lead')], { proofGate: true }), false);
  assert.equal(gate([mk('confirmed')], { proofGate: true }), true);
});

test('eval matcher credits via blocksGate (not_reproduced is not a hit, lead is)', () => {
  const gt = { vulnerabilities: [{ id: 'B1', class: 'access-control', difficulty: 'basic', locations: [{ file: 'a.js', lines: [1, 1] }] }], decoys: [] };
  const f = (status) => ({ file: 'a.js', line: 1, severity: 'major', category: 'security', message: 'm', status });
  assert.deepEqual(matchReport([f('lead')], gt, { claims: false }).caughtVulnIds, ['B1']);
  assert.deepEqual(matchReport([f('not_reproduced')], gt, { claims: false }).caughtVulnIds, []);
});

test('parseIgnores reads trailing and line-above markers with category and reason', () => {
  const src = [
    '// review-ignore: security -- validated upstream',
    'query(sql);',
    'run(cmd); # review-ignore -- fixture',
    '/* review-ignore */',
    '',
    'eval(x);',
  ].join('\n');
  assert.deepEqual(parseIgnores(src), [
    { code: 'query(sql);', category: 'security', reason: 'validated upstream' },
    { code: 'run(cmd); # review-ignore -- fixture', category: null, reason: 'fixture' },
    { code: '', category: null, reason: '' }, // applies to the blank line only
  ]);
});

test('parseIgnores treats a leading -- as a comment opener', () => {
  assert.deepEqual(parseIgnores('-- review-ignore: security -- reason\nSELECT 1;'), [
    { code: 'SELECT 1;', category: 'security', reason: 'reason' },
  ]);
});

test('normalizeCode collapses CRLF and whitespace and masks secrets', () => {
  assert.equal(normalizeCode("  const  k = 'AKIAIOSFODNN7EXAMPLE';\r"), "const k = '[REDACTED aws-access-key]';");
});

test('parseBaseline rejects malformed files with a ConfigError naming the file', () => {
  assert.deepEqual(parseBaseline(null, '.review-baseline.json'), []);
  for (const bad of ['{', '{"version":2,"entries":[]}', '{"version":1}', '{"version":1,"entries":[{"file":"a.js"}]}']) {
    assert.throws(() => parseBaseline(bad, '.review-baseline.json'), (e) => e instanceof ConfigError && /\.review-baseline\.json/.test(e.message));
  }
});

function suppressRepo(t, files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'oc-suppress-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) writeFileSync(path.join(root, rel), content);
  return root;
}
const sf = (over) => ({ file: 'a.js', line: 3, category: 'security', severity: 'critical', ...over });

test('applySuppressions matches baseline entries after the line moves and lists stale ones', (t) => {
  const baseline = JSON.stringify({ version: 1, entries: [
    { file: 'a.js', category: 'security', code: 'query(sql);', reason: 'fixture' },
    { file: 'a.js', category: 'security', code: 'gone();', reason: '' },
  ] });
  const root = suppressRepo(t, { 'a.js': 'x;\ny;\nquery(sql);\n', '.review-baseline.json': baseline });
  const input = [sf()];
  const { findings, suppression } = applySuppressions(input, { repoRoot: root, trusted: null, mode: 'local' });
  assert.deepEqual(findings[0].suppressed, { by: 'baseline', reason: 'fixture' });
  assert.equal(input[0].suppressed, undefined);
  assert.equal(suppression.suppressedCount, 1);
  assert.deepEqual(suppression.staleBaseline, [{ file: 'a.js', category: 'security', code: 'gone();', reason: '' }]);
});

test('applySuppressions: a category-qualified marker leaves other categories alone', (t) => {
  const root = suppressRepo(t, { 'a.js': 'x;\n// review-ignore: security -- ok\nquery(sql);\n' });
  const { findings } = applySuppressions([sf(), sf({ category: 'bug' })], { repoRoot: root, trusted: null, mode: 'local' });
  assert.deepEqual(findings[0].suppressed, { by: 'inline', reason: 'ok' });
  assert.equal(findings[1].suppressed, undefined);
});

test('applySuppressions: in ci, a head-only marker is pending and a base marker applies after code moved', (t) => {
  const head = suppressRepo(t, { 'a.js': 'x;\ny;\n// review-ignore -- why\nquery(sql);\nother();\n', 'b.js': '// review-ignore -- moved\nz();\n' });
  const base = { 'a.js': 'query(sql);\n', 'b.js': 'q();\n// review-ignore\nz();\n' };
  const trusted = { read: (rel) => base[rel] ?? null };
  const { findings, suppression } = applySuppressions(
    [sf({ line: 4 }), sf({ file: 'b.js', line: 2 })], { repoRoot: head, trusted, mode: 'ci' });
  // a.js has no marker in the base: pending. b.js has one in the base: suppressed.
  assert.equal(findings[0].suppressed, undefined);
  assert.deepEqual(findings[1].suppressed, { by: 'inline', reason: '' });
  assert.deepEqual(suppression.pendingSuppressions, [{ file: 'a.js', category: 'security', code: 'query(sql);', reason: 'why' }]);
});

test('applySuppressions: an empty code never matches, and a marker category ignores case', (t) => {
  const baseline = JSON.stringify({ version: 1, entries: [{ file: 'a.js', category: 'bug', code: '', reason: '' }] });
  const root = suppressRepo(t, {
    'a.js': 'x;\n// review-ignore\n\n// review-ignore: Security -- ok\nquery(sql);\n// review-ignore\n',
    '.review-baseline.json': baseline,
  });
  const { findings, suppression } = applySuppressions(
    [sf({ line: 3 }), sf({ line: 3, category: 'bug' }), sf({ line: 5 })], { repoRoot: root, trusted: null, mode: 'local' });
  // The markers on lines 2 and 6 point at a blank line and past the end; the baseline entry has no code.
  assert.equal(findings[0].suppressed, undefined);
  assert.equal(findings[1].suppressed, undefined);
  assert.deepEqual(findings[2].suppressed, { by: 'inline', reason: 'ok' });
  assert.equal(suppression.suppressedCount, 1);
});

test('writeBaseline skips findings already suppressed inline and blank lines', (t) => {
  const root = suppressRepo(t, { 'a.js': '// review-ignore\nquery(sql);\n\nrun(cmd);\n' });
  writeBaseline(root, [
    sf({ line: 2, suppressed: { by: 'inline', reason: '' } }),
    sf({ line: 3 }),
    sf({ line: 4 }),
  ], []);
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, '.review-baseline.json'), 'utf8')).entries,
    [{ file: 'a.js', category: 'security', code: 'run(cmd);', reason: '' }]);
});

test('applySuppressions: in ci without a base, suppressions are off', (t) => {
  const root = suppressRepo(t, { 'a.js': 'x;\n// review-ignore\nquery(sql);\n' });
  const input = [sf()];
  const { findings, suppression } = applySuppressions(input, { repoRoot: root, trusted: null, mode: 'ci' });
  assert.equal(suppression.off, true);
  assert.equal(findings, input);
});

test('applySuppressions never reads outside the repository and skips bad lines', (t) => {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'oc-suppress-out-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'repo');
  mkdirSync(root);
  writeFileSync(path.join(parent, 'outside.js'), '// review-ignore\nquery(sql);\n');
  writeFileSync(path.join(root, 'a.js'), 'x;\ny;\nquery(sql);\n');
  symlinkSync(path.join(parent, 'outside.js'), path.join(root, 'link.js'));
  const bad = [
    sf({ file: '../outside.js', line: 2 }), sf({ file: '/etc/hosts', line: 1 }), sf({ file: 'link.js', line: 2 }),
    sf({ line: null }), sf({ line: 0 }), sf({ line: 999 }),
  ];
  const { findings, suppression } = applySuppressions(bad, { repoRoot: root, trusted: null, mode: 'local' });
  assert.ok(findings.every((x) => x.suppressed === undefined));
  assert.equal(suppression.suppressedCount, 0);
  assert.equal(headLine(root, '../outside.js', 2), null);
  assert.equal(headLine(root, 'a.js', 3), 'query(sql);');
  assert.equal(headLine(root, 'a.js', 4), null);
});

test('parseIgnores: a trailing marker on a line starting with --, # or /* targets its own line', () => {
  for (const line of ['--i; // review-ignore', '#include <a.h> // review-ignore', '/* a */ run(); // review-ignore']) {
    assert.deepEqual(parseIgnores(`${line}\nnext();`), [{ code: normalizeCode(line), category: null, reason: '' }], line);
  }
});

test('applySuppressions: a CRLF base marker applies to an LF head after the code moved', (t) => {
  const root = suppressRepo(t, { 'a.js': 'x;\ny;\nquery(sql);\n' });
  const base = { 'a.js': '// review-ignore -- crlf\r\nquery(sql);\r\n' };
  const { findings } = applySuppressions([sf()], { repoRoot: root, trusted: { read: (rel) => base[rel] ?? null }, mode: 'ci' });
  assert.deepEqual(findings[0].suppressed, { by: 'inline', reason: 'crlf' });
});

test('applySuppressions: a pending suppression never carries the raw secret', (t) => {
  const root = suppressRepo(t, { 'a.js': "// review-ignore -- fixture\nconst k = 'AKIAIOSFODNN7EXAMPLE';\n" });
  const { suppression } = applySuppressions([sf({ line: 2 })], { repoRoot: root, trusted: { read: () => null }, mode: 'ci' });
  assert.equal(suppression.pendingSuppressions.length, 1);
  assert.equal(suppression.pendingSuppressions[0].code, "const k = '[REDACTED aws-access-key]';");
  assert.ok(!JSON.stringify(suppression).includes('AKIAIOSFODNN7EXAMPLE'));
});

test('refineFindings suppresses raw findings before merging, so only the suppressed one stops counting', async (t) => {
  const root = suppressRepo(t, { 'a.js': 'x;\nquery(sql); // review-ignore -- accepted\ny;\nexec(req.query.cmd);\n' });
  const raw = [
    sf({ line: 2, severity: 'critical', message: 'old' }),
    sf({ line: 4, severity: 'major', message: 'new' }),
    sf({ line: 3, severity: 'minor', category: 'style', message: 'style' }),
  ];
  const suppress = (list) => applySuppressions(list, { repoRoot: root, trusted: null, mode: 'local' });
  const { findings, suppression } = await refineFindings([{ label: 'x', findings: raw }], { files: {}, config: { checkFindings: false }, suppress });
  assert.equal(findings.length, 3);
  assert.equal(suppression.suppressedCount, 1);
  const config = { severityGate: 'major', securityOnly: true, proofGate: false };
  const report = buildReport({ mode: 'test', meta: {}, results: [], findings, suppression, config });
  assert.equal(report.suppressedCount, 1);
  assert.equal(report.totalFindings, 2);
  assert.equal(report.maxSeverity, 'major');
  assert.equal(report.leadCount, 1);
  assert.equal(report.gateFailed, true);
  assert.equal(buildReport({ mode: 'test', meta: {}, results: [], findings, suppression, config: { ...config, severityGate: 'critical' } }).gateFailed, false);
});

test('a suppressed finding does not fail the gate and is listed with its reason', () => {
  const config = { model: 'm', severityGate: 'major' };
  const f = { file: 'a.js', line: 1, severity: 'critical', category: 'security', message: 'sqli', status: 'confirmed' };
  assert.equal(blocksGate({ ...f, suppressed: { by: 'inline', reason: 'fixture' } }, config), false);
  const report = buildReport({ mode: 'ci', meta: {}, results: [], config,
    findings: [{ ...f, suppressed: { by: 'inline', reason: 'fixture' } }],
    suppression: { off: false, suppressedCount: 1, staleBaseline: [], pendingSuppressions: [] } });
  assert.equal(report.gateFailed, false);
  assert.equal(report.totalFindings, 0);
  assert.equal(report.counts.critical, 0);
  assert.equal(report.suppressedCount, 1);
  assert.equal(report.findings.length, 1);
  const md = renderMarkdown(report);
  assert.match(md, /## Suppressed \(1\)/);
  assert.match(md, /\*\*Suppressed:\*\* inline — fixture/);
  assert.match(md, /Plus 1 suppressed\./);
  assert.doesNotMatch(md, /## Findings/);
  assert.doesNotMatch(md, /## Leads/);
});

test('the report prints pending suppressions as a baseline entry to paste, and stale entries', () => {
  const config = { model: 'm', severityGate: 'major' };
  const report = buildReport({ mode: 'ci', meta: {}, results: [], config, findings: [],
    suppression: { off: true, suppressedCount: 0,
      pendingSuppressions: [{ file: 'a.js', category: 'security', code: 'query(sql);', reason: 'fixture' }],
      staleBaseline: [{ file: 'b.js', category: 'bug', code: 'gone();', reason: '' }] } });
  assert.equal(report.suppressionsOff, true);
  const md = renderMarkdown(report);
  assert.match(md, /## Suppressions not yet on the base branch \(1\)/);
  assert.match(md, /```json[\s\S]*"code": "query\(sql\);"[\s\S]*```/);
  assert.match(md, /## Stale baseline entries \(1\)/);
  assert.match(md, /`b\.js` · bug · `gone\(\);`/);
  assert.match(md, /\*\*Suppressions:\*\* off \(no base to read them from\)\./);
});

test('--write-baseline writes a sorted, stable baseline that the next scan honours', { timeout: 30000 }, (t) => {
  const { root, repo, env } = fixture(t);
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  writeFileSync(path.join(repo, 'b.js'), 'query(b);\n');
  writeFileSync(path.join(repo, 'a.js'), 'query(a);\n');
  const findings = JSON.stringify([
    { severity: 'critical', file: 'b.js', line: 1, category: 'security', message: 'SQL injection' },
    { severity: 'critical', file: 'a.js', line: 1, category: 'security', message: 'SQL injection' },
  ]);
  const scan = (...args) => spawnSync(process.execPath, ['src/cli.js', 'scan', repo, ...args], {
    env: { ...env, REPORT_DIR: reports, MOCK_STANDALONE: '0', MOCK_REPLY: '', MOCK_FINDINGS: findings },
    encoding: 'utf8',
    timeout: 15000,
  });
  const file = path.join(repo, '.review-baseline.json');

  assert.equal(scan().status, 1);
  const first = scan('--write-baseline');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /\[OpenCodeReviewer\] baseline written: .*\.review-baseline\.json \(\+2, -0, 2 total\)/);
  const text = readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(text), {
    version: 1,
    entries: [
      { file: 'a.js', category: 'security', code: 'query(a);', reason: '' },
      { file: 'b.js', category: 'security', code: 'query(b);', reason: '' },
    ],
  });
  assert.ok(text.endsWith('\n'));
  assert.equal(scan('--write-baseline').status, 0);
  assert.equal(readFileSync(file, 'utf8'), text);

  const next = scan();
  assert.equal(next.status, 0, next.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(reports, 'review-report.json'), 'utf8')).suppressedCount, 2);
});

test('--write-baseline keeps reasons, drops stale entries and never writes a secret', { timeout: 30000 }, (t) => {
  const { root, repo, env } = fixture(t);
  const reports = path.join(root, 'reports');
  mkdirSync(reports);
  writeFileSync(path.join(repo, 'a.js'), 'query(a);\n');
  writeFileSync(path.join(repo, 'k.js'), "const k = 'AKIAIOSFODNN7EXAMPLE';\n");
  const file = path.join(repo, '.review-baseline.json');
  writeFileSync(file, JSON.stringify({
    version: 1,
    entries: [
      { file: 'a.js', category: 'security', code: 'query(a);', reason: 'accepted' },
      { file: 'gone.js', category: 'security', code: 'old();', reason: 'stale' },
    ],
  }));
  const findings = JSON.stringify([
    { severity: 'critical', file: 'a.js', line: 1, category: 'security', message: 'SQL injection' },
    { severity: 'critical', file: 'k.js', line: 1, category: 'security', message: 'Hardcoded key' },
  ]);
  const run = spawnSync(process.execPath, ['src/cli.js', 'scan', repo, '--write-baseline'], {
    env: { ...env, REPORT_DIR: reports, MOCK_STANDALONE: '0', MOCK_REPLY: '', MOCK_FINDINGS: findings },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\(\+1, -1, 2 total\)/);
  const text = readFileSync(file, 'utf8');
  assert.ok(!text.includes('AKIAIOSFODNN7EXAMPLE'));
  const entries = JSON.parse(text).entries;
  assert.deepEqual(entries.map((e) => [e.file, e.reason]), [['a.js', 'accepted'], ['k.js', '']]);
  assert.match(entries[1].code, /\[REDACTED aws-access-key\]/);
});

test('--write-baseline with --dry-run is rejected', (t) => {
  const { repo, env } = fixture(t);
  for (const cmd of ['scan', 'ci']) {
    const run = spawnSync(process.execPath, ['src/cli.js', cmd, repo, '--write-baseline', '--dry-run'], { env, encoding: 'utf8' });
    assert.equal(run.status, 2, `${cmd}: ${run.stderr}`);
    assert.match(run.stderr, /--write-baseline/);
  }
});

test('opencodeBin uses the bundled opencode-ai, not PATH', () => {
  const bin = opencodeBin({ PATH: '/opt/homebrew/bin' });
  assert.ok(path.isAbsolute(bin));
  assert.match(bin, /opencode-ai[\\/]bin[\\/]opencode/);
  assert.ok(existsSync(bin));
});

test('opencodeBin honours OPENCODE_BIN', () => {
  assert.equal(opencodeBin({ OPENCODE_BIN: '/x/opencode' }), '/x/opencode');
  assert.notEqual(opencodeBin({ OPENCODE_BIN: '' }), '');
});

test('a missing OpenCode binary says to run npm install and is not retryable', async () => {
  const saved = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = path.join(os.tmpdir(), 'no-such-opencode');
  try {
    const result = await runOpenCode('hi', 'x/y', { timeoutSeconds: 5 });
    assert.match(result.error, /npm install/);
    assert.equal(result.retryable, false);
  } finally {
    if (saved === undefined) delete process.env.OPENCODE_BIN; else process.env.OPENCODE_BIN = saved;
  }
});

// A temp git repo for scripts/release-image.sh, with a fake `docker` that logs its arguments.
function releaseRepo(t, { tag = true, dirty = false, untracked = false, laterCommit = false, dockerExit = 0 } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'release-image-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'docker.log');
  mkdirSync(path.join(repo, 'sub'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexit ${dockerExit}\n`, { mode: 0o755 });
  writeFileSync(path.join(repo, 'package.json'), '{"version":"1.0.0"}\n');
  writeFileSync(path.join(repo, 'sub', 'a.txt'), 'a\n');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'init');
  if (tag) git('tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
  if (laterCommit) git('commit', '-q', '--allow-empty', '-m', 'later');
  if (dirty) writeFileSync(path.join(repo, 'sub', 'a.txt'), 'changed\n');
  if (untracked) writeFileSync(path.join(repo, 'new.txt'), 'x\n');
  const run = spawnSync('bash', [path.resolve('scripts/release-image.sh')], {
    cwd: path.join(repo, 'sub'),
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  });
  return { run, repo, docker: existsSync(log) ? readFileSync(log, 'utf8') : null };
}

test('release-image refuses a dirty tree', (t) => {
  const { run, docker } = releaseRepo(t, { dirty: true });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /clean/);
  assert.equal(docker, null);
});

test('release-image refuses untracked files', (t) => {
  const { run, docker } = releaseRepo(t, { untracked: true });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /clean/);
  assert.equal(docker, null);
});

test('release-image refuses when HEAD is not v1.0.0', (t) => {
  const { run, docker } = releaseRepo(t, { tag: false });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /v1\.0\.0/);
  assert.equal(docker, null);
});

test('release-image refuses a v1.0.0 tag on another commit', (t) => {
  const { run, docker } = releaseRepo(t, { laterCommit: true });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /v1\.0\.0/);
  assert.equal(docker, null);
});

test('release-image builds both platforms and pushes both tags', (t) => {
  const { run, repo, docker } = releaseRepo(t);
  assert.equal(run.status, 0, run.stderr);
  for (const part of ['buildx build', '--platform linux/amd64,linux/arm64',
    '-t ghcr.io/abbousaad/opencodereviewer:1.0.0', '-t ghcr.io/abbousaad/opencodereviewer:latest', '--push']) {
    assert.ok(docker.includes(part), part);
  }
  assert.equal(docker.trim().split(' ').at(-1), repo);
  assert.match(run.stdout, /Pushed/);
});

test('release-image fails when docker fails', (t) => {
  const { run } = releaseRepo(t, { dockerExit: 1 });
  assert.equal(run.status, 1);
  assert.doesNotMatch(run.stdout, /pushed/i);
});

test('the CHANGELOG top entry and the README image match package.json', () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(version, '1.0.0');
  assert.equal(readFileSync('CHANGELOG.md', 'utf8').match(/^## \[(\d+\.\d+\.\d+)\]/m)?.[1], version);
  assert.ok(readFileSync('README.md', 'utf8').includes(`ghcr.io/abbousaad/opencodereviewer:${version}`));
});

test('the landing page names only the package.json version', () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const page = readFileSync('docs/index.html', 'utf8');
  const tags = [...page.matchAll(/opencodereviewer:(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
  assert.ok(tags.length > 0);
  assert.deepEqual([...new Set(tags)], [version]);
  const labels = [...page.matchAll(/\bv(\d+\.\d+\.\d+)\b/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(labels)], [version]);
});

test('release-image refuses to run outside a git repository', (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'release-nogit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'docker.log');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
  writeFileSync(path.join(root, 'package.json'), '{"version":"1.0.0"}\n');
  const run = spawnSync('bash', [path.resolve('scripts/release-image.sh')], {
    cwd: root,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GIT_CEILING_DIRECTORIES: path.dirname(root) },
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
  assert.equal(existsSync(log), false);
  assert.doesNotMatch(run.stdout, /pushed/i);
});
