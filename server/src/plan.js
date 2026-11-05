// Turns one batch of Plaid /transactions/sync changes into the Firestore writes to make. Pure: the caller loads
// `existing` (entries this batch may replace or update) and applies the result.
import { skipReason, chooseFolder, toEntry, storeName, matchOwnTransfers, dayNumber, txDate, cents } from './rules.js';

const RECENT_TRANSFER_DAYS = 7;
const entryId = (transactionId) => `plaid_${transactionId}`;
const detailed = (tx) => (tx.personal_finance_category || {}).detailed;
const isAccountTransferOut = (tx) => detailed(tx) === 'TRANSFER_OUT_ACCOUNT_TRANSFER';
const isAccountTransferIn = (tx) => detailed(tx) === 'TRANSFER_IN_ACCOUNT_TRANSFER';

const transferRecord = (tx, kind) => ({
  id: tx.transaction_id, kind, amount: cents(tx.amount) / 100, date: txDate(tx),
  account_id: tx.account_id, imported: false, paired: false,
});
const asTx = (r) => ({ transaction_id: r.id, amount: r.amount, date: r.date, account_id: r.account_id });

export function planSync({ added = [], modified = [], removed = [] }, ctx) {
  const { itemId, connectedOn, rules, folders, existing } = ctx;
  const unique = [...new Map(added.map((tx) => [tx.transaction_id, tx])).values()];
  const candidates = unique.filter((tx) => !skipReason(tx, { connectedOn }));

  // Own-account transfers: remember recent ones so a pair split across two syncs is still found.
  // Transactions Plaid has removed (including pending ones that just posted) can't be half of a pair any more.
  const gone = new Set([
    ...removed.map((r) => r.transaction_id),
    ...unique.map((tx) => tx.pending_transaction_id).filter(Boolean),
  ]);
  const recent = (ctx.recentTransfers || []).filter((r) => !gone.has(r.id)).map((r) => ({ ...r }));
  const known = new Set(recent.map((r) => r.id));
  const newOuts = candidates.filter(isAccountTransferOut).filter((tx) => !known.has(tx.transaction_id));
  newOuts.forEach((tx) => recent.push(transferRecord(tx, 'out')));
  unique.filter(isAccountTransferIn).filter((tx) => !known.has(tx.transaction_id))
    .forEach((tx) => recent.push(transferRecord(tx, 'in')));

  const byId = new Map(recent.map((r) => [r.id, r]));
  const open = (kind) => recent.filter((r) => r.kind === kind && !r.paired).map(asTx);
  const ownTransfers = new Set();
  const deletes = new Set();
  matchOwnTransfers(open('out'), open('in')).forEach((inId, outId) => {
    const out = byId.get(outId);
    out.paired = true;
    byId.get(inId).paired = true;
    if (out.imported) deletes.add(entryId(outId));
    else ownTransfers.add(outId);
  });
  newOuts.forEach((tx) => {
    if (!ownTransfers.has(tx.transaction_id)) byId.get(tx.transaction_id).imported = true;
  });

  const writes = [];
  const stores = [];
  candidates.filter((tx) => !ownTransfers.has(tx.transaction_id)).forEach((tx) => {
    const pendingId = tx.pending_transaction_id && entryId(tx.pending_transaction_id);
    const previous = pendingId ? existing.get(pendingId) : undefined;
    const folder = chooseFolder(tx, { rules, folders });
    const { id, data } = toEntry(tx, { itemId, folder, previous });
    writes.push({ id, data, merge: false });
    if (previous) deletes.add(pendingId);
    else stores.push({ folder, store: storeName(tx) });
  });

  modified.forEach((tx) => {
    const id = entryId(tx.transaction_id);
    if (!existing.has(id)) return;
    const { data } = toEntry(tx, { itemId, folder: null });
    const { amount, day, month, year, currency } = data;
    writes.push({ id, merge: true, data: { amount, day, month, year, currency } });
  });

  removed.forEach(({ transaction_id: transactionId }) => deletes.add(entryId(transactionId)));

  const newest = Math.max(...recent.map((r) => dayNumber(r.date)));
  const recentTransfers = recent.filter((r) => newest - dayNumber(r.date) <= RECENT_TRANSFER_DAYS);

  return { writes, deletes: [...deletes], stores, recentTransfers };
}
