import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { loadConfig } from './config.js';
import { readSettings } from './settings.js';
import { buildBatches } from './batcher.js';
import { readContextFile } from './contextFile.js';
import { reviewBatch, runUnits } from './reviewer.js';
import { sumUsage } from './opencodeClient.js';
import { buildReport, priceUsage, truncationWarning } from './report.js';
import { batchContents, refineFindings } from './refine.js';
import { planScan, reviewScan } from './scan.js';
import { applySuppressions, readBaseline } from './suppress.js';
import { deleteRun, isRunId, loadAllRuns, loadRun, readUsage, recordUsage, saveRun } from './runs.js';

/**
 * Standalone review runs. Active runs (queued, running, cancelling) live in
 * memory with an event emitter for SSE subscribers. Every run is also saved
 * to disk, so finished runs survive restarts. At most `maxParallelReviews`
 * runs execute at once; the rest wait in a FIFO queue.
 */
const active = new Map();
const index = new Map();
const queue = [];
let running = 0;

const ACTIVE_STATUSES = ['queued', 'running', 'cancelling'];
const TERMINAL_EVENTS = ['complete', 'error', 'cancelled'];

export { TERMINAL_EVENTS };

/** Load saved runs. Runs that were active when the server stopped cannot resume. */
export function initRuns() {
  for (const run of loadAllRuns()) {
    if (ACTIVE_STATUSES.includes(run.status) || run.status === 'pending') {
      run.status = 'interrupted';
      run.error = 'The server stopped before this run finished.';
      run.finishedAt ??= new Date().toISOString();
      run.log = [...(run.log ?? []), { type: 'error', error: run.error, at: Date.now() }];
      saveRun(run);
    }
    index.set(run.id, summarize(run));
  }
  prune();
}

function limits() {
  try {
    const { maxParallelReviews, runsToKeep } = loadConfig({ settings: readSettings() });
    return { maxParallelReviews, runsToKeep };
  } catch {
    return { maxParallelReviews: 1, runsToKeep: 50 };
  }
}

/** A live run, or a saved one read from disk. */
export function getJob(id) {
  if (active.has(id)) return active.get(id);
  return isRunId(id) && index.has(id) ? loadRun(id) : null;
}

/** Lightweight summaries, newest first. */
export function listJobs() {
  for (const job of active.values()) index.set(job.id, summarize(job));
  return [...index.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function summarize(run) {
  const report = run.report;
  const position = run.status === 'queued' ? queue.indexOf(run.id) + 1 || null : null;
  return {
    id: run.id,
    repoRoot: run.repoRoot,
    repoId: run.repoId ?? null,
    repoName: run.repoName || path.basename(run.repoRoot),
    model: run.model,
    severityGate: run.severityGate,
    status: run.status,
    position,
    progress: run.progress,
    createdAt: run.createdAt,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    error: run.error ?? null,
    files: run.files ?? null,
    counts: report?.counts ?? null,
    totalFindings: report?.totalFindings ?? null,
    gateFailed: report ? report.gateFailed : null,
    reportStatus: report?.status ?? null,
    usage: report?.usage ?? null,
  };
}

/** Full view of one run for the results page. */
export function publicView(run) {
  return { ...summarize(run), report: run.report ?? null, log: run.log ?? [] };
}

/** The serializable part of a run. */
function record(job) {
  const { emitter, controller, config, retry, ...run } = job;
  return run;
}

function persist(job) {
  saveRun(record(job));
  index.set(job.id, summarize(job));
}

/** Queue a standalone review of `repoRoot` and start it when a slot is free. */
export function startReview({ repoRoot, overrides = {}, repoId = null, repoName = null }) {
  const id = randomUUID();
  const config = loadConfig({ repoRoot, settings: readSettings(), overrides });
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  const job = {
    id,
    repoRoot,
    repoId,
    repoName,
    model: config.model,
    severityGate: config.severityGate,
    status: 'queued',
    progress: { total: 0, done: 0, current: null },
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    files: null,
    report: null,
    error: null,
    log: [],
    config,
    emitter,
    controller: new AbortController(),
  };
  active.set(id, job);
  queue.push(id);
  persist(job);
  emit(job, { type: 'status', status: 'queued', position: queue.length });
  pump();
  return publicView(job);
}

function pump() {
  const { maxParallelReviews } = limits();
  while (running < maxParallelReviews && queue.length) {
    const job = active.get(queue.shift());
    running++;
    execute(job).finally(() => {
      running--;
      pump();
    });
  }
  queue.forEach((id, i) => {
    const job = active.get(id);
    emit(job, { type: 'status', status: 'queued', position: i + 1 });
  });
}

async function execute(job) {
  job.status = 'running';
  job.startedAt ??= new Date().toISOString();
  persist(job);
  emit(job, { type: 'status', status: 'running' });
  try {
    await (job.retry ? rerun(job) : run(job));
  } catch (err) {
    job.status = 'error';
    job.error = err?.message || String(err);
    emit(job, { type: 'error', error: job.error });
  }
  finish(job);
}

function finish(job) {
  job.finishedAt = new Date().toISOString();
  job.progress.current = null;
  if (job.retry?.usage) recordUsage(job.retry.usage, job.finishedAt, job.repoId, { newRun: false });
  else if (job.report && !job.retry) recordUsage(job.report.usage, job.finishedAt, job.repoId);
  persist(job);
  active.delete(job.id);
  job.emitter.removeAllListeners();
  prune();
}

/** The event log is saved without the report, which the run already holds. */
function emit(job, event) {
  const payload = { ...event, at: Date.now() };
  job.log.push(payload.report ? { ...payload, report: undefined } : payload);
  job.emitter.emit('event', payload);
}

/** Replay a run's saved events, putting the report back on the final one. */
export function replay(run) {
  return (run.log ?? []).map((ev) => (TERMINAL_EVENTS.includes(ev.type) && run.report ? { ...ev, report: run.report } : ev));
}

function progress(job) {
  return (p) => {
    if (p.phase === 'start') {
      job.progress.current = p.label;
      emit(job, { type: 'batch-start', index: p.index, total: p.total, label: p.label });
    } else {
      job.progress.done = p.completed;
      emit(job, {
        type: 'batch-done',
        index: p.index,
        completed: p.completed,
        total: p.total,
        label: p.label,
        findingCount: p.findingCount,
        error: p.error,
      });
    }
  };
}

async function run(job) {
  const { signal } = job.controller;
  const plan = await planScan(job.repoRoot, job.config);
  const { files, batches, truncated, context } = plan;
  job.files = files.length;
  job.progress.total = batches.length;
  emit(job, { type: 'plan', files: files.length, batches: batches.length });
  for (const message of job.config.warnings) emit(job, { type: 'warning', message });
  if (truncated.length) emit(job, { type: 'warning', message: truncationWarning(truncated) });
  if (!context.found) {
    emit(job, { type: 'warning', message: context.warning });
  }
  for (const file of context.paths) emit(job, { type: 'context', path: file });

  job.report = await reviewScan(plan, { config: job.config, signal, onProgress: progress(job) });
  job.status = signal.aborted ? 'cancelled' : 'completed';
  emit(job, { type: signal.aborted ? 'cancelled' : 'complete', report: job.report });
}

/**
 * Queue a retry of a finished run's failed batches, merged into its report.
 * The batches are rebuilt from `repoRoot` and matched by label, so a run
 * whose repository or batch settings changed is refused instead of merged
 * into the wrong report. Clipped batches would fail the same way, so they
 * are not retried. Returns { status, body } for the HTTP response.
 */
export async function retryJob(id, repoRoot) {
  if (active.has(id)) return { status: 409, body: { error: 'This run is still active.' } };
  const saved = isRunId(id) && index.has(id) ? loadRun(id) : null;
  if (!saved) return { status: 404, body: { error: 'job not found' } };
  const failed = new Set((saved.report?.errors ?? []).map((e) => e.label));
  if (saved.status !== 'completed' || !failed.size) {
    return { status: 409, body: { error: 'Only a finished run with failed batches can be retried.' } };
  }
  let config;
  let built;
  try {
    // Keep the run's own model and gate, so the merged report stays consistent.
    config = loadConfig({ repoRoot, settings: readSettings(), overrides: { model: saved.model, severityGate: saved.severityGate } });
    built = await buildBatches(repoRoot, config);
  } catch (err) {
    return { status: 409, body: { error: err.message } };
  }
  const reviewed = saved.report.meta?.reviewedFiles ?? [];
  const batches = built.batches.filter((b) => failed.has(b.label));
  if (built.files.length !== reviewed.length || built.files.some((f, i) => f !== reviewed[i]) || batches.length !== failed.size) {
    return { status: 409, body: { error: 'The repository or the batch settings changed since this run, so its failed batches cannot be matched. Start a new review instead.' } };
  }
  const retryable = batches.filter((b) => !b.truncated);
  if (!retryable.length) {
    return { status: 409, body: { error: 'The failed batches had lines clipped at the size limit and would fail again. Raise the size limit or exclude those files, then start a new review.' } };
  }
  if (active.has(id)) return { status: 409, body: { error: 'This run is still active.' } };

  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const job = {
    ...saved,
    status: 'queued',
    error: null,
    config,
    emitter,
    controller: new AbortController(),
    progress: { total: retryable.length, done: 0, current: null },
    retry: { batches: retryable, usage: null, total: saved.progress.total },
  };
  active.set(id, job);
  queue.push(id);
  emit(job, { type: 'retry', batches: retryable.length });
  persist(job);
  emit(job, { type: 'status', status: 'queued', position: queue.length });
  pump();
  return { status: 202, body: summarize(job) };
}

/** Run the batches queued by retryJob and merge their results into the report. */
async function rerun(job) {
  const { signal } = job.controller;
  const previous = job.report;
  const { batches, total } = job.retry;
  readBaseline({ repoRoot: job.repoRoot, trusted: null, mode: 'local' }); // a malformed one fails before any model call
  const context = readContextFile(job.repoRoot, job.config);
  const runnable = batches.map((b) => ({
    label: b.label,
    run: () => reviewBatch(b, { config: job.config, contextText: context.text, signal }),
  }));
  const results = (await runUnits(runnable, { concurrency: job.config.concurrency, signal, onProgress: progress(job) }))
    .filter(Boolean);
  const done = new Set(results.map((r) => r.label));
  // Retried batches get the same suppressions, policy and checking pass; earlier findings are already final.
  const suppress = (list) => applySuppressions(list, { repoRoot: job.repoRoot, trusted: null, mode: 'local' });
  const { findings: refined, checks } = await refineFindings(results, { files: batchContents(batches), config: job.config, signal, suppress });

  // Suppressions are matched again on every earlier finding, so one removed since the run no longer applies.
  const earlier = suppress(previous.findings.map(({ suppressed, ...finding }) => finding));
  const findings = [...earlier.findings, ...refined];
  const suppression = { ...earlier.suppression, suppressedCount: findings.filter((f) => f.suppressed).length };

  // The earlier findings and usage stay as one result; failed batches that
  // did not run again keep their error.
  job.report = buildReport({
    mode: previous.mode,
    meta: previous.meta,
    findings,
    suppression,
    results: [
      { label: 'previous', findings: previous.findings, usage: previous.usage, secretsMasked: previous.secretsMasked },
      ...previous.summaries.map((s) => ({ label: s.label, summary: s.summary })),
      ...previous.errors.filter((e) => !done.has(e.label)).map((e) => ({ label: e.label, error: e.error })),
      ...results,
      ...checks,
    ],
    contextWarning: previous.contextWarning,
    config: { ...job.config, prices: {} },
  });
  // The earlier usage was priced already; price the new calls on their own.
  job.retry.usage = priceUsage(sumUsage([...results, ...checks].map((r) => r.usage)), job.config);
  job.report.usage = sumUsage([previous.usage, job.retry.usage]);
  if (previous.usage?.priced || job.retry.usage.priced) job.report.usage.priced = 'settings';
  job.progress = { total, done: total, current: null };
  job.status = 'completed';
  emit(job, { type: 'complete', report: job.report });
}

/**
 * Cancel a run. A queued run is dropped at once; a running run starts no new
 * batches, stops the model calls in flight and keeps the findings so far.
 * Returns { status, body } for the HTTP response.
 */
export function cancelJob(id) {
  const job = active.get(id);
  if (!job) {
    return index.has(id)
      ? { status: 409, body: { error: 'This run has already finished.' } }
      : { status: 404, body: { error: 'job not found' } };
  }
  if (job.status === 'queued') {
    queue.splice(queue.indexOf(id), 1);
    job.status = 'cancelled';
    emit(job, { type: 'cancelled' });
    finish(job);
    pump();
  } else if (job.status === 'running') {
    job.status = 'cancelling';
    persist(job);
    emit(job, { type: 'status', status: 'cancelling' });
    job.controller.abort();
  }
  return { status: 202, body: summarize(job) };
}

/** Delete a finished run's saved record. The usage ledger keeps its cost. */
export function deleteJob(id) {
  if (active.has(id)) return { status: 409, body: { error: 'Cancel the run before deleting it.' } };
  if (!isRunId(id) || !index.has(id)) return { status: 404, body: { error: 'job not found' } };
  deleteRun(id);
  index.delete(id);
  return { status: 204 };
}

/** Keep the newest `runsToKeep` finished runs. */
function prune() {
  const { runsToKeep } = limits();
  const finished = [...index.values()]
    .filter((run) => !active.has(run.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const run of finished.slice(runsToKeep)) {
    deleteRun(run.id);
    index.delete(run.id);
  }
}

/** True while a run of this saved repo is queued or running. */
export function hasActiveRun(repoId) {
  return [...active.values()].some((job) => job.repoId === repoId);
}

/** Per-repo totals: spend from the ledger, the latest run from saved runs. */
export function repoActivity() {
  const { repos } = readUsage();
  const latest = {};
  for (const run of listJobs()) {
    if (run.repoId && !latest[run.repoId]) latest[run.repoId] = run;
  }
  return { spend: repos, latest };
}

/** Spend and run counts for the dashboard. */
export function stats() {
  const { allTime, months } = readUsage();
  const month = new Date().toISOString().slice(0, 7);
  const summaries = [...index.values()];
  return {
    allTime: { ...allTime, totalTokens: allTime.inputTokens + allTime.outputTokens },
    thisMonth: { month, ...(months[month] ?? { costUsd: 0, inputTokens: 0, outputTokens: 0, runs: 0, partial: false }) },
    savedRuns: summaries.length,
    running: summaries.filter((r) => r.status === 'running' || r.status === 'cancelling').length,
    queued: queue.length,
    limits: limits(),
  };
}
