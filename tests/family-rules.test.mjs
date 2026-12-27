import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';

const project = 'demo-trackfinance-family';
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
assert.match(firestoreHost, /^(localhost|127\.0\.0\.1):\d+$/);
assert.match(authHost, /^(localhost|127\.0\.0\.1):\d+$/);
const documents = 'projects/' + project + '/databases/(default)/documents';
const base = 'http://' + firestoreHost + '/v1/' + documents;
const uniqueId = () => randomBytes(10).toString('hex');

function value(data) {
  if (data === null) return { nullValue: null };
  if (data instanceof Date) return { timestampValue: data.toISOString() };
  if (typeof data === 'number') return { doubleValue: data };
  if (Array.isArray(data)) return { arrayValue: { values: data.map(value) } };
  return { stringValue: data };
}

function write(path, fields, options = {}) {
  return {
    update: { name: documents + '/' + path, fields: Object.fromEntries(
      Object.entries(fields).map(([key, val]) => [key, value(val)]),
    ) },
    ...options,
  };
}

const link = (uid) => 'familyLinks/' + uid;
const entries = (uid) => 'users/' + uid + '/entries';
const sharing = (familyId, mode = 'private', selectedIds = []) => ({ familyId, mode, selectedIds, currency: 'CAD' });
const remove = (path) => ({ delete: documents + '/' + path });

async function account() {
  const url = 'http://' + authHost + '/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: uniqueId() + '@test.example', password: 'local-test-account', returnSecureToken: true }),
  });
  assert.equal(res.status, 200);
  const user = await res.json();
  return { uid: user.localId, token: user.idToken };
}

async function check(account, path, status, body) {
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(account ? { Authorization: 'Bearer ' + account.token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await res.json();
  assert.equal(res.status, status, JSON.stringify(result));
  return result;
}

const commit = (account, status, ...writes) => check(account, ':commit', status, { writes });
const get = (account, path, status = 200) => check(account, '/' + path, status);
const listFolder = (account, uid, folder, status = 200) => check(account, '/users/' + uid + ':runQuery', status, {
  structuredQuery: {
    from: [{ collectionId: 'entries' }],
    where: { fieldFilter: { field: { fieldPath: 'folder' }, op: 'EQUAL', value: value(folder) } },
  },
});

test('family access is private by default, scoped to two accounts, and revocable', async (t) => {
  const [host, guest, outsider] = await Promise.all([account(), account(), account()]);
  const familyId = uniqueId();
  const family = 'families/' + familyId;
  const expense = (id) => entries(guest.uid) + '/' + id;
  const invitation = write(family, { hostUid: host.uid, guestUid: null }, {
    updateTransforms: [{ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' }],
  });

  await t.test('creation requires a matching private link and keeps expenses private', async () => {
    await commit(host, 403, invitation);
    await commit(host, 200, invitation, write(link(host.uid), sharing(familyId)));
    await commit(host, 200, write(link(host.uid), { ...sharing(familyId), displayName: 'Alex' }));
    await commit(host, 403, write(link(host.uid), { ...sharing(familyId), displayName: 'a'.repeat(61) }));
    await commit(guest, 200, write(expense('groceries'), { amount: 14, folder: 'Food' }),
      write(expense('private'), { amount: 22, folder: 'Private' }));
    await get(null, family, 403);
    await get(guest, family);
    await get(guest, 'families', 403);
    await get(guest, link(host.uid), 403);
    await get(host, expense('groceries'), 403);
    await commit(host, 200, write(entries(host.uid) + '/preconfigured', { amount: 11, folder: 'Food' }));
    await commit(host, 200, write(link(host.uid), { ...sharing(familyId, 'all'), displayName: 'Alex' }));
    await get(guest, entries(host.uid) + '/preconfigured', 403);
  });

  const accept = (user) => write(family, { guestUid: user.uid }, { updateMask: { fieldPaths: ['guestUid'] } });
  await t.test('one different account can accept and gain the preconfigured grant', async () => {
    await commit(guest, 403, accept(guest));
    await commit(host, 403, accept(host));
    await commit(guest, 403, accept(guest), write(link(guest.uid), sharing(familyId, 'all')));
    await commit(guest, 200, accept(guest), write(link(guest.uid), sharing(familyId)));
    await get(host, link(guest.uid));
    await get(guest, entries(host.uid) + '/preconfigured');
    assert.equal((await get(guest, link(host.uid))).fields.displayName.stringValue, 'Alex');
    await commit(outsider, 403, accept(outsider), write(link(outsider.uid), sharing(familyId)));
    await get(outsider, family, 403);
    await get(host, expense('groceries'), 403);
  });

  await t.test('only the owner may enable sharing and selected purchases cannot be listed', async () => {
    await commit(host, 403, write(link(guest.uid), sharing(familyId, 'all')));
    await commit(guest, 200, write(link(guest.uid), sharing(familyId, 'selected', ['groceries'])));
    await get(host, expense('groceries'));
    await get(host, expense('private'), 403);
    await get(host, entries(guest.uid), 403);
    await get(outsider, expense('groceries'), 403);
    await commit(host, 403, write(expense('groceries'), { amount: 1 }));
  });

  await t.test('all mode covers future entries while profile and bank connections stay private', async () => {
    await commit(guest, 200, write(link(guest.uid), sharing(familyId, 'all')));
    await commit(guest, 200, write(expense('new'), { amount: 50 }));
    await get(host, expense('new'));
    const list = await get(host, entries(guest.uid));
    assert.equal(list.documents.length, 3);
    await get(host, 'users/' + guest.uid, 403);
    await get(host, 'users/' + guest.uid + '/bankConnections', 403);
  });

  await t.test('selected folders allow bounded queries, future purchases and reclassification', async () => {
    const folderRule = { ...sharing(familyId, 'folders'), selectedFolders: ['Food'] };
    await commit(host, 403, write(link(guest.uid), folderRule));
    await commit(guest, 200, write(link(guest.uid), folderRule));
    await commit(guest, 200, write(expense('bank'), { folder: 'Food', amount: 45, source: 'bank' }),
      write(expense('other'), { folder: 'New folder', amount: 100, source: 'bank' }));
    await get(host, expense('bank'));
    await get(host, expense('other'), 403);
    await get(host, entries(guest.uid), 403);
    await listFolder(host, guest.uid, 'New folder', 403);
    await listFolder(outsider, guest.uid, 'Food', 403);
    const first = await listFolder(host, guest.uid, 'Food');
    assert.deepEqual(first.map((row) => row.document.name.split('/').at(-1)).sort(), ['bank', 'groceries']);

    await commit(guest, 200, write(expense('groceries'), { folder: 'New folder', amount: 14 }));
    await get(host, expense('groceries'), 403);
    await commit(guest, 200, write(link(guest.uid), { ...folderRule, selectedFolders: ['Market'] }),
      write(expense('bank'), { folder: 'Market', amount: 45, source: 'bank' }));
    await listFolder(host, guest.uid, 'Food', 403);
    assert.equal((await listFolder(host, guest.uid, 'Market'))[0].document.name.split('/').at(-1), 'bank');

    await commit(guest, 200, write(link(guest.uid), sharing(familyId, 'all')));
    await get(host, expense('bank'));
    await get(host, expense('other'));
  });

  await t.test('selection edits and leaving revoke access while preserving the original entries', async () => {
    await commit(guest, 200, write(link(guest.uid), sharing(familyId, 'selected', ['new'])));
    await get(host, expense('groceries'), 403);
    await get(host, expense('new'));
    await commit(guest, 403, remove(family));
    await commit(outsider, 403, remove(family), remove(link(host.uid)), remove(link(guest.uid)));
    await commit(guest, 200, remove(family), remove(link(host.uid)), remove(link(guest.uid)));
    await get(host, expense('new'), 403);
    await get(guest, expense('new'));
    await get(guest, link(guest.uid), 404);
  });

  await t.test('a pending invite can be cancelled, and an expired one cannot be accepted', async () => {
    const expired = 'families/' + uniqueId();
    await commit({ token: 'owner' }, 200, write(expired, {
      hostUid: host.uid, guestUid: null, createdAt: new Date(Date.now() - 8 * 86400000),
    }));
    await get(outsider, expired, 403);
    await get(host, expired);
    await commit(host, 200, invitation, write(link(host.uid), sharing(familyId)));
    await commit(host, 200, remove(family), remove(link(host.uid)));
    await get(outsider, family, 403);
  });
});
