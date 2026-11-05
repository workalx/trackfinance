import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FOLDERS, normalizeMerchant, storeName, skipReason, chooseFolder, toEntry, pairOwnTransfers,
} from '../src/rules.js';

const pfc = (detailed) => ({ primary: detailed.match(/^(INCOME|TRANSFER_IN|TRANSFER_OUT|LOAN_PAYMENTS|BANK_FEES|ENTERTAINMENT|FOOD_AND_DRINK|GENERAL_MERCHANDISE|GENERAL_SERVICES|GOVERNMENT_AND_NON_PROFIT|RENT_AND_UTILITIES|TRANSPORTATION|TRAVEL)/)[1], detailed });

const tx = (over = {}) => ({
  transaction_id: 'tx1',
  account_id: 'acc1',
  amount: 42.5,
  date: '2026-10-28',
  authorized_date: null,
  merchant_name: 'Costco',
  name: 'COSTCO WHOLESALE #1234',
  iso_currency_code: 'CAD',
  personal_finance_category: pfc('FOOD_AND_DRINK_GROCERIES'),
  ...over,
});

const ctx = { connectedOn: '2026-10-28' };
const allFolders = [FOLDERS.products, FOLDERS.mandatory, FOLDERS.other];

test('skipReason: money coming in is skipped', () => {
  assert.equal(skipReason(tx({ amount: -2500 }), ctx), 'inflow');
});

test('skipReason: income category is skipped', () => {
  assert.equal(skipReason(tx({ personal_finance_category: pfc('INCOME_WAGES') }), ctx), 'income');
});

test('skipReason: paying off a credit card is skipped', () => {
  assert.equal(skipReason(tx({ personal_finance_category: pfc('LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') }), ctx), 'card-payment');
});

test('skipReason: mortgage payment is imported', () => {
  assert.equal(skipReason(tx({ personal_finance_category: pfc('LOAN_PAYMENTS_MORTGAGE_PAYMENT') }), ctx), null);
});

test('skipReason: Interac e-Transfer out is imported (pairing decides own transfers)', () => {
  assert.equal(skipReason(tx({ personal_finance_category: pfc('TRANSFER_OUT_ACCOUNT_TRANSFER') }), ctx), null);
});

test('skipReason: savings transfer is skipped as own transfer', () => {
  assert.equal(skipReason(tx({ personal_finance_category: pfc('TRANSFER_OUT_SAVINGS') }), ctx), 'own-transfer-category');
});

test('skipReason: purchases before the connection day are skipped', () => {
  assert.equal(skipReason(tx({ date: '2026-10-27' }), ctx), 'before-connection');
});

test('skipReason: a purchase on the connection day is imported', () => {
  assert.equal(skipReason(tx({ date: '2026-10-28' }), ctx), null);
});

test('skipReason: authorized_date wins over posting date', () => {
  assert.equal(skipReason(tx({ date: '2026-10-29', authorized_date: '2026-10-27' }), ctx), 'before-connection');
});

test('chooseFolder: groceries go to Products', () => {
  assert.equal(chooseFolder(tx(), { rules: {}, folders: allFolders }), 'Продукти');
});

test('chooseFolder: phone bill goes to Mandatory payments', () => {
  const t = tx({ merchant_name: 'Rogers', personal_finance_category: pfc('RENT_AND_UTILITIES_TELEPHONE') });
  assert.equal(chooseFolder(t, { rules: {}, folders: allFolders }), "Обов'язкові платежі");
});

test('chooseFolder: entertainment goes to Other', () => {
  const t = tx({ merchant_name: 'Netflix', personal_finance_category: pfc('ENTERTAINMENT_TV_AND_MOVIES') });
  assert.equal(chooseFolder(t, { rules: {}, folders: allFolders }), 'Інше');
});

test('chooseFolder: no category falls back to Other', () => {
  assert.equal(chooseFolder(tx({ personal_finance_category: null }), { rules: {}, folders: allFolders }), 'Інше');
});

test('chooseFolder: a learned rule wins when its folder exists', () => {
  assert.equal(chooseFolder(tx(), { rules: { costco: 'Дім' }, folders: [...allFolders, 'Дім'] }), 'Дім');
});

test('chooseFolder: a learned rule for a deleted folder is ignored', () => {
  assert.equal(chooseFolder(tx(), { rules: { costco: 'Дім' }, folders: allFolders }), 'Продукти');
});

test('normalizeMerchant strips POS noise, store number and city/province', () => {
  assert.equal(normalizeMerchant('POS PURCHASE COSTCO WHOLESALE #1234 TORONTO ON'), 'costco wholesale');
});

test('normalizeMerchant lowercases a clean merchant name', () => {
  assert.equal(normalizeMerchant('Costco'), 'costco');
});

test('storeName cleans the raw name when merchant_name is missing', () => {
  assert.equal(storeName({ merchant_name: null, name: 'POS PURCHASE COSTCO WHOLESALE #1234 TORONTO ON' }), 'Costco Wholesale');
});

test('storeName cuts long names to 40 characters', () => {
  const name = 'A'.repeat(60);
  assert.equal(storeName({ merchant_name: name, name }).length, 40);
});

test('toEntry builds a deterministic bank entry', () => {
  const { id, data } = toEntry(tx({ amount: 12.345 }), { itemId: 'item1', folder: 'Продукти' });
  assert.equal(id, 'plaid_tx1');
  assert.deepEqual(data, {
    day: 28, month: 10, year: 2026,
    store: 'Costco', amount: 12.35, folder: 'Продукти',
    source: 'bank', bankTxId: 'tx1', bankItemId: 'item1',
    bankCategory: 'FOOD_AND_DRINK_GROCERIES', currency: 'CAD',
    bankMerchantKey: 'costco',
  });
});

test('toEntry keeps the bank\'s merchant key even when the user renamed the store', () => {
  const previous = { folder: 'Інше', store: 'Rent', amount: 1200 };
  const { data } = toEntry(tx({ transaction_id: 'q', merchant_name: null, name: 'ETRANSFER TO JOHN SMITH' }), { itemId: 'item1', folder: 'Інше', previous });
  assert.equal(data.store, 'Rent');
  assert.equal(data.bankMerchantKey, normalizeMerchant('Etransfer To John Smith'));
});

test('normalizeMerchant is stable on its own output', () => {
  ['POS PURCHASE COSTCO WHOLESALE #1234 TORONTO ON', "McDonald's", 'Tim Hortons Toronto ON'].forEach((name) => {
    const key = normalizeMerchant(name);
    assert.equal(normalizeMerchant(key), key);
  });
});

test('toEntry keeps the user\'s folder, store and note from a previous entry', () => {
  const previous = { folder: 'Дім', store: 'Costco', note: 'gift', amount: 10 };
  const { data } = toEntry(tx({ transaction_id: 'tx2', amount: 50, date: '2026-10-30', merchant_name: 'COSTCO WHOLESALE' }), { itemId: 'item1', folder: 'Продукти', previous });
  assert.equal(data.folder, 'Дім');
  assert.equal(data.store, 'Costco');
  assert.equal(data.note, 'gift');
  assert.equal(data.amount, 50);
  assert.equal(data.day, 30);
});

const out = (id, amount, date, account_id = 'chq') => ({ transaction_id: id, amount, date, account_id, personal_finance_category: pfc('TRANSFER_OUT_ACCOUNT_TRANSFER') });
const inn = (id, amount, date, account_id = 'sav') => ({ transaction_id: id, amount: -amount, date, account_id, personal_finance_category: pfc('TRANSFER_IN_ACCOUNT_TRANSFER') });

test('pairOwnTransfers pairs an out with an equal in on another account within 3 days', () => {
  assert.deepEqual([...pairOwnTransfers([out('o1', 500, '2026-10-28')], [inn('i1', 500, '2026-10-30')])], ['o1']);
});

test('pairOwnTransfers ignores an in on the same account', () => {
  assert.equal(pairOwnTransfers([out('o1', 500, '2026-10-28')], [inn('i1', 500, '2026-10-28', 'chq')]).size, 0);
});

test('pairOwnTransfers ignores transfers more than 3 days apart', () => {
  assert.equal(pairOwnTransfers([out('o1', 500, '2026-10-28')], [inn('i1', 500, '2026-11-01')]).size, 0);
});

test('pairOwnTransfers uses each in only once', () => {
  const paired = pairOwnTransfers([out('o1', 500, '2026-10-28'), out('o2', 500, '2026-10-28')], [inn('i1', 500, '2026-10-28')]);
  assert.equal(paired.size, 1);
});
