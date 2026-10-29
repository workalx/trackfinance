import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSync } from '../src/plan.js';

const pfc = (primary, detailed) => ({ primary, detailed });
const grocery = pfc('FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES');
const etransferOut = pfc('TRANSFER_OUT', 'TRANSFER_OUT_ACCOUNT_TRANSFER');
const transferIn = pfc('TRANSFER_IN', 'TRANSFER_IN_ACCOUNT_TRANSFER');

const tx = (id, over = {}) => ({
  transaction_id: id, account_id: 'chq', amount: 20, date: '2026-10-28', authorized_date: null,
  merchant_name: 'Costco', name: 'COSTCO', iso_currency_code: 'CAD', pending: false,
  pending_transaction_id: null, personal_finance_category: grocery, ...over,
});

const ctx = (over = {}) => ({
  itemId: 'item1', connectedOn: '2026-10-28', rules: {},
  folders: ['Продукти', "Обов'язкові платежі", 'Інше', 'Дім'],
  existing: new Map(), recentTransfers: [], ...over,
});

const changes = (over = {}) => ({ added: [], modified: [], removed: [], ...over });

test('the same transaction delivered twice is written once', () => {
  const plan = planSync(changes({ added: [tx('a'), tx('a')] }), ctx());
  assert.deepEqual(plan.writes.map((w) => w.id), ['plaid_a']);
});

test('a new purchase adds its store to the folder\'s store list', () => {
  const plan = planSync(changes({ added: [tx('a')] }), ctx());
  assert.deepEqual(plan.stores, [{ folder: 'Продукти', store: 'Costco' }]);
});

test('skipped transactions are not written', () => {
  const plan = planSync(changes({ added: [tx('pay', { amount: -1000, personal_finance_category: pfc('INCOME', 'INCOME_WAGES') })] }), ctx());
  assert.equal(plan.writes.length, 0);
});

test('a posted purchase replaces its edited pending entry and keeps the user\'s folder', () => {
  const existing = new Map([['plaid_p1', { folder: 'Дім', store: 'Costco', amount: 20 }]]);
  const plan = planSync(changes({
    added: [tx('t1', { pending_transaction_id: 'p1', amount: 21 })],
    removed: [{ transaction_id: 'p1' }],
  }), ctx({ existing }));
  assert.deepEqual(plan.writes.map((w) => [w.id, w.data.folder, w.data.amount]), [['plaid_t1', 'Дім', 21]]);
  assert.deepEqual(plan.deletes, ['plaid_p1']);
  assert.deepEqual(plan.stores, []);
});

test('a modified transaction only updates bank-owned fields', () => {
  const existing = new Map([['plaid_a', { folder: 'Дім', store: 'My Costco', amount: 20 }]]);
  const plan = planSync(changes({ modified: [tx('a', { amount: 25, date: '2026-10-29' })] }), ctx({ existing }));
  assert.deepEqual(plan.writes, [{
    id: 'plaid_a', merge: true,
    data: { amount: 25, day: 29, month: 10, year: 2026, currency: 'CAD' },
  }]);
});

test('a modified transaction that was never imported is ignored', () => {
  const plan = planSync(changes({ modified: [tx('a')] }), ctx());
  assert.equal(plan.writes.length, 0);
});

test('a removed transaction deletes its entry', () => {
  const plan = planSync(changes({ removed: [{ transaction_id: 'gone' }] }), ctx());
  assert.deepEqual(plan.deletes, ['plaid_gone']);
});

test('an Interac e-Transfer to someone else is written to Other', () => {
  const plan = planSync(changes({ added: [tx('o1', { amount: 1200, merchant_name: null, name: 'INTERAC E-TRANSFER JOHN', personal_finance_category: etransferOut })] }), ctx());
  assert.deepEqual(plan.writes.map((w) => [w.id, w.data.folder]), [['plaid_o1', 'Інше']]);
});

test('a transfer between own accounts in the same batch is skipped', () => {
  const plan = planSync(changes({ added: [
    tx('o1', { amount: 500, personal_finance_category: etransferOut }),
    tx('i1', { amount: -500, account_id: 'sav', personal_finance_category: transferIn }),
  ] }), ctx());
  assert.equal(plan.writes.length, 0);
});

test('an earlier imported transfer out is deleted once its matching transfer in arrives', () => {
  const recentTransfers = [{ id: 'o1', kind: 'out', amount: 500, date: '2026-10-28', account_id: 'chq', imported: true, paired: false }];
  const plan = planSync(changes({ added: [tx('i1', { amount: -500, date: '2026-10-29', account_id: 'sav', personal_finance_category: transferIn })] }), ctx({ recentTransfers }));
  assert.deepEqual(plan.deletes, ['plaid_o1']);
  assert.equal(plan.recentTransfers.find((r) => r.id === 'o1').paired, true);
});

test('a transfer out that posted is paired by its posted id, not its removed pending id', () => {
  const recentTransfers = [{ id: 'P', kind: 'out', amount: 500, date: '2026-10-28', account_id: 'chq', imported: true, paired: false }];
  const existing = new Map([['plaid_P', { folder: 'Інше', store: 'Transfer', amount: 500 }]]);
  const plan = planSync(changes({
    added: [
      tx('Q', { amount: 500, pending_transaction_id: 'P', personal_finance_category: etransferOut }),
      tx('I', { amount: -500, account_id: 'sav', personal_finance_category: transferIn }),
    ],
    removed: [{ transaction_id: 'P' }],
  }), ctx({ recentTransfers, existing }));
  assert.deepEqual(plan.writes, []);
  assert.deepEqual(plan.deletes, ['plaid_P']);
  assert.equal(plan.recentTransfers.some((r) => r.id === 'P'), false);
});

test('recent transfers older than 7 days are forgotten', () => {
  const recentTransfers = [{ id: 'old', kind: 'in', amount: 5, date: '2026-10-01', account_id: 'sav', imported: false, paired: false }];
  const plan = planSync(changes({ added: [tx('o2', { amount: 9, personal_finance_category: etransferOut })] }), ctx({ recentTransfers }));
  assert.deepEqual(plan.recentTransfers.map((r) => r.id), ['o2']);
});
