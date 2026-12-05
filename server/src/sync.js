// Pulls new transactions for one bank connection and writes them into the user's entries.
// A lease on the plaidItems doc keeps a webhook, "Sync now" and the cron from running the same connection at once;
// whoever finds the lease taken asks the running sync to go round once more instead.
import { planSync } from './plan.js';
import { FOLDERS } from './rules.js';
import { claimLease, holdsLease, FREE_LEASE } from './lease.js';
import { decryptToken } from './crypto.js';
import { plaidErrorCode } from './plaid.js';

const MAX_ROUNDS = 3;
const PAGE_RESTARTS = 3;
const BATCH_LIMIT = 500;
// Outgoing requests one more round can take (lease, reads, a Plaid page, writes, cursor), with room to spare.
// The Workers Free plan allows 50 per invocation.
const ROUND_REQUEST_RESERVE = 20;
const FIXED_FOLDERS = [FOLDERS.products, FOLDERS.mandatory, FOLDERS.other];
// Mirrors DEFAULT_STORES_BY_FOLDER in app.js: these stores are already offered without being saved.
const DEFAULT_STORES_BY_FOLDER = { [FOLDERS.products]: ['Walmart', 'Dollarama', 'Freshco', 'Costco'] };
// gRPC codes for "the document is gone": fine for an update of an entry the user deleted meanwhile.
const MISSING_CODES = new Set([5, 9]);

export const itemPath = (itemId) => `plaidItems/${itemId}`;
export const connectionPath = (uid, itemId) => `users/${uid}/bankConnections/${itemId}`;

// Thrown when this sync's lease was lost (the connection was removed or someone took over): nothing more is written.
class LeaseLost extends Error {}

function takeLease(db, path, leaseId, now) {
  return db.runTransaction(async (tx) => {
    const data = await tx.get(path);
    if (!data) return false;
    const claim = claimLease(data, now(), leaseId);
    tx.update(path, claim ? { ...claim, syncAgain: false } : { syncAgain: true });
    return Boolean(claim);
  });
}

// Releases the lease, or keeps it and returns true when someone asked for another round meanwhile.
// Without enough requests left for a round, the lease is released with syncAgain still set: the next
// webhook, "Sync now" or cron run picks it up.
function finishRound(db, path, leaseId, now, canRunRound) {
  return db.runTransaction(async (tx) => {
    const data = await tx.get(path);
    if (!holdsLease(data, leaseId, now())) return false;
    const again = data.syncAgain === true && canRunRound;
    tx.update(path, again ? { syncAgain: false } : FREE_LEASE);
    return again;
  });
}

function releaseLease(db, path, leaseId, now) {
  return db.runTransaction(async (tx) => {
    if (holdsLease(await tx.get(path), leaseId, now())) tx.update(path, FREE_LEASE);
  });
}

// `reason` (what Plaid said, and where) stays on the server-only doc, so a lost sign-in can be traced later.
export async function setItemStatus(itemId, status, { db, now = Date.now }, reason) {
  const item = await db.get(itemPath(itemId));
  if (!item) return;
  console.warn('[status]', { itemId, from: item.status, to: status, reason });
  await db.batchWrite([
    { update: itemPath(itemId), data: { status, statusReason: reason, statusChangedAt: new Date(now()) }, mustExist: true },
    { update: connectionPath(item.uid, itemId), data: { status }, mustExist: true },
  ]);
}

async function fetchChanges(plaid, accessToken, startCursor) {
  for (let restart = 0; ; restart += 1) {
    const changes = { added: [], modified: [], removed: [] };
    let cursor = startCursor || undefined;
    try {
      let hasMore = true;
      while (hasMore) {
        const data = await plaid('/transactions/sync', { access_token: accessToken, cursor, count: 500 });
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

async function syncOnce(itemId, { db, plaid, tokenKey, now }, leaseId) {
  const path = itemPath(itemId);
  const item = await db.get(path);
  if (!holdsLease(item, leaseId, now())) throw new LeaseLost();
  const { changes, cursor } = await fetchChanges(plaid, await decryptToken(item.token, tokenKey), item.cursor);

  const userPath = `users/${item.uid}`;
  const entryPath = (id) => `${userPath}/entries/${id}`;
  const profile = (await db.get(userPath)) || {};
  const referenced = [
    ...changes.added.map((tx) => tx.pending_transaction_id).filter(Boolean),
    ...changes.modified.map((tx) => tx.transaction_id),
  ].map((id) => entryPath(`plaid_${id}`));
  const existing = new Map([...(await db.getAll(referenced))].map(([p, data]) => [p.split('/').pop(), data]));

  const plan = planSync(changes, {
    itemId,
    connectedOn: item.connectedOn,
    rules: profile.bankFolderRules || {},
    folders: [...FIXED_FOLDERS, ...(profile.customFolders || [])],
    existing,
    recentTransfers: item.recentTransfers || [],
  });

  // Re-checked right before writing: a connection removed while Plaid was answering must not get entries back.
  if (!holdsLease(await db.get(path), leaseId, now())) throw new LeaseLost();
  const createdAt = new Date(now());
  // One request may write each document only once: a delete wins over any write to the same entry.
  const byPath = new Map();
  plan.writes.forEach(({ id, data, merge }) => byPath.set(entryPath(id), merge
    ? { update: entryPath(id), data, mustExist: true }
    : { set: entryPath(id), data: { ...data, createdAt } }));
  plan.deletes.forEach((id) => byPath.set(entryPath(id), { delete: entryPath(id) }));
  const ops = [...byPath.values()];
  // Any failure other than a missing entry keeps the cursor where it was, so the next sync retries the whole batch
  // (entry ids are deterministic, so retrying can't duplicate anything).
  for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
    const chunk = ops.slice(i, i + BATCH_LIMIT);
    const results = await db.batchWrite(chunk);
    const failed = results.find((r, j) => !r.ok && !(chunk[j].mustExist && MISSING_CODES.has(r.code)));
    if (failed) throw new Error(`entry write failed with code ${failed.code}`);
  }

  const storesByFolder = profile.storesByFolder;
  const newStores = plan.stores.filter(({ folder, store }) => !(DEFAULT_STORES_BY_FOLDER[folder] || []).includes(store)
    && !((storesByFolder || {})[folder] || []).includes(store));
  // A nicety for the store suggestions: one write to the profile, and a failure never blocks the sync.
  if (newStores.length && storesByFolder !== undefined) {
    const byFolder = new Map();
    newStores.forEach(({ folder, store }) => byFolder.set(folder, new Set([...(byFolder.get(folder) || []), store])));
    const fields = [...byFolder].map(([folder, stores]) => ({ field: ['storesByFolder', folder], values: [...stores] }));
    try {
      const [result] = await db.batchWrite([{ arrayUnion: userPath, fields }]);
      if (!result.ok) console.warn('[sync] store list update failed', { itemId, code: result.code });
    } catch (err) {
      console.warn('[sync] store list update failed', { itemId, message: err.message });
    }
  }

  // The cursor only moves forward under our own lease, so an overtaken sync can't rewind it.
  const lastSyncAt = new Date(now());
  await db.runTransaction(async (tx) => {
    if (!holdsLease(await tx.get(path), leaseId, now())) throw new LeaseLost();
    tx.update(path, { cursor, recentTransfers: plan.recentTransfers, lastSyncAt, status: 'ok' });
  });
  await db.batchWrite([{ update: connectionPath(item.uid, itemId), data: { lastSyncAt, status: 'ok' }, mustExist: true }]);
  console.log('[sync] done', { itemId, written: plan.writes.length, deleted: plan.deletes.length });
}

export async function runSync(itemId, deps) {
  const ctx = { now: Date.now, ...deps };
  const { db, now } = ctx;
  const path = itemPath(itemId);
  const leaseId = crypto.randomUUID();
  if (!(await takeLease(db, path, leaseId, now))) return;
  try {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      await syncOnce(itemId, ctx, leaseId);
      const canRunRound = !ctx.budget || ctx.budget.remaining() >= ROUND_REQUEST_RESERVE;
      if (!(await finishRound(db, path, leaseId, now, canRunRound))) return;
    }
    await releaseLease(db, path, leaseId, now);
  } catch (err) {
    await releaseLease(db, path, leaseId, now).catch(() => {});
    if (err instanceof LeaseLost) {
      console.log('[sync] lease lost, stopping', { itemId });
      return;
    }
    if (plaidErrorCode(err) === 'ITEM_LOGIN_REQUIRED') {
      await setItemStatus(itemId, 'login_required', ctx, 'sync ITEM_LOGIN_REQUIRED');
      return;
    }
    throw err;
  }
}
