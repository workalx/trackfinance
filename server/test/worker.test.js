import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, internalKey, createBudget, CRON_BATCH } from '../src/worker.js';
import { fakeFirestore, fakePlaid } from './fakes.js';

const ORIGIN = 'https://workalx.github.io';

function setup({ docs = {}, routes = {} } = {}) {
  const db = fakeFirestore(docs);
  const plaid = fakePlaid(routes);
  const selfCalls = [];
  const env = {
    ALLOWED_ORIGINS: `${ORIGIN},http://127.0.0.1:5500`,
    TOKEN_KEY: 'a2V5',
    PLAID_ENV: 'sandbox',
    SELF: { fetch: async (url, init) => { selfCalls.push({ url, init }); return new Response('{}'); } },
  };
  const app = createApp({
    buildCtx: (e, request) => ({ db, plaid, tokenKey: e.TOKEN_KEY, env: e, webhookUrl: request ? new URL('/plaid/webhook', request.url).href : null }),
    verifyUser: async (token) => { if (token !== 'good') throw new Error('bad token'); return 'u1'; },
  });
  const waits = [];
  const exec = { waitUntil: (p) => waits.push(p) };
  return { app, env, exec, db, plaid, selfCalls, waits };
}

const post = (path, { token, body = {}, origin = ORIGIN, headers = {} } = {}) => new Request(`https://bank.example${path}`, {
  method: 'POST',
  headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  body: JSON.stringify(body),
});

test('a preflight from the app gets CORS permission', async () => {
  const { app, env, exec } = setup();
  const res = await app.fetch(new Request('https://bank.example/api/syncBank', { method: 'OPTIONS', headers: { origin: ORIGIN } }), env, exec);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.match(res.headers.get('access-control-allow-headers'), /authorization/);
});

test('a preflight from another site gets no CORS permission', async () => {
  const { app, env, exec } = setup();
  const res = await app.fetch(new Request('https://bank.example/api/syncBank', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }), env, exec);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('an API call without a Firebase token is refused', async () => {
  const { app, env, exec } = setup();
  const res = await app.fetch(post('/api/syncBank', { body: { itemId: 'i1' } }), env, exec);
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'unauthenticated' });
});

test('an API call with a bad token is refused', async () => {
  const { app, env, exec } = setup();
  assert.equal((await app.fetch(post('/api/syncBank', { token: 'bad' }), env, exec)).status, 401);
});

test('a signed-in API call reaches its handler with the Worker\'s webhook URL', async () => {
  const { app, env, exec, plaid } = setup({ routes: { '/link/token/create': () => ({ link_token: 'lt' }) } });
  const res = await app.fetch(post('/api/createLinkToken', { token: 'good' }), env, exec);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { linkToken: 'lt' });
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(plaid.calls[0].body.webhook, 'https://bank.example/plaid/webhook');
});

test('a handler\'s refusal keeps its status and code', async () => {
  const { app, env, exec } = setup({ docs: { 'plaidItems/i1': { uid: 'someone-else' } } });
  const res = await app.fetch(post('/api/disconnectBank', { token: 'good', body: { itemId: 'i1' } }), env, exec);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: 'permission-denied' });
});

test('an unknown endpoint is a 404', async () => {
  const { app, env, exec } = setup();
  assert.equal((await app.fetch(post('/api/dropDatabase', { token: 'good' }), env, exec)).status, 404);
});

test('a webhook without Plaid\'s signature is refused', async () => {
  const { app, env, exec, waits } = setup();
  const res = await app.fetch(post('/plaid/webhook', { body: { webhook_type: 'TRANSACTIONS' } }), env, exec);
  assert.equal(res.status, 401);
  assert.equal(waits.length, 0);
});

test('the internal sync route needs the internal key', async () => {
  const { app, env, exec } = setup();
  assert.equal((await app.fetch(post('/internal/sync/i1'), env, exec)).status, 403);
  assert.equal((await app.fetch(post('/internal/sync/i1', { headers: { 'x-internal-key': 'guess' } }), env, exec)).status, 403);
});

test('each cron run syncs the banks waiting longest, within the service-binding cap', async () => {
  const docs = {};
  for (let i = 0; i < 60; i += 1) {
    docs[`plaidItems/i${i}`] = { uid: 'u1', status: 'ok', lastSyncAt: i < 5 ? null : new Date(Date.UTC(2026, 10, 4, 0, 60 - i)) };
  }
  docs['plaidItems/broken'] = { uid: 'u1', status: 'login_required' };
  const { app, env, exec, plaid, selfCalls, waits } = setup({ docs });
  await app.scheduled({ cron: '0 * * * *' }, env, exec);
  await Promise.all(waits);
  assert.equal(selfCalls.length, CRON_BATCH);
  assert.ok(CRON_BATCH <= 30);
  assert.equal(plaid.calls.length, 0);
  const key = await internalKey(env);
  assert.ok(selfCalls.every((c) => c.init.headers['x-internal-key'] === key && c.init.method === 'POST'));
  const synced = selfCalls.map((c) => c.url.split('/').pop());
  ['i0', 'i1', 'i2', 'i3', 'i4', 'i59', 'i58'].forEach((id) => assert.ok(synced.includes(id), id));
  assert.ok(!synced.includes('i5'));
});

test('a request budget counts outgoing requests', async () => {
  const budget = createBudget(50, async () => new Response('{}'));
  await budget.fetch('https://a.example');
  await budget.fetch('https://b.example');
  assert.equal(budget.remaining(), 48);
});
