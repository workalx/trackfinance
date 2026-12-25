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

const MIXED_WRITES = [
  { set: 'users/u/entries/plaid_a', data: { amount: 1 } },
  { update: 'users/u/entries/plaid_b', data: { amount: 2 }, mustExist: true },
  { delete: 'users/u/entries/plaid_c' },
  { arrayUnion: 'users/u', fields: [{ field: ['storesByFolder', "Обов'язкові платежі"], values: ['Rogers'] }, { field: ['storesByFolder', 'Інше'], values: ['Netflix', 'Uber'] }] },
];

test('queryEqual scopes a nested collection query to the requested user', async () => {
  const fetch = fakeFetch([[200, []]]);
  await db(fetch).queryEqual('users/u/entries', 'year', 2026);
  assert.equal(fetch.calls[0].url, `${BASE}/users/u:runQuery`);
  assert.deepEqual(fetch.calls[0].body.structuredQuery.from, [{ collectionId: 'entries' }]);
});

// A Firebase user's token may not call :batchWrite (Firestore answers 403), so writes go through :commit.
test('batchWrite commits all writes at once with exists preconditions', async () => {
  const fetch = fakeFetch([[200, { writeResults: [{}, {}, {}, {}] }]]);
  const results = await db(fetch).batchWrite(MIXED_WRITES);
  assert.deepEqual(results, [{ ok: true, code: 0 }, { ok: true, code: 0 }, { ok: true, code: 0 }, { ok: true, code: 0 }]);
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, `${BASE}:commit`);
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

test('when the joint commit fails, batchWrite commits each write alone and reports each one', async () => {
  const fetch = fakeFetch([
    [404, { error: { status: 'NOT_FOUND' } }],
    [200, {}], [404, { error: { status: 'NOT_FOUND' } }], [200, {}], [403, { error: { status: 'PERMISSION_DENIED' } }],
  ]);
  const results = await db(fetch).batchWrite(MIXED_WRITES);
  assert.deepEqual(results, [{ ok: true, code: 0 }, { ok: false, code: 5 }, { ok: true, code: 0 }, { ok: false, code: 7 }]);
  assert.equal(fetch.calls.length, 5);
  assert.ok(fetch.calls.every((c) => c.url === `${BASE}:commit`));
  assert.deepEqual(fetch.calls.slice(1).map((c) => c.body.writes.length), [1, 1, 1, 1]);
  assert.deepEqual(fetch.calls[2].body.writes[0].currentDocument, { exists: true });
});

test('a failed precondition reports gRPC code 9', async () => {
  const fetch = fakeFetch([[400, { error: { status: 'FAILED_PRECONDITION' } }], [400, { error: { status: 'FAILED_PRECONDITION' } }]]);
  const results = await db(fetch).batchWrite([{ update: 'users/u/entries/plaid_b', data: { amount: 2 }, mustExist: true }]);
  assert.deepEqual(results, [{ ok: false, code: 9 }]);
});

// Transactions are optimistic, like the Firebase client SDKs: a Firebase user's token may not call
// beginTransaction (Firestore answers 403), so each write carries the updateTime its read saw.
test('a transaction commits its writes on the condition that what it read is unchanged', async () => {
  const fetch = fakeFetch([
    [200, { name: `${NAME}/plaidItems/i1`, fields: toFields({ n: 1 }), updateTime: '2026-11-27T01:00:00.000001Z' }],
    [200, {}],
  ]);
  const out = await db(fetch).runTransaction(async (tx) => {
    const data = await tx.get('plaidItems/i1');
    tx.update('plaidItems/i1', { n: data.n + 1 });
    return 'done';
  });
  assert.equal(out, 'done');
  assert.ok(fetch.calls.every((c) => !c.url.includes('beginTransaction') && !c.url.includes('transaction=')));
  assert.equal(fetch.calls[0].url, `${BASE}/plaidItems/i1`);
  assert.ok(fetch.calls[1].url.endsWith(':commit'));
  assert.equal(fetch.calls[1].body.transaction, undefined);
  const [write] = fetch.calls[1].body.writes;
  assert.deepEqual(write.updateMask, { fieldPaths: ['n'] });
  assert.deepEqual(write.currentDocument, { updateTime: '2026-11-27T01:00:00.000001Z' });
});

test('a transaction writing a document it found missing requires it to be still missing', async () => {
  const fetch = fakeFetch([[404, { error: { status: 'NOT_FOUND' } }], [200, {}]]);
  await db(fetch).runTransaction(async (tx) => { assert.equal(await tx.get('a/b'), null); tx.set('a/b', { x: 1 }); });
  assert.deepEqual(fetch.calls[1].body.writes[0].currentDocument, { exists: false });
});

test('only the first write to a document carries its read condition', async () => {
  const fetch = fakeFetch([[200, { name: `${NAME}/a/b`, fields: {}, updateTime: 't1' }], [200, {}]]);
  await db(fetch).runTransaction(async (tx) => { await tx.get('a/b'); tx.update('a/b', { x: 1 }); tx.update('a/b', { y: 2 }); });
  const [first, second] = fetch.calls[1].body.writes;
  assert.deepEqual(first.currentDocument, { updateTime: 't1' });
  assert.deepEqual(second.currentDocument, { exists: true });
});

test('a transaction that only reads sends no commit', async () => {
  const fetch = fakeFetch([[200, { name: `${NAME}/a/b`, fields: toFields({ x: 1 }), updateTime: 't1' }]]);
  assert.deepEqual(await db(fetch).runTransaction(async (tx) => tx.get('a/b')), { x: 1 });
  assert.equal(fetch.calls.length, 1);
});

test('a transaction whose document changed meanwhile is rerun', async () => {
  const fetch = fakeFetch([
    [200, { name: `${NAME}/a/b`, fields: {}, updateTime: 't1' }], [400, { error: { status: 'FAILED_PRECONDITION' } }],
    [200, { name: `${NAME}/a/b`, fields: {}, updateTime: 't2' }], [200, {}],
  ]);
  let runs = 0;
  await db(fetch).runTransaction(async (tx) => { runs += 1; await tx.get('a/b'); tx.set('a/b', { x: 1 }); });
  assert.equal(runs, 2);
  assert.deepEqual(fetch.calls[3].body.writes[0].currentDocument, { updateTime: 't2' });
});

test('a transaction aborted by contention is rerun', async () => {
  const fetch = fakeFetch([
    [200, { name: `${NAME}/a/b`, fields: {}, updateTime: 't1' }], [409, { error: { status: 'ABORTED' } }],
    [200, { name: `${NAME}/a/b`, fields: {}, updateTime: 't1' }], [200, {}],
  ]);
  let runs = 0;
  await db(fetch).runTransaction(async (tx) => { runs += 1; await tx.get('a/b'); tx.set('a/b', { x: 1 }); });
  assert.equal(runs, 2);
});

test('a transaction refused for another reason is not rerun', async () => {
  const fetch = fakeFetch([
    [200, { name: `${NAME}/a/b`, fields: {}, updateTime: 't1' }], [403, { error: { message: 'Missing or insufficient permissions.' } }],
  ]);
  let runs = 0;
  await assert.rejects(
    db(fetch).runTransaction(async (tx) => { runs += 1; await tx.get('a/b'); tx.set('a/b', { x: 1 }); }),
    /Firestore 403 at :commit/,
  );
  assert.equal(runs, 1);
});
