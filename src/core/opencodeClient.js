import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import path from 'node:path';
import { ROOT } from './config.js';
import { maskSecrets } from './secrets.js';

const execFileP = promisify(execFile);
let runOptions;
let extraEnv = () => ({});

/** Add variables to every OpenCode run, such as provider keys saved in the dashboard. */
export function setExtraEnv(getEnv) {
  extraEnv = getEnv;
}

export const DEFAULT_TIMEOUT_SECONDS = 300;

let bundledBin;

/**
 * The OpenCode binary to run: OPENCODE_BIN when set, otherwise the one from
 * the pinned `opencode-ai` dependency, never an `opencode` found on PATH.
 */
export function opencodeBin(env = process.env) {
  if (env.OPENCODE_BIN) return env.OPENCODE_BIN;
  if (!bundledBin) {
    const require = createRequire(import.meta.url);
    let manifest;
    try {
      manifest = require.resolve('opencode-ai/package.json');
    } catch {
      // Not installed: this path does not exist, so the run reports how to fix it.
      return path.join(ROOT, 'node_modules', '.bin', 'opencode');
    }
    const { bin } = require(manifest);
    bundledBin = path.resolve(path.dirname(manifest), typeof bin === 'string' ? bin : bin.opencode);
  }
  return bundledBin;
}

/**
 * Run one headless OpenCode request with the model selected for this review.
 * `retryable` is set when the process timed out or exited with an error, as
 * opposed to a cancel or a missing opencode binary.
 */
export async function runOpenCode(prompt, model, { signal, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS, agent = 'review' } = {}) {
  const env = { ...process.env, ...extraEnv() };
  delete env.REVIEW_PASSWORD;
  if (!env.OPENCODE_CONFIG) {
    env.OPENCODE_CONFIG = path.join(ROOT, 'opencode.json');
  }
  const timeout = timeoutSeconds * 1000;
  const bin = opencodeBin(env);
  let stdout = '';
  let failure;
  let retryable = false;
  try {
    // OpenCode 1.x runs privately by default. OpenCode 2.x exposes this flag.
    // Parallel batches share one check; a failed check is retried next time.
    runOptions ??= execFileP(bin, ['run', '--help'], { env, timeout })
      .then(({ stdout }) => (/^\s*--standalone\b/m.test(stdout) ? ['--standalone'] : []))
      .catch((err) => {
        runOptions = undefined;
        throw err;
      });
    // The "review" and "check" agents in opencode.json has every tool denied: the prompt
    // already holds the code, and tools add tokens and let reviewed code
    // steer the agent. OpenCode 2.x reads opencode.json from the cwd.
    const args = ['run', ...(await runOptions), '--agent', agent, '--format', 'json', '-m', model];
    const invocation = execFileP(bin, args, {
      cwd: ROOT,
      env,
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      signal,
    });
    // Send the prompt on stdin: Linux caps one argument at 128 KiB (E2BIG).
    // A write error means OpenCode exited early, which the exit status reports.
    invocation.child.stdin.on('error', () => {});
    // Nothing reaches the model unmasked, whichever caller built the prompt.
    invocation.child.stdin.end(maskSecrets(prompt).text);
    ({ stdout } = await invocation);
  } catch (err) {
    // Node's error message can include the prompt from the command arguments.
    const detail = err.stderr?.trim().split('\n').slice(-3).join(' ');
    stdout = err.stdout || '';
    // execFile kills the process with SIGTERM when the timeout passes.
    const timedOut = err.killed && err.signal === 'SIGTERM' && !signal?.aborted;
    retryable = !signal?.aborted && err.code !== 'ENOENT';
    failure = signal?.aborted
      ? 'Cancelled.'
      : err.code === 'ENOENT'
        ? `opencode run failed: OpenCode not found at ${bin}; run npm install`
        : timedOut
          ? `opencode run timed out after ${timeoutSeconds} s`
          : `opencode run failed: ${detail || err.signal || err.code || 'unknown error'}`;
  }
  const result = parseRunOutput(stdout);
  // OpenCode 2.x prints no step_finish events; its session export has the usage.
  if (!result.steps && result.sessionId && !signal?.aborted) {
    const usage = await exportUsage(result.sessionId, { bin, env, timeout });
    if (usage) result.usage = usage;
  }
  delete result.steps;
  delete result.sessionId;
  result.error ??= failure;
  if (result.error) Object.assign(result.usage, { partial: true, tokensPartial: true });
  result.retryable = Boolean(failure) && retryable;
  return result;
}

function parseRunOutput(stdout) {
  const text = [];
  // partial: some token counts or prices are missing. tokensPartial: token counts only.
  const usage = { inputTokens: null, outputTokens: null, costUsd: null, partial: false, tokensPartial: false };
  const stepIds = new Set();
  let started = 0;
  let finished = 0;
  let lastReason;
  let error;
  let sessionId;

  for (const line of stdout.split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof event?.sessionID === 'string') sessionId ??= event.sessionID;
    if (event?.type === 'text' && typeof event.part?.text === 'string') text.push(event.part.text);
    if (event?.type === 'error') {
      const detail = event.error?.data?.message ?? event.error?.message;
      error = typeof detail === 'string' ? `OpenCode: ${detail}` : 'OpenCode reported a review error.';
    }
    if (event?.type === 'step_start') started += 1;
    if (event?.type !== 'step_finish' || !event.part) continue;

    const { id, tokens, cost, reason } = event.part;
    if (id && stepIds.has(id)) continue;
    if (id) stepIds.add(id);
    finished += 1;
    lastReason = reason;

    const input = [tokens?.input, tokens?.cache?.read ?? 0, tokens?.cache?.write ?? 0];
    const output = [tokens?.output, tokens?.reasoning ?? 0];
    if (input.every(isTokenCount) && output.every(isTokenCount)) {
      // OpenCode separates cached input and reasoning output from the base counts.
      usage.inputTokens = input.reduce((sum, count) => sum + count, usage.inputTokens ?? 0);
      usage.outputTokens = output.reduce((sum, count) => sum + count, usage.outputTokens ?? 0);
    } else {
      usage.tokensPartial = true;
    }
    // OpenCode can emit zero when it has no catalog price for a model.
    if (Number.isFinite(cost) && cost > 0) usage.costUsd = (usage.costUsd ?? 0) + cost;
    else usage.partial = true;
  }

  if (!finished || finished < started || lastReason === 'tool-calls') usage.tokensPartial = true;
  usage.partial ||= usage.tokensPartial;
  return { text: text.join('').trim(), usage, error, steps: finished, sessionId };
}

/** Session totals from `opencode session export`, or null when unavailable. */
async function exportUsage(sessionId, { bin, env, timeout }) {
  try {
    const args = ['session', 'export', ...(await runOptions), sessionId];
    const { stdout } = await execFileP(bin, args, { cwd: ROOT, env, timeout, maxBuffer: 32 * 1024 * 1024 });
    return measure(JSON.parse(stdout).info);
  } catch {
    return null;
  }
}

function measure({ tokens, cost } = {}) {
  const usage = { inputTokens: null, outputTokens: null, costUsd: null, partial: false, tokensPartial: false };
  const input = [tokens?.input, tokens?.cache?.read ?? 0, tokens?.cache?.write ?? 0];
  const output = [tokens?.output, tokens?.reasoning ?? 0];
  if (input.every(isTokenCount) && output.every(isTokenCount)) {
    usage.inputTokens = input.reduce((sum, count) => sum + count, 0);
    usage.outputTokens = output.reduce((sum, count) => sum + count, 0);
  } else {
    usage.tokensPartial = true;
  }
  if (Number.isFinite(cost) && cost > 0) usage.costUsd = cost;
  usage.partial = usage.tokensPartial || usage.costUsd == null;
  return usage;
}

function isTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function sumUsage(measurements) {
  const initial = measurements.length ? null : 0;
  const usage = { inputTokens: initial, outputTokens: initial, costUsd: initial, partial: false, tokensPartial: false };
  for (const measured of measurements) {
    usage.partial ||= !measured || measured.partial;
    // Older saved usage has no tokensPartial, so fall back to partial.
    usage.tokensPartial ||= !measured || (measured.tokensPartial ?? measured.partial);
    for (const field of ['inputTokens', 'outputTokens', 'costUsd']) {
      if (measured?.[field] != null) usage[field] = (usage[field] ?? 0) + measured[field];
    }
  }
  return {
    ...usage,
    totalTokens: usage.inputTokens == null ? null : usage.inputTokens + usage.outputTokens,
  };
}
