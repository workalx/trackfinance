import { auth, db } from './firebase-config.js?v=2';
import { doc, getDocFromServer } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import { callWorker } from './bank.js?v=2';
import { openDialog } from './dialog.js';

const $ = (id) => document.getElementById(id);
const request = (action, data = {}) => callWorker('familyBudget', { action, ...data }, {
  signal: AbortSignal.timeout(15000),
});
const dateValue = ({ year, month, day }) => [year, month, day].map((n) => String(n).padStart(2, '0')).join('-');
const errorKeys = {
  'invite-unavailable': 'familyInviteUnavailable',
  'family-full': 'familyFull',
  'already-in-family': 'familyAlreadyMember',
  'family-conflict': 'familyChanged',
  'permission-denied': 'familyChanged',
};

let deps;
let state;
let period;
let busy = false;
let error = '';
let generation = 0;

const t = (key) => deps.t(key);
const money = (cents, currency) => deps.money(cents / 100, currency);
const isOpen = () => !$('family-screen').hidden && Boolean(auth.currentUser);

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(key, run, { danger = false, pressed } = {}) {
  const node = el('button', t(key), `settings-action${danger ? ' settings-action-danger' : ''}`);
  node.type = 'button';
  if (pressed !== undefined) node.setAttribute('aria-pressed', String(pressed));
  node.addEventListener('click', run);
  return node;
}

function dialog(title, options = {}) {
  return openDialog({
    title: t(title), confirmLabel: t('dialogSave'), cancelLabel: t('dialogCancel'), ...options,
  });
}

function confirmed(title, message, key, danger = false) {
  return dialog(title, { message: t(message), confirmLabel: t(key), danger });
}

async function load() {
  try {
    return await request('state', period);
  } catch (err) {
    if (err.code !== 'family-conflict') throw err;
    return request('state', period);
  }
}

async function run(action, data = {}) {
  if (busy || !isOpen()) return;
  if (!navigator.onLine) {
    resetFamily();
    renderFamily();
    return;
  }
  const current = ++generation;
  const uid = auth.currentUser.uid;
  busy = true;
  error = '';
  renderFamily();
  try {
    if (action !== 'state') await request(action, { ...data, memberIdExpected: state?.family?.memberId });
    if (current !== generation || auth.currentUser?.uid !== uid) return;
    const result = await load();
    if (current !== generation || auth.currentUser?.uid !== uid) return;
    state = result;
  } catch (err) {
    if (current !== generation || auth.currentUser?.uid !== uid) return;
    state = undefined;
    error = errorKeys[err.code] || 'familyFailed';
  } finally {
    if (current === generation && auth.currentUser?.uid === uid) {
      busy = false;
      renderFamily();
      if ($('family-screen').contains(document.activeElement) || document.activeElement === document.body) {
        $('family-refresh').focus();
      }
    }
  }
}

async function enter(join) {
  const user = auth.currentUser;
  const result = await dialog(join ? 'familyJoin' : 'familyCreate', {
    message: t(join ? 'familyJoinConsent' : 'familyCreateHint'),
    fields: [
      { name: 'value', label: t(join ? 'familyInviteCode' : 'familyName'), maxlength: join ? 32 : 60 },
      { name: 'memberName', label: t('familyMemberName'), maxlength: 60, value: user?.displayName || '' },
    ],
    validate: ({ value, memberName }) => !memberName.trim() || !(join ? /^[a-f0-9]{32}$/i.test(value.trim()) : value.trim())
      ? t('familyCheckFields') : '',
  });
  if (!result || auth.currentUser !== user) return;
  run(join ? 'join' : 'create', {
    [join ? 'code' : 'name']: result.value, memberName: result.memberName,
  });
}

async function changeMode(mode) {
  const memberId = state.family.memberId;
  const key = mode === 'all' ? 'familyAll' : 'familySelected';
  if (await confirmed(key, mode === 'all' ? 'familyAllConsent' : 'familySelectedConsent', key)
      && state?.family?.memberId === memberId) run('mode', { mode });
}

async function manageIncome(row) {
  const memberId = state.family.memberId;
  const currency = row?.currency ?? deps.currency();
  const result = await dialog(row ? 'familyEditIncome' : 'familyAddIncome', {
    fields: [
      { name: 'label', label: t('familyIncomeName'), maxlength: 120, value: row?.label },
      { name: 'amount', label: t('periodColAmount'), inputmode: 'decimal', value: row ? (row.cents / 100).toFixed(2) : '' },
      { name: 'currency', label: t('settingsCurrencyTitle'), type: 'select', value: currency,
        options: [...new Set([...deps.currencies, currency])].map((value) => ({ value, label: value })) },
      { name: 'date', label: t('dateLabel'), type: 'date',
        value: dateValue({ ...period, day: row?.day ?? (period.month === deps.today().month && period.year === deps.today().year ? deps.today().day : 1) }) },
    ],
    validate: (values) => {
      const amount = deps.parseAmount(values.amount);
      return values.label.trim() && /^\d{4}-\d{2}-\d{2}$/.test(values.date) && amount >= 0.01 && amount <= 1_000_000_000
        ? '' : t('familyCheckFields');
    },
  });
  if (!result || state?.family?.memberId !== memberId) return;
  const [year, month] = result.date.split('-').map(Number);
  period = { year, month };
  run('income', {
    id: row?.id ?? crypto.randomUUID().replaceAll('-', ''), edit: Boolean(row),
    label: result.label, date: result.date, currency: result.currency, amount: deps.parseAmount(result.amount),
  });
}

async function remove(action, data, title, message) {
  const memberId = state.family.memberId;
  if (await confirmed(title, message, title, true) && state?.family?.memberId === memberId) run(action, data);
}

function renderMembers(family) {
  const nodes = family.members.map((member) => {
    const role = member.owner ? ` · ${t('familyOwner')}` : '';
    const row = el('li', undefined, 'family-row');
    row.append(el('span', member.name + role));
    if (family.owner && member.id !== family.memberId) {
      row.append(button('familyRemove', () => remove('remove', { memberId: member.id }, 'familyRemove', 'familyRemoveConfirm'), { danger: true }));
    }
    return row;
  });
  $('family-members').replaceChildren(...nodes);
  const controls = $('family-invite-controls');
  controls.replaceChildren();
  if (!family.owner) return;
  if (!state.invite) {
    controls.append(button('familyInvite', () => run('invite')));
    return;
  }
  const label = el('label', t('familyInviteCode'), 'field-label');
  label.htmlFor = 'family-code';
  const code = el('input', undefined, 'dialog-input');
  code.id = 'family-code';
  code.readOnly = true;
  code.value = state.invite;
  controls.append(label, code, el('p', t('familyInviteHint'), 'settings-hint'));
  controls.append(
    button('familyCopyInvite', async () => {
      try {
        await navigator.clipboard.writeText(code.value);
        deps.toast(t('familyCopied'));
      } catch {
        code.focus();
        code.select();
      }
    }),
    button('familyRevokeInvite', () => run('revokeInvite')),
  );
}

function renderLedger(family, rows) {
  const names = new Map(family.members.map((m) => [m.id, m.name]));
  const totals = new Map();
  const records = rows.map((row) => {
    const total = totals.get(row.currency) ?? { expense: 0, income: 0 };
    total[row.type] += row.cents;
    totals.set(row.currency, total);
    const record = el('li', undefined, 'family-row');
    const label = el('div');
    const type = t(row.type === 'income' ? 'familyIncome' : 'familyExpense');
    label.append(el('strong', row.label || type), el('small',
      `${deps.date(row.day, period.month, period.year)} · ${names.get(row.member)} · ${type}`, 'family-meta'));
    record.append(label, el('span', money(row.type === 'expense' ? -row.cents : row.cents, row.currency), 'family-money'));
    if (row.type === 'income' && row.member === family.memberId) {
      const actions = el('div', undefined, 'family-actions');
      actions.append(button('familyEditIncome', () => manageIncome(row)),
        button('familyDeleteIncome', () => remove('deleteIncome', { id: row.id }, 'familyDeleteIncome', 'familyDeleteIncomeConfirm'), { danger: true }));
      record.append(actions);
    }
    return record;
  });
  const summary = [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([currency, total]) => {
    const item = el('li');
    item.append(el('strong', `${currency} · ${t('familyBalance')} ${money(total.income - total.expense, currency)}`),
      el('small', `${t('familyIncome')} ${money(total.income, currency)} · ${t('familyExpense')} ${money(total.expense, currency)}`, 'family-meta'));
    return item;
  });
  $('family-totals').replaceChildren(...summary);
  $('family-records').replaceChildren(...records);
  $('family-empty').hidden = records.length > 0;
}

function renderOwnExpenses(family) {
  const section = $('family-own');
  section.hidden = family.mode !== 'selected';
  if (section.hidden) return;
  const available = deps.entries().filter((e) => e.year === period.year && e.month === period.month)
    .sort((a, b) => b.day - a.day);
  const sharedIds = new Set(state.sharedExpenseIds);
  $('family-own-empty').hidden = available.length > 0;
  $('family-own-list').replaceChildren(...available.map((entry) => {
    const shared = sharedIds.has(entry.id);
    const row = el('li', undefined, 'family-row');
    const details = el('div');
    details.append(el('strong', entry.store), el('small',
      `${deps.date(entry.day, entry.month, entry.year)} · ${deps.money(entry.amount, entry.currency || deps.currency())}`, 'family-meta'));
    const toggle = button('familyShare', () => run('share', { id: entry.id, shared: !shared }), { pressed: shared });
    toggle.setAttribute('aria-label', `${t('familyShare')} · ${entry.store}`);
    row.append(details, toggle);
    return row;
  }));
}

export function renderFamily() {
  if (!deps || !isOpen()) return;
  const offline = !navigator.onLine;
  const family = state?.family;
  const status = offline ? 'familyOffline' : busy ? 'familyLoading' : error;
  $('family-status').textContent = status ? t(status) : '';
  $('family-idle').hidden = !state || Boolean(family) || busy || offline;
  $('family-active').hidden = !family || busy || offline;
  $('family-refresh').disabled = busy || offline;
  $('family-month').disabled = busy || offline;
  $('family-month').value = dateValue({ ...period, day: 1 }).slice(0, 7);
  if ($('family-active').hidden) {
    $('family-members').replaceChildren();
    $('family-invite-controls').replaceChildren();
    $('family-records').replaceChildren();
    $('family-totals').replaceChildren();
    $('family-own-list').replaceChildren();
    return;
  }
  $('family-name').textContent = family.name;
  const toggle = $('family-mode');
  toggle.checked = family.mode === 'all';
  $('family-mode-note').textContent = t(toggle.checked ? 'familyAllNote' : 'familySelectedNote');
  $('family-leave').textContent = t(family.owner ? 'familyClose' : 'familyLeave');
  renderMembers(family);
  renderLedger(family, state.rows);
  renderOwnExpenses(family);
}

export function openFamily() {
  if (!deps) return;
  period ??= deps.today();
  run('state');
  renderFamily();
}

export function resetFamily() {
  ++generation;
  state = undefined;
  period = deps?.today();
  error = '';
  busy = false;
  if (!deps) return;
  $('family-active').hidden = true;
  $('family-idle').hidden = true;
  $('family-name').textContent = '';
  $('family-status').textContent = '';
  ['family-members', 'family-invite-controls', 'family-records', 'family-totals', 'family-own-list']
    .forEach((id) => $(id).replaceChildren());
}

export async function cleanupFamily(uid) {
  // Existing accounts without a membership need no new Worker call.
  const link = await getDocFromServer(doc(db, 'familyMemberships', uid));
  if (link.exists()) await request('accountCleanup');
}

export const exportFamily = () => request('personalData');

export function setupFamily(options) {
  deps = options;
  period = deps.today();
  $('family-refresh').addEventListener('click', () => openFamily());
  $('family-month').addEventListener('change', (event) => {
    if (!/^\d{4}-\d{2}$/.test(event.target.value)) {
      renderFamily();
      return;
    }
    const [year, month] = event.target.value.split('-').map(Number);
    period = { year, month };
    run('state');
  });
  $('family-create').addEventListener('click', () => enter(false));
  $('family-join').addEventListener('click', () => enter(true));
  $('family-mode').addEventListener('change', (event) => {
    const mode = event.target.checked ? 'all' : 'selected';
    event.target.checked = !event.target.checked;
    changeMode(mode);
  });
  $('family-income').addEventListener('click', () => manageIncome());
  $('family-leave').addEventListener('click', () => {
    const owner = state.family.owner;
    remove('leave', {}, owner ? 'familyClose' : 'familyLeave', owner ? 'familyCloseConfirm' : 'familyLeaveConfirm');
  });
  window.addEventListener('offline', () => { resetFamily(); renderFamily(); });
  window.addEventListener('online', () => { if (isOpen()) openFamily(); });
  window.addEventListener('pageshow', (event) => { if (event.persisted && isOpen()) openFamily(); });
}
