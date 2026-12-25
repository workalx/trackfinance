import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handlers } from '../src/api.js';
import { createApp } from '../src/worker.js';
import { fakeFirestore } from './fakes.js';

const month = { year: 2026, month: 12 };
const income = { id: '0123456789abcdef0123456789abcdef', label: 'Salary', date: '2026-12-16', amount: 2000, currency: 'USD' };

function fixture() {
  const expense = { ...month, day: 8, amount: 24.36, store: 'Store', note: 'personal note' };
  const db = fakeFirestore({
    'users/alex': { currency: 'CAD' },
    'users/alex/entries/cash': expense,
    'users/alex/entries/plaid_a': { ...expense, currency: 'USD', bankItemId: 'private', source: 'bank' },
    'users/alex/entries/old': { ...expense, month: 11 },
    'users/sam/entries/cash': { ...expense, amount: 3.11 },
  });
  let timestamp = Date.UTC(2026, 11, 1);
  const ctx = { db, now: () => timestamp };
  const call = (uid, action, data = {}) => handlers.familyBudget(uid, { action, ...data }, ctx);
  const state = (uid, period = month) => call(uid, 'state', period);
  const change = async (uid, action, data = {}) => call(uid, action, {
    memberIdExpected: (await state(uid)).family.memberId, ...data,
  });
  const create = () => call('alex', 'create', { name: 'Our budget', memberName: 'Alex' });
  const invite = async () => {
    await change('alex', 'invite');
    return (await state('alex')).invite;
  };
  const join = (uid, code) => call(uid, 'join', { code, memberName: uid });
  const addSam = async () => join('sam', await invite());
  return { db, ctx, call, state, change, create, invite, join, addSam, advance: (ms) => { timestamp += ms; } };
}

test('invitations are private, single use, revocable and expire', async () => {
  const f = fixture();
  await f.create();
  const code = await f.invite();
  assert.deepEqual(await f.state('stranger'), { family: null });
  await f.addSam();
  await assert.rejects(f.join('stranger', code), { code: 'invite-unavailable' });
  assert.equal((await f.state('sam')).invite, null);
  await assert.rejects(f.change('sam', 'invite'), { code: 'permission-denied' });
  await assert.rejects(f.call('sam', 'create', { memberName: 'Sam', name: 'Two' }), { code: 'already-in-family' });
  const revoked = await f.invite();
  await f.change('alex', 'revokeInvite');
  await assert.rejects(f.join('stranger', revoked), { code: 'invite-unavailable' });
  const expired = await f.invite();
  f.advance(7 * 24 * 60 * 60 * 1000);
  await assert.rejects(f.join('stranger', expired), { code: 'invite-unavailable' });
});

test('explicit consent controls source visibility without duplicates or private fields', async () => {
  const f = fixture();
  await f.create();
  await f.addSam();
  assert.deepEqual((await f.state('sam')).rows, []);
  await assert.rejects(f.change('sam', 'share', { id: 'plaid_a', shared: true }), { code: 'expense-not-found' });
  await f.change('alex', 'share', { id: 'cash', shared: true });
  await f.change('alex', 'share', { id: 'cash', shared: true });
  const selected = (await f.state('sam')).rows;
  assert.equal(selected.length, 1);
  assert.equal(selected[0].cents, 2436);
  assert.equal(selected[0].currency, 'CAD');
  assert.ok(!Object.hasOwn(selected[0], 'note'));
  await f.change('alex', 'mode', { mode: 'all' });
  const all = (await f.state('sam')).rows;
  assert.equal(all.length, 2);
  assert.equal(all[1].currency, 'USD');
  assert.ok(!JSON.stringify(all).includes('plaid_a'));
  assert.ok(!JSON.stringify(all).includes('private'));
  f.db.docs.get('users/alex/entries/cash').amount = 17;
  await f.change('alex', 'mode', { mode: 'selected' });
  assert.equal((await f.state('sam')).rows[0].cents, 1700);
  await f.change('alex', 'share', { id: 'cash', shared: false });
  assert.deepEqual((await f.state('sam')).rows, []);
});

test('income is shared but only its author can edit or delete it', async () => {
  const f = fixture();
  await f.create();
  await f.addSam();
  await f.change('alex', 'income', income);
  await f.change('alex', 'income', income);
  assert.equal((await f.state('sam')).rows.length, 1);
  assert.equal((await f.state('sam')).rows[0].cents, 200000);
  await assert.rejects(f.change('sam', 'deleteIncome', { id: income.id }), { code: 'permission-denied' });
  await assert.rejects(f.change('sam', 'income', { ...income, edit: true }), { code: 'family-conflict' });
  await assert.rejects(f.change('alex', 'income', { ...income, date: '2026-11-31' }), { code: 'invalid-argument' });
  await f.change('alex', 'income', { ...income, amount: 100, edit: true });
  assert.equal((await f.state('sam')).rows[0].cents, 10000);
  assert.equal((await f.call('alex', 'personalData')).income.length, 1);
  assert.equal((await f.call('sam', 'personalData')).income.length, 0);
  await f.change('alex', 'deleteIncome', { id: income.id });
  assert.equal((await f.state('sam')).rows.length, 0);
});

test('removal, rejoining, leaving and closing revoke consent without deleting personal expenses', async () => {
  const f = fixture();
  await f.create();
  await f.addSam();
  await f.change('sam', 'share', { id: 'cash', shared: true });
  await f.change('sam', 'income', income);
  const oldMemberId = (await f.state('sam')).family.memberId;
  await assert.rejects(f.change('sam', 'remove', { memberId: oldMemberId }), { code: 'permission-denied' });
  await f.change('alex', 'remove', { memberId: oldMemberId });
  assert.equal((await f.state('sam')).family, null);
  assert.deepEqual((await f.state('alex')).rows, []);
  assert.ok(await f.db.get('users/sam/entries/cash'));
  await f.addSam();
  assert.deepEqual((await f.state('alex')).rows, []);
  await assert.rejects(f.call('sam', 'mode', { memberIdExpected: oldMemberId, mode: 'all' }), { code: 'family-conflict' });
  await f.change('sam', 'leave');
  assert.equal((await f.state('sam')).family, null);
  await f.addSam();
  const code = await f.invite();
  await f.call('alex', 'accountCleanup');
  assert.equal((await f.state('sam')).family, null);
  assert.equal((await f.state('alex')).family, null);
  await assert.rejects(f.join('stranger', code), { code: 'invite-unavailable' });
});

test('a concurrent revocation invalidates a shared response being assembled', async () => {
  const f = fixture();
  await f.create();
  await f.addSam();
  await f.change('alex', 'mode', { mode: 'all' });
  const query = f.db.queryEqual;
  f.db.queryEqual = async (...args) => {
    if (args[0] === 'users/alex/entries') {
      f.db.queryEqual = query;
      await f.change('alex', 'mode', { mode: 'selected' });
    }
    return query(...args);
  };
  await assert.rejects(f.state('sam'), { code: 'family-conflict' });
  assert.deepEqual((await f.state('sam')).rows, []);
});

test('Worker route uses the authenticated account and marks the response no-store', async () => {
  const f = fixture();
  await f.create();
  const app = createApp({ buildCtx: () => f.ctx, verifyUser: async (token) => token });
  const budget = (token) => app.fetch(new Request('https://worker.test/api/familyBudget', {
    method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ action: 'state', ...month, uid: 'alex' }),
  }), {}, {});
  assert.equal((await budget()).status, 401);
  const outsider = await budget('stranger');
  assert.equal(outsider.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await outsider.json(), { family: null });
  assert.equal((await (await budget('alex')).json()).family.name, 'Our budget');
});
