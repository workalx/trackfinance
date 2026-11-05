import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFirestore } from '../src/firestore.js';
import { toFields } from '../src/firestore-codec.js';

const BASE = 'https://firestore.googleapis.com/v1/projects/p1/databases/(default)/documents';
const NAME = 'projects/p1/databases/(default)/documents';

// Records requests and answers them from a queue of [status, body] pairs.
function fakeFetch(answers) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers });
    const [status, body] = answers.shift() || [200, {}];
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  fn.calls = calls;
  return fn;
}

const db = (fetch) => createFirestore({ projectId: 'p1', getAccessToken: async () => 'tok', fetch });

test('get returns decoded data, or null for a missing document', async () => {
  const fetch = fakeFetch([[200, { name: `${NAME}/users/u`, fields: toFields({ a: 1 }) }], [404, { error: { status: 'NOT_FOUND' } }]]);
  assert.deepEqual(await db(fetch).get('users/u'), { a: 1 });
  assert.equal(await db(fetch).get('users/x'), null);
  assert.equal(fetch.calls[0].url, `${BASE}/users/u`);
  assert.equal(fetch.calls[0].headers.authorization, 'Bearer tok');
});

test('getAll maps found documents by path', async () => {
  const fetch = fakeFetch([[200, [
    { found: { name: `${NAME}/users/u/entries/plaid_a`, fields: toFields({ folder: 'Дім' }) } },
    { missing: `${NAME}/users/u/entries/plaid_b` },
  ]]]);
  const map = await db(fetch).getAll(['users/u/entries/plaid_a', 'users/u/entries/plaid_b']);
  assert.deepEqual([...map], [['users/u/entries/plaid_a', { folder: 'Дім' }]]);
  assert.deepEqual(fetch.calls[0].body.documents, [`${NAME}/users/u/entries/plaid_a`, `${NAME}/users/u/entries/plaid_b`]);
});

test('queryEqual runs a structured query on one field', async () => {
  const fetch = fakeFetch([[200, [{ document: { name: `${NAME}/plaidItems/i1`, fields: toFields({ uid: 'u' }) } }, { readTime: 'x' }]]]);
  assert.deepEqual(await db(fetch).queryEqual('plaidItems', 'uid', 'u'), [{ id: 'i1', data: { uid: 'u' } }]);
  assert.deepEqual(fetch.calls[0].body.structuredQuery.where, {
    fieldFilter: { field: { fieldPath: 'uid' }, op: 'EQUAL', value: { stringValue: 'u' } },
  });
});

test('batchWrite sends exists preconditions and reports each write', async () => {
  const fetch = fakeFetch([[200, { writeResults: [{}, {}, {}, {}], status: [{}, { code: 5 }, {}, {}] }]]);
  const results = await db(fetch).batchWrite([
    { set: 'users/u/entries/plaid_a', data: { amount: 1 } },
    { update: 'users/u/entries/plaid_b', data: { amount: 2 }, mustExist: true },
    { delete: 'users/u/entries/plaid_c' },
    { arrayUnion: 'users/u', fields: [{ field: ['storesByFolder', "Обов'язкові платежі"], values: ['Rogers'] }, { field: ['storesByFolder', 'Інше'], values: ['Netflix', 'Uber'] }] },
  ]);
  assert.deepEqual(results, [{ ok: true, code: 0 }, { ok: false, code: 5 }, { ok: true, code: 0 }, { ok: true, code: 0 }]);
  const [set, update, del, union] = fetch.calls[0].body.writes;
  assert.equal(set.update.name, `${NAME}/users/u/entries/plaid_a`);
  assert.equal(set.updateMask, undefined);
  assert.deepEqual(update.updateMask, { fieldPaths: ['amount'] });
  assert.deepEqual(update.currentDocument, { exists: true });
  assert.equal(del.delete, `${NAME}/users/u/entries/plaid_c`);
  assert.deepEqual(union.transform.fieldTransforms, [
    { fieldPath: "storesByFolder.`Обов'язкові платежі`", appendMissingElements: { values: [{ stringValue: 'Rogers' }] } },
    { fieldPath: 'storesByFolder.`Інше`', appendMissingElements: { values: [{ stringValue: 'Netflix' }, { stringValue: 'Uber' }] } },
  ]);
});

test('a transaction reads and commits under one transaction id', async () => {
  const fetch = fakeFetch([
    [200, { transaction: 'T1' }],
    [200, { name: `${NAME}/plaidItems/i1`, fields: toFields({ n: 1 }) }],
    [200, {}],
  ]);
  const out = await db(fetch).runTransaction(async (tx) => {
    const data = await tx.get('plaidItems/i1');
    tx.update('plaidItems/i1', { n: data.n + 1 });
    return 'done';
  });
  assert.equal(out, 'done');
  assert.ok(fetch.calls[0].url.endsWith(':beginTransaction'));
  assert.ok(fetch.calls[1].url.includes('transaction=T1'));
  assert.equal(fetch.calls[2].body.transaction, 'T1');
  assert.deepEqual(fetch.calls[2].body.writes[0].updateMask, { fieldPaths: ['n'] });
});

test('a transaction aborted by contention is retried', async () => {
  const fetch = fakeFetch([
    [200, { transaction: 'T1' }], [200, { name: `${NAME}/a/b`, fields: {} }], [409, { error: { status: 'ABORTED' } }],
    [200, { transaction: 'T2' }], [200, { name: `${NAME}/a/b`, fields: {} }], [200, {}],
  ]);
  let runs = 0;
  await db(fetch).runTransaction(async (tx) => { runs += 1; await tx.get('a/b'); tx.set('a/b', { x: 1 }); });
  assert.equal(runs, 2);
  assert.equal(fetch.calls[5].body.transaction, 'T2');
});

test('a transaction whose read is aborted is retried as the same transaction', async () => {
  const fetch = fakeFetch([
    [200, { transaction: 'T1' }], [409, { error: { status: 'ABORTED' } }],
    [200, { transaction: 'T2' }], [200, { name: `${NAME}/a/b`, fields: {} }], [200, {}],
  ]);
  let runs = 0;
  await db(fetch).runTransaction(async (tx) => { runs += 1; await tx.get('a/b'); tx.set('a/b', { x: 1 }); });
  assert.equal(runs, 2);
  assert.deepEqual(fetch.calls[2].body, { options: { readWrite: { retryTransaction: 'T1' } } });
  assert.equal(fetch.calls[4].body.transaction, 'T2');
});
