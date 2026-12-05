// Bank connections (Plaid): the Banks card in Settings and the Plaid Link flow.
// Everything that touches the bank runs in the bank-sync Worker (server/); this module only calls it and shows
// the results.
import { auth, db } from './firebase-config.js?v=2';
import { collection, onSnapshot } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

// Where `npx wrangler deploy` (in server/) published the Worker.
const BANK_API_URL = 'https://trackfinance-bank.alexwork201006.workers.dev';
const PLAID_LINK_URL = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';

const ICON_BANK = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M3 9.5L12 4l9 5.5M5 10v8M9.7 10v8M14.3 10v8M19 10v8M3.5 20.5h17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_SYNC = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_UNLINK = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1M4 4l16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export { ICON_BANK };

let deps = null;
let connections = [];
let connectionsUnsub = null;
let plaidLoading = null;
let busy = false;

const t = (key) => deps.t(key);
// The Worker checks the Firebase ID token to know who is asking.
async function call(name, data = {}) {
  const user = auth.currentUser;
  if (!user) throw new Error('not signed in');
  const res = await fetch(`${BANK_API_URL}/api/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await user.getIdToken()}`, 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`[bank] ${name} failed: ${res.status} ${body.error || ''}`);
  return body;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function loadPlaidLink() {
  if (window.Plaid) return Promise.resolve();
  if (!plaidLoading) {
    plaidLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = PLAID_LINK_URL;
      script.onload = resolve;
      script.onerror = () => {
        plaidLoading = null;
        reject(new Error('Plaid Link failed to load'));
      };
      document.head.appendChild(script);
    });
  }
  return plaidLoading;
}

// Sent to the Worker log so a failed sign-in can be traced; never blocks or bothers the user.
function reportProblem(action, { itemId, code, message } = {}) {
  call('reportBankProblem', { action, itemId, code, message }).catch(() => {});
}

// Resolves with { publicToken, metadata } when the user finishes, { error, metadata } when Link ends on an error
// (the bank didn't answer, the sign-in failed), or null when the user just closes it.
function openLink(linkToken) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      handler.destroy();
      resolve(value);
    };
    const handler = window.Plaid.create({
      token: linkToken,
      onSuccess: (publicToken, metadata) => finish({ publicToken, metadata }),
      onExit: (error, metadata) => finish(error ? { error, metadata } : null),
    });
    handler.open();
  });
}

// The user's own calendar day: purchases from this day on are imported.
function localDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// `failure`: { action, itemId, retry } — the failure is reported, and `retry` puts "Try again" on the notice,
// so the user doesn't have to find the bank in Settings again.
async function withBusy(fn, failure = {}) {
  if (busy) return;
  busy = true;
  renderBanks();
  try {
    await fn();
  } catch (err) {
    console.error('[bank] action failed:', err);
    reportProblem(failure.action || 'action', { itemId: failure.itemId, message: String(err && err.message || err) });
    deps.showToast(t('bankActionFailed'), 'warn', failure.retry ? { label: t('bankTryAgain'), onClick: failure.retry } : null);
  } finally {
    busy = false;
    renderBanks();
  }
}

function connectBank() {
  return withBusy(async () => {
    const [{ linkToken }] = await Promise.all([call('createLinkToken'), loadPlaidLink()]);
    const result = await openLink(linkToken);
    if (!result) return;
    if (result.error) {
      reportProblem('connect', linkProblem(result));
      deps.showToast(t('bankActionFailed'), 'warn', { label: t('bankTryAgain'), onClick: connectBank });
      return;
    }
    deps.showToast(t('bankConnecting'));
    const { institutionName, duplicate } = await call('exchangePublicToken', {
      publicToken: result.publicToken,
      connectedOn: localDate(),
      institutionName: result.metadata?.institution?.name,
      institutionId: result.metadata?.institution?.institution_id,
    });
    if (duplicate) {
      deps.showToast(deps.tf('bankAlreadyConnected', { name: institutionName }), 'warn');
      return;
    }
    deps.showToast(deps.tf('bankConnected', { name: institutionName }));
  }, { action: 'connect', retry: connectBank });
}

// Plaid's error code plus its own words and the Link session, which the Plaid dashboard can look up.
function linkProblem({ error, metadata }) {
  return {
    code: error.error_code,
    message: `${error.error_type}: ${error.display_message || error.error_message} (session ${metadata?.link_session_id || '?'})`,
  };
}

// Update mode: the user signs in to the same bank again after its login expired. Any failure, in Link or
// before it opens, ends on a notice with "Try again" right there.
function reconnectBank(itemId) {
  const name = () => (connections.find((c) => c.id === itemId) || {}).institutionName || 'Bank';
  const retry = () => reconnectBank(itemId);
  return withBusy(async () => {
    const [{ linkToken }] = await Promise.all([call('createLinkToken', { itemId }), loadPlaidLink()]);
    const result = await openLink(linkToken);
    if (!result) return;
    if (result.error) {
      reportProblem('reconnect', { itemId, ...linkProblem(result) });
      deps.showToast(deps.tf('bankSignInFailed', { name: name() }), 'warn', { label: t('bankTryAgain'), onClick: retry });
      return;
    }
    deps.showToast(deps.tf('bankSignedInAgain', { name: name() }));
    // The sign-in is repaired either way; if this sync fails, Plaid's webhook or the hourly run brings the purchases.
    await call('syncBank', { itemId }).catch((err) => reportProblem('reconnectSync', { itemId, message: String(err.message) }));
  }, { action: 'reconnect', itemId, retry });
}

function syncNow(itemId) {
  return withBusy(async () => {
    deps.showToast(t('bankSyncStarted'));
    await call('syncBank', { itemId });
  });
}

async function disconnect(conn) {
  const ok = await deps.askConfirm({
    title: deps.tf('bankDisconnectTitle', { name: conn.institutionName }),
    message: t('bankDisconnectMessage'),
    confirmLabel: t('bankDisconnect'),
    danger: true,
  });
  if (!ok) return;
  await withBusy(() => call('disconnectBank', { itemId: conn.id }));
}

export function disconnectAllBanks() {
  return call('disconnectAllBanks');
}

// Opening the app (or coming back to it) collects new purchases Plaid already has, quietly: no toast, no busy
// state. It never asks the bank itself, which makes CIBC demand a new sign-in (Plaid known issue KI123004).
function autoSync() {
  connections.filter((conn) => conn.status === 'ok').forEach((conn) => {
    call('syncBank', { itemId: conn.id, auto: true }).catch((err) => console.warn('[bank] auto sync failed:', err));
  });
}

// A bank that needs a new sign-in sends nothing until the user signs in, so say so where they will see it,
// with the sign-in one tap away. One notice names the first such bank; the Banks card lists them all.
function promptSignIn() {
  const conn = connections.find((c) => c.status === 'login_required');
  if (!conn || busy) return;
  deps.showToast(deps.tf('bankSignInNeeded', { name: conn.institutionName || 'Bank' }), 'warn', {
    label: t('bankReconnect'),
    onClick: () => reconnectBank(conn.id),
  });
}

function onAppEnter() {
  autoSync();
  promptSignIn();
}

export function startBankSubscriptions(uid) {
  stopBankSubscriptions();
  let serverSeen = false;
  // With metadata changes, a server answer that only confirms the cache still arrives (fromCache: false).
  connectionsUnsub = onSnapshot(collection(db, 'users', uid, 'bankConnections'), { includeMetadataChanges: true }, (snapshot) => {
    const before = new Map(connections.map((c) => [c.id, c.status]));
    connections = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderBanks();
    // The cached list can arrive first; wait for the server's so a bank's status is current.
    if (snapshot.metadata.fromCache) return;
    if (!serverSeen) {
      serverSeen = true;
      onAppEnter();
    } else if (connections.some((c) => c.status === 'login_required' && before.get(c.id) !== 'login_required')) {
      promptSignIn();
    }
  }, (err) => console.error('[bank] subscription failed:', err));
}

export function stopBankSubscriptions() {
  if (connectionsUnsub) { connectionsUnsub(); connectionsUnsub = null; }
  connections = [];
  renderBanks();
}

function lastSyncText(conn) {
  if (!conn.lastSyncAt || typeof conn.lastSyncAt.toDate !== 'function') return t('bankNeverSynced');
  const time = conn.lastSyncAt.toDate().toLocaleString(deps.locale(), { dateStyle: 'medium', timeStyle: 'short' });
  return deps.tf('bankLastSync', { time });
}

export function renderBanks() {
  const list = document.getElementById('settings-banks-list');
  if (!list || !deps) return;
  const sorted = [...connections].sort((a, b) => (a.institutionName || '').localeCompare(b.institutionName || ''));
  document.getElementById('settings-banks-empty').hidden = sorted.length > 0;
  document.getElementById('settings-connect-bank').disabled = busy;
  list.hidden = sorted.length === 0;
  list.innerHTML = '';
  sorted.forEach((conn) => {
    const loginRequired = conn.status === 'login_required';
    const row = document.createElement('div');
    row.className = 'settings-folder-row';
    row.innerHTML = `
      <span class="settings-recurring-icon" aria-hidden="true">${ICON_BANK}</span>
      <div class="settings-folder-text">
        <span class="settings-folder-name">${escapeHtml(conn.institutionName || 'Bank')}</span>
        <span class="settings-folder-meta">${escapeHtml(lastSyncText(conn))}</span>
      </div>
      <span class="settings-folder-badge${loginRequired ? ' bank-status-alert' : ''}">${escapeHtml(t(loginRequired ? 'bankStatusLoginRequired' : 'bankStatusOk'))}</span>
      ${loginRequired
    ? `<button type="button" class="settings-action bank-reconnect" data-bank-action="reconnect">${escapeHtml(t('bankReconnect'))}</button>`
    : `<button type="button" class="icon-btn" data-bank-action="sync" aria-label="${escapeHtml(t('bankSyncNow'))}" title="${escapeHtml(t('bankSyncNow'))}">${ICON_SYNC}</button>`}
      <button type="button" class="icon-btn" data-bank-action="disconnect" aria-label="${escapeHtml(t('bankDisconnect'))}" title="${escapeHtml(t('bankDisconnect'))}">${ICON_UNLINK}</button>
    `;
    row.querySelectorAll('[data-bank-action]').forEach((btn) => {
      btn.disabled = busy;
      btn.addEventListener('click', () => {
        const action = btn.dataset.bankAction;
        if (action === 'sync') syncNow(conn.id);
        else if (action === 'reconnect') reconnectBank(conn.id);
        else disconnect(conn);
      });
    });
    list.appendChild(row);
  });
}

// deps: { t, tf, showToast, askConfirm, locale } from app.js.
export function setupBanks(appDeps) {
  deps = appDeps;
  document.getElementById('settings-connect-bank').addEventListener('click', connectBank);
  // An installed app on a phone is usually resumed, not reopened.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && connectionsUnsub) onAppEnter();
  });
  renderBanks();
}
