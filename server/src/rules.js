// Pure decisions about bank transactions: what to import, which folder it goes to, and what the entry looks like.
// Plaid amounts are positive for money going out and negative for money coming in.

// The app stores folders by these Ukrainian names; labels are translated only on screen.
export const FOLDERS = { products: 'Продукти', mandatory: "Обов'язкові платежі", other: 'Інше' };

const STORE_MAX = 40;
const TRANSFER_PAIR_DAYS = 3;

// Plaid detailed category → folder. Primary prefixes cover whole groups (every utility bill, every loan).
export const CATEGORY_FOLDERS = {
  FOOD_AND_DRINK_GROCERIES: FOLDERS.products,
  GENERAL_MERCHANDISE_SUPERSTORES: FOLDERS.products,
  GENERAL_SERVICES_INSURANCE: FOLDERS.mandatory,
  GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT: FOLDERS.mandatory,
  GOVERNMENT_AND_NON_PROFIT_GOVERNMENT_DEPARTMENTS_AND_AGENCIES: FOLDERS.mandatory,
};
const PRIMARY_FOLDERS = {
  RENT_AND_UTILITIES: FOLDERS.mandatory,
  LOAN_PAYMENTS: FOLDERS.mandatory,
};

// Money moved to the user's own savings or investments is not spending.
const OWN_TRANSFER_CATEGORIES = new Set(['TRANSFER_OUT_SAVINGS', 'TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS']);
const PROVINCES = new Set(['ab', 'bc', 'mb', 'nb', 'nl', 'ns', 'nt', 'nu', 'on', 'pe', 'qc', 'sk', 'yt']);
const NOISE_PREFIX = /^(pos purchase|pos|purchase|interac purchase|interac|visa debit purchase|visa debit|debit card purchase)\s+/;

const txDate = (tx) => tx.authorized_date || tx.date;
const category = (tx) => tx.personal_finance_category || {};
const cents = (n) => Math.round((Math.abs(n) + Number.EPSILON) * 100);

// The key a learned folder rule is stored under: the same shop gives the same key however the bank spells it.
export function normalizeMerchant(name) {
  let s = String(name || '').toLowerCase().trim();
  while (NOISE_PREFIX.test(s)) s = s.replace(NOISE_PREFIX, '');
  let tokens = s.split(/\s+/).filter(Boolean);
  const numbered = tokens.findIndex((tok) => tok.startsWith('#') || /\d/.test(tok));
  if (numbered > 0) tokens = tokens.slice(0, numbered);
  else if (tokens.length > 2 && PROVINCES.has(tokens[tokens.length - 1])) tokens = tokens.slice(0, -2);
  return tokens.join(' ').replace(/[^\p{L}\p{N}&' ]/gu, '').replace(/\s+/g, ' ').trim();
}

const titleCase = (s) => s.replace(/(^|\s)(\p{L})/gu, (m, sp, ch) => sp + ch.toUpperCase());

export function storeName(tx) {
  const merchant = (tx.merchant_name || '').trim();
  const name = merchant || titleCase(normalizeMerchant(tx.name)) || String(tx.name || '').trim();
  return name.slice(0, STORE_MAX);
}

export function skipReason(tx, { connectedOn }) {
  const { primary, detailed } = category(tx);
  if (!(tx.amount > 0)) return 'inflow';
  if (primary === 'INCOME') return 'income';
  if (primary === 'TRANSFER_IN') return 'inflow';
  if (detailed === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') return 'card-payment';
  if (OWN_TRANSFER_CATEGORIES.has(detailed)) return 'own-transfer-category';
  if (txDate(tx) < connectedOn) return 'before-connection';
  return null;
}

export function chooseFolder(tx, { rules = {}, folders }) {
  const learned = rules[normalizeMerchant(storeName(tx))];
  if (learned && folders.includes(learned)) return learned;
  const { primary, detailed } = category(tx);
  return CATEGORY_FOLDERS[detailed] || PRIMARY_FOLDERS[primary] || FOLDERS.other;
}

// `previous` is the entry this transaction replaces (its pending version): the user's edits to it survive.
export function toEntry(tx, { itemId, folder, previous }) {
  const [year, month, day] = txDate(tx).split('-').map(Number);
  const data = {
    day, month, year,
    store: previous ? previous.store : storeName(tx),
    amount: cents(tx.amount) / 100,
    folder: previous ? previous.folder : folder,
    source: 'bank',
    bankTxId: tx.transaction_id,
    bankItemId: itemId,
    bankCategory: category(tx).detailed || null,
    currency: tx.iso_currency_code || tx.unofficial_currency_code || null,
    // The key folder rules are learned under: the bank's merchant, whatever the user renames the store to.
    bankMerchantKey: normalizeMerchant(storeName(tx)),
  };
  if (previous && previous.note) data.note = previous.note;
  return { id: `plaid_${tx.transaction_id}`, data };
}

const dayNumber = (iso) => Date.UTC(...iso.split('-').map((n, i) => (i === 1 ? Number(n) - 1 : Number(n)))) / 86400000;

// An outgoing transfer is the user's own when the same amount arrives on another of their accounts within a few days.
// Returns outgoing id → incoming id for every pair found; each incoming transfer is used once.
export function matchOwnTransfers(outs, ins) {
  const pairs = new Map();
  const used = new Set();
  outs.forEach((o) => {
    const match = ins.find((i) => !used.has(i.transaction_id)
      && i.account_id !== o.account_id
      && cents(i.amount) === cents(o.amount)
      && Math.abs(dayNumber(txDate(i)) - dayNumber(txDate(o))) <= TRANSFER_PAIR_DAYS);
    if (!match) return;
    used.add(match.transaction_id);
    pairs.set(o.transaction_id, match.transaction_id);
  });
  return pairs;
}

export const pairOwnTransfers = (outs, ins) => new Set(matchOwnTransfers(outs, ins).keys());

export { dayNumber, txDate, cents };
