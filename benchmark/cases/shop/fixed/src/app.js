import express from 'express';
import { createConfig } from './config.js';
import { openDatabase } from './db/connection.js';
import { createCache } from './lib/cache.js';
import { createMailer } from './lib/mailer.js';
import { createAuthenticate } from './middleware/authenticate.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createLoadMembership } from './middleware/membership.js';
import { requirePlatformAdmin } from './middleware/permissions.js';
import { createAdminRoutes } from './modules/admin/admin.routes.js';
import { createAdminService } from './modules/admin/admin.service.js';
import { createAuthRepository } from './modules/auth/auth.repository.js';
import { createAuthRoutes } from './modules/auth/auth.routes.js';
import { createAuthService } from './modules/auth/auth.service.js';
import { createTokenService } from './modules/auth/auth.tokens.js';
import { createCartRepository } from './modules/cart/cart.repository.js';
import { createCartRoutes } from './modules/cart/cart.routes.js';
import { createCartService } from './modules/cart/cart.service.js';
import { createCouponsRepository } from './modules/coupons/coupons.repository.js';
import { createCouponsRoutes } from './modules/coupons/coupons.routes.js';
import { createCouponsService } from './modules/coupons/coupons.service.js';
import { createExportsRoutes } from './modules/exports/exports.routes.js';
import { createExportsService } from './modules/exports/exports.service.js';
import { createInvoicesRepository } from './modules/invoices/invoices.repository.js';
import { createInvoicesRoutes } from './modules/invoices/invoices.routes.js';
import { createInvoicesService } from './modules/invoices/invoices.service.js';
import { createOrdersRepository } from './modules/orders/orders.repository.js';
import { createOrdersRoutes } from './modules/orders/orders.routes.js';
import { createOrdersService } from './modules/orders/orders.service.js';
import { createTaxRates } from './modules/orders/tax-rates.js';
import { createMembersRoutes } from './modules/orgs/members.routes.js';
import { createOrgsRepository } from './modules/orgs/orgs.repository.js';
import { createOrgRoutes, createOrgsRoutes } from './modules/orgs/orgs.routes.js';
import { createOrgsService } from './modules/orgs/orgs.service.js';
import { createPaymentGateway } from './modules/payments/payment-gateway.js';
import { createPaymentsRoutes } from './modules/payments/payments.routes.js';
import { createProductImages } from './modules/products/product-images.js';
import { createProductsRepository } from './modules/products/products.repository.js';
import { createProductsRoutes } from './modules/products/products.routes.js';
import { createProductsService } from './modules/products/products.service.js';
import { createRefundsRepository } from './modules/refunds/refunds.repository.js';
import { createRefundsRoutes } from './modules/refunds/refunds.routes.js';
import { createRefundsService } from './modules/refunds/refunds.service.js';
import { createStatsRoutes } from './modules/stats/stats.routes.js';
import { createStatsService } from './modules/stats/stats.service.js';
import { createWebhookDelivery } from './modules/webhooks/webhooks.delivery.js';
import { createWebhooksRepository } from './modules/webhooks/webhooks.repository.js';
import { createWebhooksRoutes } from './modules/webhooks/webhooks.routes.js';
import { createWebhooksService } from './modules/webhooks/webhooks.service.js';

/**
 * Build the app. Tests pass `fetch`, `resolve` (DNS), `paymentGateway` and
 * `config` overrides to run without the network.
 */
export function createApp(options = {}) {
  const config = createConfig(options.config);
  const db = openDatabase(options.databasePath ?? ':memory:');

  // Repositories, then services. `c` is passed to every route factory.
  const c = { config, db };
  c.users = createAuthRepository(db);
  c.orgs = createOrgsRepository(db);
  c.products = createProductsRepository(db);
  c.cart = createCartRepository(db);
  c.coupons = createCouponsRepository(db);
  c.orders = createOrdersRepository(db);
  c.refunds = createRefundsRepository(db);
  c.invoices = createInvoicesRepository(db);
  c.webhooksRepository = createWebhooksRepository(db);

  c.mailer = options.mailer ?? createMailer();
  c.payments = options.paymentGateway ?? createPaymentGateway();
  c.taxRates = createTaxRates({ delayMs: config.taxApiDelayMs });
  c.resolve = options.resolve;
  c.deliver = createWebhookDelivery({ fetch: options.fetch, resolve: options.resolve });
  c.productImages = createProductImages({ config, fetch: options.fetch });
  c.cache = createCache({ ttlMs: config.statsCacheTtlMs });

  c.tokens = createTokenService(c);
  c.auth = createAuthService(c);
  c.authenticate = createAuthenticate(c);
  c.orgsService = createOrgsService(c);
  c.productsService = createProductsService(c);
  c.cartService = createCartService(c);
  c.couponsService = createCouponsService(c);
  c.webhooks = c.webhooksService = createWebhooksService(c);
  c.invoicesService = createInvoicesService(c);
  c.ordersService = createOrdersService(c);
  c.refundsService = createRefundsService(c);
  c.exportsService = createExportsService(c);
  c.statsService = createStatsService(c);
  c.adminService = createAdminService(c);

  const app = express();
  app.disable('x-powered-by');
  // Keep the raw body: payment callbacks are signed over the exact bytes.
  app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.use('/auth', createAuthRoutes(c));
  app.use('/payments', createPaymentsRoutes(c));

  app.use(c.authenticate);
  app.use('/admin', requirePlatformAdmin, createAdminRoutes(c));
  app.use('/orgs', createOrgsRoutes(c));

  const org = express.Router({ mergeParams: true });
  org.use(createLoadMembership(c));
  org.use('/', createOrgRoutes(c));
  org.use('/members', createMembersRoutes(c));
  org.use('/products', createProductsRoutes(c));
  org.use('/cart', createCartRoutes(c));
  org.use('/coupons', createCouponsRoutes(c));
  org.use('/orders/:orderId/refunds', createRefundsRoutes(c));
  org.use('/orders', createOrdersRoutes(c));
  org.use('/invoices', createInvoicesRoutes(c));
  org.use('/exports', createExportsRoutes(c));
  org.use('/webhooks', createWebhooksRoutes(c));
  org.use('/stats', createStatsRoutes(c));
  app.use('/orgs/:orgId', org);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return { app, ...c };
}
