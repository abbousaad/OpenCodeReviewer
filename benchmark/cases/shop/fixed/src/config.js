import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

const DEFAULTS = {
  jwtSecret: process.env.JWT_SECRET,
  paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET,
  accessTokenTtl: '15m',
  refreshTokenTtl: '30d',
  resetTokenTtlMs: 30 * 60 * 1000,
  dataDir: process.env.DATA_DIR || path.join(tmpdir(), 'shop-api'),
  imageCdn: 'https://images.shop-cdn.example',
  taxApiDelayMs: 25,
  statsCacheTtlMs: 60 * 1000,
};

/** Settings for one app instance. Missing secrets get a random value per process. */
export function createConfig(overrides = {}) {
  const config = { ...DEFAULTS, ...overrides };
  config.jwtSecret ||= randomBytes(32).toString('hex');
  config.paymentWebhookSecret ||= randomBytes(32).toString('hex');
  config.exportDir = path.join(config.dataDir, 'exports');
  config.invoiceDir = path.join(config.dataDir, 'invoices');
  return config;
}
