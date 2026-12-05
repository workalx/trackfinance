import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { handlers, handleWebhook, HttpError } from '../src/api.js';
import { encryptToken, decryptToken } from '../src/crypto.js';
import { fakeFirestore, fakePlaid } from './fakes.js';

const tokenKey = randomBytes(32).toString('base64');
const NOW = Date.parse('2026-11-04T12:00:00Z');

async function ctxWith(docs = {}, routes = {}) {
  const db = fakeFirestore(docs);
  const plaid = fakePlaid(routes);
  return { db, plaid, tokenKey, env: { PLAID_ENV: 'sandbox' }, webhookUrl: 'https://bank.example/plaid/webhook', now: () => NOW, sleep: async () => {} };
}

const item = async (uid, extra = {}) => ({
  uid, token: await encryptToken(`access-${uid}`, tokenKey), cursor: null, institutionId: 'ins_cibc', institutionName: 'CIBC',
  connectedOn: '2026-11-01', status: 'ok', recentTransfers: [], syncLeaseId: null, syncLockUntilMs: 0, ...extra,
});

test('a link token is created for the signed-in user with the Worker\'s webhook', async () => {
  const ctx = await ctxWith({}, { '/link/token/create': () => ({ link_token: 'lt' }) });
  assert.deepEqual(await handlers.createLinkToken('u1', {}, ctx), { linkToken: 'lt' });
  const { body } = ctx.plaid.calls[0];
  assert.equal(body.user.client_user_id, 'u1');
  assert.equal(body.webhook, 'https://bank.example/plaid/webhook');
  assert.deepEqual(body.country_codes, ['CA']);
  assert.deepEqual(body.products, ['transactions']);
});

test('connecting a bank saves the connection with an encrypted token', async () => {
  const ctx = await ctxWith({}, { '/item/public_token/exchange': () => ({ access_token: 'access-new', item_id: 'i9' }) });
  const out = await handlers.exchangePublicToken('u1', { publicToken: 'pt', connectedOn: '2026-11-04', institutionName: 'TD', institutionId: 'ins_td' }, ctx);
  assert.deepEqual(out, { itemId: 'i9', institutionName: 'TD', duplicate: false });
  const saved = ctx.db.docs.get('plaidItems/i9');
  assert.equal(saved.uid, 'u1');
  assert.notEqual(saved.token, 'access-new');
  assert.equal(await decryptToken(saved.token, tokenKey), 'access-new');
  assert.equal(ctx.db.docs.get('users/u1/bankConnections/i9').institutionName, 'TD');
});

test('connecting the same bank again keeps the old connection and revokes the new one', async () => {
  const ctx = await ctxWith({ 'plaidItems/i1': await item('u1') }, {
    '/item/public_token/exchange': () => ({ access_token: 'access-dup', item_id: 'i2' }),
    '/item/remove': () => ({}),
  });
  const out = await handlers.exchangePublicToken('u1', { publicToken: 'pt', connectedOn: '2026-11-04', institutionName: 'CIBC', institutionId: 'ins_cibc' }, ctx);
  assert.deepEqual(out, { itemId: 'i1', institutionName: 'CIBC', duplicate: true });
  assert.equal(ctx.db.docs.has('plaidItems/i2'), false);
  assert.deepEqual(ctx.plaid.calls.at(-1), { endpoint: '/item/remove', body: { access_token: 'access-dup' } });
});

test('a bad connection day is refused', async () => {
  const ctx = await ctxWith();
  await assert.rejects(handlers.exchangePublicToken('u1', { publicToken: 'pt', connectedOn: '4.11.2026' }, ctx), (e) => e instanceof HttpError && e.status === 400);
});

test('another user\'s bank connection is off limits', async () => {
  const ctx = await ctxWith({ 'plaidItems/i1': await item('u2') });
  await assert.rejects(handlers.disconnectBank('u1', { itemId: 'i1' }, ctx), (e) => e instanceof HttpError && e.status === 403);
  await assert.rejects(handlers.syncBank('u1', { itemId: 'i1' }, ctx), (e) => e instanceof HttpError && e.status === 403);
});

test('disconnecting every bank removes the tokens and the connection list', async () => {
  const ctx = await ctxWith({
    'plaidItems/i1': await item('u1'),
    'plaidItems/i2': await item('u1', { institutionId: 'ins_td' }),
    'plaidItems/i3': await item('u2'),
    'users/u1/bankConnections/i1': { institutionName: 'CIBC' },
    'users/u1/bankConnections/i2': { institutionName: 'TD' },
  }, { '/item/remove': () => ({}) });
  assert.deepEqual(await handlers.disconnectAllBanks('u1', {}, ctx), { ok: true, removed: 2 });
  assert.deepEqual([...ctx.db.docs.keys()], ['plaidItems/i3']);
});

test('disconnecting waits for a running sync to finish', async () => {
  const ctx = await ctxWith({ 'plaidItems/i1': await item('u1', { syncLeaseId: 'sync', syncLockUntilMs: NOW + 60_000 }) }, { '/item/remove': () => ({}) });
  let waits = 0;
  ctx.sleep = async () => {
    waits += 1;
    if (waits === 2) ctx.db.docs.set('plaidItems/i1', { ...ctx.db.docs.get('plaidItems/i1'), syncLeaseId: null, syncLockUntilMs: 0 });
  };
  await handlers.disconnectBank('u1', { itemId: 'i1' }, ctx);
  assert.equal(waits, 2);
  assert.equal(ctx.db.docs.has('plaidItems/i1'), false);
});

test('sandbox purchases are refused outside the sandbox', async () => {
  const ctx = await ctxWith({ 'plaidItems/i1': await item('u1') });
  ctx.env = { PLAID_ENV: 'production' };
  await assert.rejects(handlers.sandboxAddPurchases('u1', { itemId: 'i1' }, ctx), (e) => e instanceof HttpError && e.status === 400);
});

test('a login-required webhook marks the bank', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const ctx = await ctxWith({ 'plaidItems/i1': await item('u1'), 'users/u1/bankConnections/i1': { status: 'ok' } });
  await handleWebhook({ webhook_type: 'ITEM', webhook_code: 'ERROR', item_id: 'i1', error: { error_code: 'ITEM_LOGIN_REQUIRED' } }, ctx);
  assert.equal(ctx.db.docs.get('users/u1/bankConnections/i1').status, 'login_required');
});

test('a status change keeps the webhook that caused it and when', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const ctx = await ctxWith({ 'plaidItems/i1': await item('u1'), 'users/u1/bankConnections/i1': { status: 'ok' } });
  await handleWebhook({ webhook_type: 'ITEM', webhook_code: 'PENDING_DISCONNECT', item_id: 'i1' }, ctx);
  const saved = ctx.db.docs.get('plaidItems/i1');
  assert.equal(saved.statusReason, 'webhook ITEM PENDING_DISCONNECT');
  assert.deepEqual(saved.statusChangedAt, new Date(NOW));
});

test('every Plaid webhook is logged with its type, code and error', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const ctx = await ctxWith();
  await handleWebhook({ webhook_type: 'ITEM', webhook_code: 'NEW_ACCOUNTS_AVAILABLE', item_id: 'i1', error: { error_code: 'X' } }, ctx);
  assert.deepEqual(log.mock.calls[0].arguments, ['[plaidWebhook]', { type: 'ITEM', code: 'NEW_ACCOUNTS_AVAILABLE', itemId: 'i1', errorCode: 'X' }]);
});

test('a bank failure seen in the app is logged, cut to size', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const ctx = await ctxWith();
  const result = await handlers.reportBankProblem('u1', {
    action: 'reconnect', itemId: 'i1', code: 'INSTITUTION_NOT_RESPONDING', message: 'x'.repeat(500),
  }, ctx);
  assert.deepEqual(result, { ok: true });
  const [label, logged] = warn.mock.calls[0].arguments;
  assert.equal(label, '[appBankProblem]');
  assert.deepEqual({ ...logged, message: logged.message.length }, {
    uid: 'u1', action: 'reconnect', itemId: 'i1', code: 'INSTITUTION_NOT_RESPONDING', message: 200,
  });
});

test('a bank failure report keeps only text fields', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const ctx = await ctxWith();
  await handlers.reportBankProblem('u1', { action: { evil: true }, code: 42 }, ctx);
  assert.deepEqual(warn.mock.calls[0].arguments[1], { uid: 'u1', action: null, itemId: null, code: null, message: null });
});

test('if saving a new connection fails, the bank access Plaid just granted is revoked', async () => {
  const ctx = await ctxWith({}, {
    '/item/public_token/exchange': () => ({ access_token: 'access-new', item_id: 'i9' }),
    '/item/remove': () => ({}),
  });
  ctx.db.queryEqual = async () => { throw new Error('Firebase sign-in failed: INVALID_EMAIL'); };
  await assert.rejects(handlers.exchangePublicToken('u1', { publicToken: 'pt', connectedOn: '2026-11-04', institutionId: 'ins_td' }, ctx), /INVALID_EMAIL/);
  assert.deepEqual(ctx.plaid.calls.at(-1), { endpoint: '/item/remove', body: { access_token: 'access-new' } });
});

const emptySync = () => ({ added: [], modified: [], removed: [], next_cursor: 'c1', has_more: false });

test('Sync now asks Plaid to check the bank before syncing', async () => {
  const ctx = await ctxWith({ 'plaidItems/i1': await item('u1') }, {
    '/transactions/refresh': () => ({}),
    '/transactions/sync': emptySync,
  });
  assert.deepEqual(await handlers.syncBank('u1', { itemId: 'i1' }, ctx), { ok: true });
  assert.deepEqual(ctx.plaid.calls.map((c) => c.endpoint), ['/transactions/refresh', '/transactions/sync']);
  assert.deepEqual(ctx.plaid.calls[0].body, { access_token: 'access-u1' });
});

const syncRoutes = { '/transactions/refresh': () => ({}), '/transactions/sync': emptySync };

test('opening the app syncs what Plaid already has without asking the bank', async () => {
  const ctx = await ctxWith({ 'plaidItems/i1': await item('u1') }, syncRoutes);
  assert.deepEqual(await handlers.syncBank('u1', { itemId: 'i1', auto: true }, ctx), { ok: true });
  assert.deepEqual(ctx.plaid.calls.map((c) => c.endpoint), ['/transactions/sync']);
});

test('opening the app leaves a bank that needs a new sign-in alone', async () => {
  const ctx = await ctxWith({ 'plaidItems/i1': await item('u1', { status: 'login_required' }) }, syncRoutes);
  assert.deepEqual(await handlers.syncBank('u1', { itemId: 'i1', auto: true }, ctx), { ok: true, skipped: true });
  assert.deepEqual(ctx.plaid.calls, []);
});

test('Sync now still syncs when Plaid refuses the refresh', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const ctx = await ctxWith({ 'plaidItems/i1': await item('u1') }, {
    '/transactions/refresh': 'PRODUCTS_NOT_SUPPORTED',
    '/transactions/sync': emptySync,
  });
  assert.deepEqual(await handlers.syncBank('u1', { itemId: 'i1' }, ctx), { ok: true });
  assert.deepEqual(ctx.plaid.calls.map((c) => c.endpoint), ['/transactions/refresh', '/transactions/sync']);
  assert.equal(ctx.db.docs.get('plaidItems/i1').cursor, 'c1');
});
