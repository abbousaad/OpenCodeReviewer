import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { initAuth } from './core/auth.js';
import { setExtraEnv } from './core/opencodeClient.js';
import { providerEnv } from './core/settings.js';
import { DATA_DIR, ensureDataDir } from './core/store.js';
import { initRuns } from './core/jobs.js';
import authRouter, { csrfGuard, hostGuard, requireAuth } from './routes/auth.js';
import reviewRouter from './routes/review.js';
import reposRouter from './routes/repos.js';
import { initRepos } from './core/repos.js';
import settingsRouter from './routes/settings.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);

ensureDataDir();
initRuns();
initRepos();
const auth = initAuth();
setExtraEnv(providerEnv);

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  next();
});
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use(hostGuard);
app.use(express.json({ limit: '2mb' }));
app.use('/api', csrfGuard);
app.use(requireAuth);
app.use('/api/auth', authRouter);
app.use('/api', settingsRouter);
app.use('/api', reviewRouter);
app.use('/api', reposRouter);

// Read-only benchmark scoreboard: serves the eval harness's results JSON
// (scripts/eval/run.js writes them). The server never runs an eval.
const evalResultsDir = () => process.env.EVAL_RESULTS_DIR || path.join(__dirname, '..', 'benchmark', 'eval-results');
app.get('/api/benchmark', (req, res) => {
  const dir = evalResultsDir();
  let results = null;
  let history = [];
  try {
    results = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8'));
  } catch { /* no results yet → empty state */ }
  try {
    history = fs.readdirSync(dir)
      .filter((name) => name.endsWith('.json') && name !== 'latest.json')
      .sort()
      .map((name) => {
        // Expose each run's headline metrics so the page can draw a trend.
        try {
          const a = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).aggregate || {};
          return { name, recall: a.recall?.mean ?? null, precision: a.precision?.mean ?? null };
        } catch {
          return { name, recall: null, precision: null };
        }
      });
  } catch { /* no results dir yet */ }
  res.json({ results, history });
});
app.get('/benchmark', (req, res) => res.sendFile(path.join(__dirname, 'public', 'benchmark.html')));

app.use(express.static(path.join(__dirname, 'public')));

// Answer request errors with JSON instead of Express's HTML page, which shows
// stack traces unless NODE_ENV=production.
const bodyErrors = {
  'entity.parse.failed': 'Send a valid JSON body.',
  'entity.too.large': 'The request body is too large.',
};
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('[OpenCodeReviewer] request failed:', err);
  const fallback = status === 500 ? 'Internal server error.' : 'Bad request.';
  res.status(status).json({ error: bodyErrors[err.type] || fallback });
});

const server = app.listen(port, host, () => {
  const address = host === '::1' ? '[::1]' : host;
  console.log(`[OpenCodeReviewer] dashboard listening on http://${address}:${server.address().port}`);
  console.log('[OpenCodeReviewer] standalone batch review — mount a repo and point the UI at it.');
  if (auth.mustChangePassword) {
    console.log('[OpenCodeReviewer] ⚠️  Sign in as ocr-admin / ocr-admin and set a new password. ' +
      'Until then, anyone who can reach this port can do the same.');
  }
  console.log(`[OpenCodeReviewer] data directory: ${DATA_DIR}`);
});
