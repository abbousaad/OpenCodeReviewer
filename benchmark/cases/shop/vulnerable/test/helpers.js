import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createPaymentGateway } from '../src/modules/payments/payment-gateway.js';

/** Start the app on a free port. Outgoing HTTP goes to `fetch` (default: records and answers 200). */
export async function startApp(t, { fetch } = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'shop-test-'));
  const sent = [];
  const fakeFetch = fetch ?? (async (url, init = {}) => {
    sent.push({ url: String(url), ...init });
    return new Response('ok', { status: 200 });
  });
  const built = createApp({
    config: { dataDir, taxApiDelayMs: 0 },
    fetch: fakeFetch,
    paymentGateway: createPaymentGateway({ delayMs: 0 }),
  });
  const server = await new Promise((resolve) => {
    const s = built.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => {
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function api(method, url, { token, body, headers = {} } = {}) {
    const response = await globalThis.fetch(base + url, {
      method,
      headers: {
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...(token && { authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: response.status, body: json, text, headers: response.headers };
  }

  let counter = 0;
  async function signUp(name = 'user') {
    counter += 1;
    const email = `${name}-${counter}@example.com`;
    const { body } = await api('POST', '/auth/signup', { body: { email, password: 'correct-horse-1', name } });
    return { ...body, email, password: 'correct-horse-1', token: body.accessToken };
  }

  /** An organisation owned by a new user, plus a member with the `member` role. */
  async function shop() {
    const owner = await signUp('owner');
    const { body } = await api('POST', '/orgs', { token: owner.token, body: { name: 'Shop' } });
    const member = await signUp('member');
    await api('POST', `/orgs/${body.org.id}/members`, { token: owner.token, body: { email: member.email } });
    return { org: body.org, owner, member };
  }

  return { api, signUp, shop, base, sent, ...built };
}
