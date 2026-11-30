# Shop API

Multi-tenant shop backend: organisations, members and roles, a product
catalogue, carts, orders, coupons, payments, refunds, invoices, CSV exports,
webhooks and usage statistics.

## Run

```bash
npm install
JWT_SECRET=change-me PAYMENT_WEBHOOK_SECRET=change-me npm start
```

The API listens on port 3000 and stores data in `shop.db`.

## Layout

```
src/
  app.js            wiring: database, services, routers
  config.js         settings from the environment
  db/               SQLite connection and schema
  lib/              shared helpers (errors, validation, crypto, cache, ...)
  middleware/       authentication, tenant membership, permissions, errors
  modules/<name>/   routes -> service -> repository per feature
test/               API tests
```

Requests to `/orgs/:orgId/...` run with the caller's membership of that
organisation. Roles and what they may do are listed in `src/lib/permissions.js`;
the business rules are in `BUSINESS_LOGIC.md`.
