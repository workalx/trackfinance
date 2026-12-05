// What each /api/<name> endpoint does for a signed-in user, and what Plaid's webhooks change.
// ctx = { db, plaid, tokenKey, env, webhookUrl, now, sleep }.
import { encryptToken, decryptToken } from './crypto.js';
import { plaidErrorCode } from './plaid.js';
import { claimLease, FREE_LEASE } from './lease.js';
import { findSameBank } from './items.js';
import { runSync, setItemStatus, itemPath, connectionPath } from './sync.js';

const INSTITUTION_NAME_MAX = 60;
const REMOVE_WAIT_MS = 1000;
const REMOVE_ATTEMPTS = 45;

export class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function ownedItem(uid, itemId, { db }) {
  if (typeof itemId !== 'string' || !itemId || itemId.includes('/')) throw new HttpError(400, 'invalid-argument');
  const item = await db.get(itemPath(itemId));
  if (!item || item.uid !== uid) throw new HttpError(403, 'permission-denied');
  return item;
}

const accessToken = (item, { tokenKey }) => decryptToken(item.token, tokenKey);

async function revokeAccess(token, { plaid }) {
  try {
    await plaid('/item/remove', { access_token: token });
  } catch (err) {
    if (!['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN'].includes(plaidErrorCode(err))) throw err;
  }
}

// Takes the connection's lease first, waiting out a sync that is running, so no sync can write entries after
// the connection is gone (account deletion wipes entries right after this).
async function removeItem(itemId, ctx) {
  const { db, now = Date.now, sleep = defaultSleep } = ctx;
  const path = itemPath(itemId);
  const leaseId = crypto.randomUUID();
  let item = null;
  for (let attempt = 0; ; attempt += 1) {
    const state = await db.runTransaction(async (tx) => {
      const data = await tx.get(path);
      if (!data) return 'gone';
      const claim = claimLease(data, now(), leaseId);
      if (claim) tx.update(path, claim);
      item = data;
      return claim ? 'ok' : 'busy';
    });
    if (state === 'gone') return;
    if (state === 'ok') break;
    if (attempt >= REMOVE_ATTEMPTS) throw new Error('bank connection is busy syncing');
    await sleep(REMOVE_WAIT_MS);
  }
  try {
    await revokeAccess(await accessToken(item, ctx), ctx);
  } catch (err) {
    // Hand the lease back so syncing and a retried disconnect aren't blocked until it expires.
    await db.batchWrite([{ update: path, data: FREE_LEASE, mustExist: true }]).catch(() => {});
    throw err;
  }
  await db.commit([{ delete: connectionPath(item.uid, itemId) }, { delete: path }]);
}

// Sandbox only: today-dated test purchases for a bank connected as user_transactions_dynamic.
const SANDBOX_PURCHASES = [
  { amount: 86.4, description: 'Costco Wholesale' },
  { amount: 65, description: 'Rogers Wireless Bill Payment' },
  { amount: 1200, description: 'INTERAC E-TRANSFER TO JOHN SMITH' },
  { amount: -2500, description: 'PAYROLL DEPOSIT ACME CORP' },
];

export const handlers = {
  async createLinkToken(uid, data, ctx) {
    const base = {
      user: { client_user_id: uid },
      client_name: 'TrackFinance',
      language: 'en',
      country_codes: ['CA'],
      webhook: ctx.webhookUrl,
    };
    // With an itemId Link opens in update mode, so the user can sign in to that bank again.
    const body = data?.itemId
      ? { ...base, access_token: await accessToken(await ownedItem(uid, data.itemId, ctx), ctx) }
      : { ...base, products: ['transactions'], transactions: { days_requested: 30 } };
    const res = await ctx.plaid('/link/token/create', body);
    return { linkToken: res.link_token };
  },

  async exchangePublicToken(uid, data, ctx) {
    const { publicToken, connectedOn, institutionName, institutionId } = data || {};
    if (typeof publicToken !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(connectedOn || '')) throw new HttpError(400, 'invalid-argument');
    const name = (typeof institutionName === 'string' && institutionName.trim().slice(0, INSTITUTION_NAME_MAX)) || 'Bank';
    const instId = typeof institutionId === 'string' && institutionId ? institutionId : null;
    const { access_token: token, item_id: itemId } = await ctx.plaid('/item/public_token/exchange', { public_token: publicToken });

    // From here on Plaid has granted access: if saving it fails, revoke it, so no connection is left that the app
    // doesn't know about (in Production Plaid bills for it).
    try {
      // The same bank connected twice would import every purchase twice: keep the existing connection instead.
      const mine = await ctx.db.queryEqual('plaidItems', 'uid', uid);
      const existingId = findSameBank(mine.map((r) => ({ id: r.id, institutionId: r.data.institutionId })), instId);
      if (existingId) {
        await revokeAccess(token, ctx);
        return { itemId: existingId, institutionName: name, duplicate: true };
      }

      const connectedAt = new Date((ctx.now || Date.now)());
      await ctx.db.commit([
        {
          set: itemPath(itemId),
          data: {
            uid, token: await encryptToken(token, ctx.tokenKey), cursor: null, institutionId: instId, institutionName: name,
            connectedOn, connectedAt, status: 'ok', lastSyncAt: null, recentTransfers: [], ...FREE_LEASE, syncAgain: false,
          },
        },
        { set: connectionPath(uid, itemId), data: { institutionName: name, status: 'ok', connectedAt, lastSyncAt: null } },
      ]);
    } catch (err) {
      await revokeAccess(token, ctx).catch((revokeErr) => console.error('[exchangePublicToken] revoke failed', { message: revokeErr.message }));
      throw err;
    }
    // No sync here: Plaid sends SYNC_UPDATES_AVAILABLE once the history is ready, and the user isn't kept waiting.
    return { itemId, institutionName: name, duplicate: false };
  },

  // `auto`: the app asking on open. It only collects what Plaid already has: asking the bank itself makes some
  // banks (CIBC, Plaid known issue KI123004) demand a new sign-in, so that stays with the user's own Sync now.
  async syncBank(uid, data, ctx) {
    const item = await ownedItem(uid, data?.itemId, ctx);
    if (data.auto === true) {
      if (item.status !== 'ok') return { ok: true, skipped: true };
      await runSync(data.itemId, ctx);
      return { ok: true };
    }
    // Asks Plaid to check the bank now rather than on its own schedule; whatever it finds arrives as a
    // SYNC_UPDATES_AVAILABLE webhook. A paid add-on in Production: when it's refused, the sync below still runs.
    try {
      await ctx.plaid('/transactions/refresh', { access_token: await accessToken(item, ctx) });
    } catch (err) {
      console.warn('[syncBank] refresh refused', { itemId: data.itemId, code: plaidErrorCode(err), message: err.message });
    }
    await runSync(data.itemId, ctx);
    return { ok: true };
  },

  // What went wrong in the app (Plaid Link's exit error, a failed call), so a failed sign-in can be traced.
  async reportBankProblem(uid, data) {
    const text = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);
    console.warn('[appBankProblem]', {
      uid, action: text(data?.action, 40), itemId: text(data?.itemId, 80), code: text(data?.code, 80), message: text(data?.message, 200),
    });
    return { ok: true };
  },

  async disconnectBank(uid, data, ctx) {
    await ownedItem(uid, data?.itemId, ctx);
    await removeItem(data.itemId, ctx);
    return { ok: true };
  },

  async disconnectAllBanks(uid, data, ctx) {
    const mine = await ctx.db.queryEqual('plaidItems', 'uid', uid);
    for (const { id } of mine) await removeItem(id, ctx);
    return { ok: true, removed: mine.length };
  },

  async sandboxAddPurchases(uid, data, ctx) {
    if (ctx.env.PLAID_ENV !== 'sandbox') throw new HttpError(400, 'sandbox-only');
    const token = await accessToken(await ownedItem(uid, data?.itemId, ctx), ctx);
    const today = new Date((ctx.now || Date.now)()).toISOString().slice(0, 10);
    await ctx.plaid('/sandbox/transactions/create', {
      access_token: token,
      transactions: SANDBOX_PURCHASES.map((p) => ({ ...p, date_transacted: today, date_posted: today, iso_currency_code: 'CAD' })),
    });
    await ctx.plaid('/sandbox/item/fire_webhook', { access_token: token, webhook_code: 'SYNC_UPDATES_AVAILABLE' });
    return { ok: true, added: SANDBOX_PURCHASES.length };
  },
};

const LOGIN_REQUIRED_CODES = new Set(['PENDING_EXPIRATION', 'PENDING_DISCONNECT']);

// Called only after the webhook's signature checked out.
export async function handleWebhook(body, ctx) {
  const { webhook_type: type, webhook_code: code, item_id: itemId, error } = body || {};
  console.log('[plaidWebhook]', { type, code, itemId, errorCode: error?.error_code || null });
  if (typeof itemId !== 'string' || !itemId || itemId.includes('/')) return;
  const reason = ['webhook', type, code, error?.error_code].filter(Boolean).join(' ');
  if (type === 'TRANSACTIONS' && code === 'SYNC_UPDATES_AVAILABLE') await runSync(itemId, ctx);
  else if (type === 'ITEM' && code === 'ERROR' && error?.error_code === 'ITEM_LOGIN_REQUIRED') await setItemStatus(itemId, 'login_required', ctx, reason);
  else if (type === 'ITEM' && LOGIN_REQUIRED_CODES.has(code)) await setItemStatus(itemId, 'login_required', ctx, reason);
  else if (type === 'ITEM' && code === 'LOGIN_REPAIRED') await setItemStatus(itemId, 'ok', ctx, reason);
}
