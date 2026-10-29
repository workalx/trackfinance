import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { setGlobalOptions } from 'firebase-functions/v2';
import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { logger } from 'firebase-functions';
import { plaid, plaidErrorCode, SECRETS, TOKEN_KEY, PLAID_ENV, PLAID_WEBHOOK_URL } from './src/plaid.js';
import { encryptToken, decryptToken } from './src/crypto.js';
import { runSync, setItemStatus } from './src/sync.js';
import { verifyPlaidWebhook } from './src/webhook.js';

initializeApp();
setGlobalOptions({ region: 'northamerica-northeast1', maxInstances: 5 });

const db = () => getFirestore();
const INSTITUTION_NAME_MAX = 60;

function requireUser(req) {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  return req.auth.uid;
}

async function ownedItem(uid, itemId) {
  if (typeof itemId !== 'string' || !itemId) throw new HttpsError('invalid-argument', 'itemId is required.');
  const snap = await db().collection('plaidItems').doc(itemId).get();
  if (!snap.exists || snap.get('uid') !== uid) throw new HttpsError('permission-denied', 'Not your bank connection.');
  return snap;
}

// Plaid and Firestore failures reach the browser as one generic error; the details stay in the function log.
async function guarded(name, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    logger.error(`[${name}] failed`, { code: plaidErrorCode(err), message: err.message });
    throw new HttpsError('internal', 'Bank request failed.');
  }
}

const accessToken = (snap) => decryptToken(snap.get('token'), TOKEN_KEY.value());

async function removeItem(snap) {
  try {
    await plaid().itemRemove({ access_token: accessToken(snap) });
  } catch (err) {
    if (!['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN'].includes(plaidErrorCode(err))) throw err;
  }
  await db().doc(`users/${snap.get('uid')}/bankConnections/${snap.id}`).delete();
  await snap.ref.delete();
}

export const createLinkToken = onCall({ secrets: SECRETS }, (req) => guarded('createLinkToken', async () => {
  const uid = requireUser(req);
  const base = {
    user: { client_user_id: uid },
    client_name: 'TrackFinance',
    language: 'en',
    country_codes: ['CA'],
    webhook: PLAID_WEBHOOK_URL.value(),
  };
  // With an itemId Link opens in update mode, so the user can sign in to that bank again.
  const body = req.data?.itemId
    ? { ...base, access_token: accessToken(await ownedItem(uid, req.data.itemId)) }
    : { ...base, products: ['transactions'], transactions: { days_requested: 30 } };
  const { data } = await plaid().linkTokenCreate(body);
  return { linkToken: data.link_token };
}));

export const exchangePublicToken = onCall({ secrets: SECRETS }, (req) => guarded('exchangePublicToken', async () => {
  const uid = requireUser(req);
  const { publicToken, connectedOn, institutionName } = req.data || {};
  if (typeof publicToken !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(connectedOn || '')) {
    throw new HttpsError('invalid-argument', 'publicToken and connectedOn (YYYY-MM-DD) are required.');
  }
  const name = (typeof institutionName === 'string' && institutionName.trim().slice(0, INSTITUTION_NAME_MAX)) || 'Bank';
  const { data } = await plaid().itemPublicTokenExchange({ public_token: publicToken });
  const now = FieldValue.serverTimestamp();
  await db().collection('plaidItems').doc(data.item_id).set({
    uid,
    token: encryptToken(data.access_token, TOKEN_KEY.value()),
    cursor: null,
    institutionName: name,
    connectedOn,
    connectedAt: now,
    status: 'ok',
    lastSyncAt: null,
    recentTransfers: [],
    syncLockUntil: null,
    syncAgain: false,
  });
  await db().doc(`users/${uid}/bankConnections/${data.item_id}`).set({
    institutionName: name, status: 'ok', connectedAt: now, lastSyncAt: null,
  });
  // Plaid may still be preparing the history; the SYNC_UPDATES_AVAILABLE webhook brings it in when ready.
  await runSync(data.item_id).catch((err) => logger.warn('[exchangePublicToken] first sync failed', { message: err.message }));
  return { itemId: data.item_id, institutionName: name };
}));

export const syncBank = onCall({ secrets: SECRETS, timeoutSeconds: 120 }, (req) => guarded('syncBank', async () => {
  const uid = requireUser(req);
  const snap = await ownedItem(uid, req.data?.itemId);
  await runSync(snap.id);
  return { ok: true };
}));

export const disconnectBank = onCall({ secrets: SECRETS }, (req) => guarded('disconnectBank', async () => {
  const uid = requireUser(req);
  await removeItem(await ownedItem(uid, req.data?.itemId));
  return { ok: true };
}));

export const disconnectAllBanks = onCall({ secrets: SECRETS }, (req) => guarded('disconnectAllBanks', async () => {
  const uid = requireUser(req);
  const snaps = await db().collection('plaidItems').where('uid', '==', uid).get();
  for (const snap of snaps.docs) await removeItem(snap);
  return { ok: true, removed: snaps.size };
}));

// Sandbox only: adds today-dated test purchases to a connected test bank and asks Plaid to announce them,
// so the whole import path can be tried without real money. Needs a bank connected as user_transactions_dynamic.
const SANDBOX_PURCHASES = [
  { amount: 86.4, description: 'Costco Wholesale' },
  { amount: 65, description: 'Rogers Wireless Bill Payment' },
  { amount: 1200, description: 'INTERAC E-TRANSFER TO JOHN SMITH' },
  { amount: -2500, description: 'PAYROLL DEPOSIT ACME CORP' },
];

export const sandboxAddPurchases = onCall({ secrets: SECRETS }, (req) => guarded('sandboxAddPurchases', async () => {
  if (PLAID_ENV.value() !== 'sandbox') throw new HttpsError('failed-precondition', 'Sandbox only.');
  const uid = requireUser(req);
  const token = accessToken(await ownedItem(uid, req.data?.itemId));
  const today = new Date().toISOString().slice(0, 10);
  await plaid().sandboxTransactionsCreate({
    access_token: token,
    transactions: SANDBOX_PURCHASES.map((p) => ({
      ...p, date_transacted: today, date_posted: today, iso_currency_code: 'CAD',
    })),
  });
  await plaid().sandboxItemFireWebhook({ access_token: token, webhook_code: 'SYNC_UPDATES_AVAILABLE' });
  return { ok: true, added: SANDBOX_PURCHASES.length };
}));

const verificationKeys = new Map();

async function getVerificationKey(kid) {
  if (!verificationKeys.has(kid)) {
    const { data } = await plaid().webhookVerificationKeyGet({ key_id: kid });
    verificationKeys.set(kid, data.key);
  }
  return verificationKeys.get(kid);
}

const LOGIN_REQUIRED_CODES = new Set(['PENDING_EXPIRATION', 'PENDING_DISCONNECT']);

export const plaidWebhook = onRequest({ secrets: SECRETS, timeoutSeconds: 120 }, async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).end();
    return;
  }
  const ok = await verifyPlaidWebhook({ jwt: req.get('plaid-verification'), rawBody: req.rawBody, getKey: getVerificationKey });
  if (!ok) {
    res.status(401).end();
    return;
  }
  const { webhook_type: type, webhook_code: code, item_id: itemId, error } = req.body || {};
  try {
    if (type === 'TRANSACTIONS' && code === 'SYNC_UPDATES_AVAILABLE') await runSync(itemId);
    else if (type === 'ITEM' && code === 'ERROR' && error?.error_code === 'ITEM_LOGIN_REQUIRED') await setItemStatus(itemId, 'login_required');
    else if (type === 'ITEM' && LOGIN_REQUIRED_CODES.has(code)) await setItemStatus(itemId, 'login_required');
    else if (type === 'ITEM' && code === 'LOGIN_REPAIRED') await setItemStatus(itemId, 'ok');
  } catch (err) {
    // Answer 200 anyway: Plaid's retry would hit the same error, and the scheduled sync catches up.
    logger.error('[plaidWebhook] handling failed', { type, code, itemId, message: err.message });
  }
  res.status(200).end();
});

export const scheduledSync = onSchedule({ schedule: 'every 6 hours', secrets: SECRETS, timeoutSeconds: 540 }, async () => {
  const snaps = await db().collection('plaidItems').where('status', '==', 'ok').get();
  for (const snap of snaps.docs) {
    await runSync(snap.id).catch((err) => logger.error('[scheduledSync] item failed', { itemId: snap.id, message: err.message }));
  }
});
