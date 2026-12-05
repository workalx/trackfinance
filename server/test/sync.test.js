import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { runSync } from '../src/sync.js';
import { encryptToken } from '../src/crypto.js';
import { fakeFirestore, fakePlaid } from './fakes.js';

const tokenKey = randomBytes(32).toString('base64');
const NOW = Date.parse('2026-11-04T12:00:00Z');

const costco = {
  transaction_id: 't1', account_id: 'chq', amount: 86.4, date: '2026-11-04', authorized_date: null,
  merchant_name: 'Costco', name: 'COSTCO', iso_currency_code: 'CAD', pending: false, pending_transaction_id: null,
  personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' },
};

async function setup(itemExtra = {}) {
  const db = fakeFirestore({
    'users/u1': { customFolders: [], storesByFolder: {} },
    'plaidItems/i1': {
      uid: 'u1', token: await encryptToken('access-1', tokenKey), cursor: null, connectedOn: '2026-11-04',
      status: 'ok', recentTransfers: [], syncLeaseId: null, syncLockUntilMs: 0, syncAgain: false, ...itemExtra,
    },
    'users/u1/bankConnections/i1': { institutionName: 'CIBC', status: 'ok', lastSyncAt: null },
  });
  return db;
}

const onePage = (added) => fakePlaid({
  '/transactions/sync': () => ({ added, modified: [], removed: [], next_cursor: 'c1', has_more: false }),
});

test('a sync imports new purchases and moves the cursor', async () => {
  const db = await setup();
  await runSync('i1', { db, plaid: onePage([costco]), tokenKey, now: () => NOW });
  const entry = db.docs.get('users/u1/entries/plaid_t1');
  assert.equal(entry.folder, 'Продукти');
  assert.equal(entry.store, 'Costco');
  assert.equal(entry.source, 'bank');
  assert.ok(entry.createdAt instanceof Date);
  const item = db.docs.get('plaidItems/i1');
  assert.equal(item.cursor, 'c1');
  assert.equal(item.syncLeaseId, null);
  assert.ok(db.docs.get('users/u1/bankConnections/i1').lastSyncAt instanceof Date);
});

test('a sync started while another holds the lease writes nothing and asks for another round', async () => {
  const db = await setup({ syncLeaseId: 'other', syncLockUntilMs: NOW + 60_000 });
  const plaid = onePage([costco]);
  await runSync('i1', { db, plaid, tokenKey, now: () => NOW });
  assert.equal(plaid.calls.length, 0);
  assert.equal(db.docs.has('users/u1/entries/plaid_t1'), false);
  assert.equal(db.docs.get('plaidItems/i1').syncAgain, true);
});

test('an update to an entry the user deleted meanwhile does not bring it back', async () => {
  const db = await setup();
  db.docs.set('users/u1/entries/plaid_t1', { folder: 'Продукти', store: 'Costco', amount: 80 });
  db.hooks.beforeBatchWrite = (docs) => docs.delete('users/u1/entries/plaid_t1');
  const plaid = fakePlaid({
    '/transactions/sync': () => ({ added: [], modified: [{ ...costco, amount: 86.4 }], removed: [], next_cursor: 'c2', has_more: false }),
  });
  await runSync('i1', { db, plaid, tokenKey, now: () => NOW });
  assert.equal(db.docs.has('users/u1/entries/plaid_t1'), false);
  assert.equal(db.docs.get('plaidItems/i1').cursor, 'c2');
});

test('a new store is added to its folder\'s store list', async () => {
  const db = await setup();
  const rogers = { ...costco, transaction_id: 't2', merchant_name: 'Rogers', personal_finance_category: { primary: 'RENT_AND_UTILITIES', detailed: 'RENT_AND_UTILITIES_TELEPHONE' } };
  await runSync('i1', { db, plaid: onePage([rogers]), tokenKey, now: () => NOW });
  assert.deepEqual(db.docs.get('users/u1').storesByFolder, { "Обов'язкові платежі": ['Rogers'] });
});

test('a bank that needs a new sign-in is marked so', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const db = await setup();
  await runSync('i1', { db, plaid: fakePlaid({ '/transactions/sync': 'ITEM_LOGIN_REQUIRED' }), tokenKey, now: () => NOW });
  assert.equal(db.docs.get('plaidItems/i1').status, 'login_required');
  assert.equal(db.docs.get('users/u1/bankConnections/i1').status, 'login_required');
  assert.equal(db.docs.get('plaidItems/i1').syncLeaseId, null);
});

test('a sign-in lost during a sync is recorded with the Plaid error', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const db = await setup();
  await runSync('i1', { db, plaid: fakePlaid({ '/transactions/sync': 'ITEM_LOGIN_REQUIRED' }), tokenKey, now: () => NOW });
  assert.equal(db.docs.get('plaidItems/i1').statusReason, 'sync ITEM_LOGIN_REQUIRED');
  assert.deepEqual(db.docs.get('plaidItems/i1').statusChangedAt, new Date(NOW));
});

const rogersTx = (id) => ({ ...costco, transaction_id: id, merchant_name: 'Rogers', personal_finance_category: { primary: 'RENT_AND_UTILITIES', detailed: 'RENT_AND_UTILITIES_TELEPHONE' } });
const netflixTx = (id) => ({ ...costco, transaction_id: id, merchant_name: 'Netflix', personal_finance_category: { primary: 'ENTERTAINMENT', detailed: 'ENTERTAINMENT_TV_AND_MOVIES' } });

test('several purchases at new stores update the store lists in one write', async () => {
  const db = await setup();
  await runSync('i1', { db, plaid: onePage([rogersTx('r1'), rogersTx('r2'), netflixTx('n1'), netflixTx('n2')]), tokenKey, now: () => NOW });
  assert.deepEqual(db.docs.get('users/u1').storesByFolder, { "Обов'язкові платежі": ['Rogers'], 'Інше': ['Netflix'] });
  assert.equal(db.docs.get('plaidItems/i1').cursor, 'c1');
});

test('a transaction modified and removed in the same batch ends up deleted', async () => {
  const db = await setup();
  db.docs.set('users/u1/entries/plaid_t1', { folder: 'Продукти', store: 'Costco', amount: 80 });
  const plaid = fakePlaid({
    '/transactions/sync': () => ({ added: [], modified: [costco], removed: [{ transaction_id: 't1' }], next_cursor: 'c3', has_more: false }),
  });
  await runSync('i1', { db, plaid, tokenKey, now: () => NOW });
  assert.equal(db.docs.has('users/u1/entries/plaid_t1'), false);
  assert.equal(db.docs.get('plaidItems/i1').cursor, 'c3');
});

// A second sync arriving while the first runs asks for another round; the round only runs if requests are left.
function plaidAskingForAnotherRound(db) {
  return fakePlaid({
    '/transactions/sync': (body, calls) => {
      if (calls.length === 1) db.docs.set('plaidItems/i1', { ...db.docs.get('plaidItems/i1'), syncAgain: true });
      return { added: [], modified: [], removed: [], next_cursor: `c${calls.length}`, has_more: false };
    },
  });
}

test('another round runs when the request budget allows it', async () => {
  const db = await setup();
  const plaid = plaidAskingForAnotherRound(db);
  await runSync('i1', { db, plaid, tokenKey, now: () => NOW, budget: { remaining: () => 50 } });
  assert.equal(plaid.calls.length, 2);
});

test('with too few requests left, the extra round is left for the next sync', async () => {
  const db = await setup();
  const plaid = plaidAskingForAnotherRound(db);
  await runSync('i1', { db, plaid, tokenKey, now: () => NOW, budget: { remaining: () => 10 } });
  assert.equal(plaid.calls.length, 1);
  const item = db.docs.get('plaidItems/i1');
  assert.equal(item.syncAgain, true);
  assert.equal(item.syncLeaseId, null);
});
