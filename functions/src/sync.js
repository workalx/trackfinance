// Pulls new transactions for one bank connection and writes them into the user's entries.
// A Firestore lease keeps a webhook and the scheduled sync from running the same connection at once;
// whoever finds the lease taken asks the running sync to go round once more instead.
import { randomUUID } from 'node:crypto';
import { getFirestore, FieldValue, FieldPath } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { plaid, plaidErrorCode, TOKEN_KEY } from './plaid.js';
import { decryptToken } from './crypto.js';
import { planSync } from './plan.js';
import { FOLDERS } from './rules.js';
import { claimLease, holdsLease, FREE_LEASE } from './lease.js';

const MAX_ROUNDS = 3;
const PAGE_RESTARTS = 3;
const FIXED_FOLDERS = [FOLDERS.products, FOLDERS.mandatory, FOLDERS.other];
// Mirrors DEFAULT_STORES_BY_FOLDER in app.js: these stores are already offered without being saved.
const DEFAULT_STORES_BY_FOLDER = { [FOLDERS.products]: ['Walmart', 'Dollarama', 'Freshco', 'Costco'] };
const NOT_FOUND = 5;

// Thrown when this sync's lease was lost (the connection was removed or someone took over): nothing more is written.
class LeaseLost extends Error {}

async function takeLease(db, ref, leaseId) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const claim = claimLease(snap.data(), Date.now(), leaseId);
    tx.update(ref, claim ? { ...claim, syncAgain: false } : { syncAgain: true });
    return Boolean(claim);
  });
}

async function assertLease(ref, leaseId) {
  if (!holdsLease((await ref.get()).data(), leaseId, Date.now())) throw new LeaseLost();
}

// Releases the lease, or keeps it and returns true when someone asked for another round meanwhile.
async function finishRound(db, ref, leaseId) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!holdsLease(snap.data(), leaseId, Date.now())) return false;
    const again = snap.get('syncAgain') === true;
    tx.update(ref, again ? { syncAgain: false } : FREE_LEASE);
    return again;
  });
}

async function releaseLease(db, ref, leaseId) {
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (holdsLease(snap.data(), leaseId, Date.now())) tx.update(ref, FREE_LEASE);
  });
}

export async function setItemStatus(itemId, status) {
  const db = getFirestore();
  const ref = db.collection('plaidItems').doc(itemId);
  const snap = await ref.get();
  if (!snap.exists) return;
  await ref.update({ status });
  await db.doc(`users/${snap.get('uid')}/bankConnections/${itemId}`).set({ status }, { merge: true });
}

async function fetchChanges(accessToken, startCursor) {
  for (let restart = 0; ; restart += 1) {
    const changes = { added: [], modified: [], removed: [] };
    let cursor = startCursor || undefined;
    try {
      let hasMore = true;
      while (hasMore) {
        const { data } = await plaid().transactionsSync({ access_token: accessToken, cursor, count: 500 });
        changes.added.push(...data.added);
        changes.modified.push(...data.modified);
        changes.removed.push(...data.removed);
        cursor = data.next_cursor;
        hasMore = data.has_more;
      }
      return { changes, cursor };
    } catch (err) {
      if (plaidErrorCode(err) !== 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' || restart >= PAGE_RESTARTS) throw err;
    }
  }
}

async function syncOnce(db, ref, leaseId) {
  const item = (await ref.get()).data();
  if (!holdsLease(item, leaseId, Date.now())) throw new LeaseLost();
  const { changes, cursor } = await fetchChanges(decryptToken(item.token, TOKEN_KEY.value()), item.cursor);

  const userRef = db.collection('users').doc(item.uid);
  const entriesRef = userRef.collection('entries');
  const profile = (await userRef.get()).data() || {};
  const referenced = [
    ...changes.added.map((tx) => tx.pending_transaction_id).filter(Boolean),
    ...changes.modified.map((tx) => tx.transaction_id),
  ].map((id) => entriesRef.doc(`plaid_${id}`));
  const existing = new Map();
  if (referenced.length) {
    (await db.getAll(...referenced)).filter((s) => s.exists).forEach((s) => existing.set(s.id, s.data()));
  }

  const plan = planSync(changes, {
    itemId: ref.id,
    connectedOn: item.connectedOn,
    rules: profile.bankFolderRules || {},
    folders: [...FIXED_FOLDERS, ...(profile.customFolders || [])],
    existing,
    recentTransfers: item.recentTransfers || [],
  });

  // Re-checked right before writing: a connection removed while Plaid was answering must not get entries back.
  await assertLease(ref, leaseId);
  // A user may delete an entry between our read and our write: a missing entry is fine, any other failure is not,
  // and then the cursor stays where it was so the next sync retries the whole batch (ids are deterministic).
  const bulk = db.bulkWriter();
  bulk.onWriteError((err) => err.code !== NOT_FOUND && err.failedAttempts < 3);
  const failures = [];
  const track = (p) => p.catch((err) => { if (err.code !== NOT_FOUND) failures.push(err); });
  plan.writes.forEach(({ id, data, merge }) => {
    const doc = entriesRef.doc(id);
    track(merge ? bulk.update(doc, data) : bulk.set(doc, { ...data, createdAt: FieldValue.serverTimestamp() }));
  });
  plan.deletes.forEach((id) => track(bulk.delete(entriesRef.doc(id))));
  await bulk.close();
  if (failures.length) throw failures[0];

  const newStores = plan.stores.filter(({ folder, store }) => !(DEFAULT_STORES_BY_FOLDER[folder] || []).includes(store)
    && !((profile.storesByFolder || {})[folder] || []).includes(store));
  if (newStores.length && profile.storesByFolder !== undefined) {
    const args = newStores.flatMap(({ folder, store }) => [new FieldPath('storesByFolder', folder), FieldValue.arrayUnion(store)]);
    await userRef.update(...args).catch((err) => logger.warn('[sync] store list update failed', { err: err.message }));
  }

  // The cursor only moves forward under our own lease, so an overtaken sync can't rewind it.
  const lastSyncAt = FieldValue.serverTimestamp();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!holdsLease(snap.data(), leaseId, Date.now())) throw new LeaseLost();
    tx.update(ref, { cursor, recentTransfers: plan.recentTransfers, lastSyncAt, status: 'ok' });
  });
  await userRef.collection('bankConnections').doc(ref.id).set({ lastSyncAt, status: 'ok' }, { merge: true });
  logger.info('[sync] done', { itemId: ref.id, written: plan.writes.length, deleted: plan.deletes.length });
}

export async function runSync(itemId) {
  const db = getFirestore();
  const ref = db.collection('plaidItems').doc(itemId);
  const leaseId = randomUUID();
  if (!(await takeLease(db, ref, leaseId))) return;
  try {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      await syncOnce(db, ref, leaseId);
      if (!(await finishRound(db, ref, leaseId))) return;
    }
    await releaseLease(db, ref, leaseId);
  } catch (err) {
    await releaseLease(db, ref, leaseId).catch(() => {});
    if (err instanceof LeaseLost) {
      logger.info('[sync] lease lost, stopping', { itemId });
      return;
    }
    if (plaidErrorCode(err) === 'ITEM_LOGIN_REQUIRED') {
      await setItemStatus(itemId, 'login_required');
      return;
    }
    throw err;
  }
}
