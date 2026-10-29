// Turns a shop name into the key a learned folder rule is stored under, so the same shop gives the same key
// however the bank spells it. Must match normalizeMerchant in functions/src/rules.js (a test checks both).
const PROVINCES = new Set(['ab', 'bc', 'mb', 'nb', 'nl', 'ns', 'nt', 'nu', 'on', 'pe', 'qc', 'sk', 'yt']);
const NOISE_PREFIX = /^(pos purchase|pos|purchase|interac purchase|interac|visa debit purchase|visa debit|debit card purchase)\s+/;

export function normalizeMerchant(name) {
  let s = String(name || '').toLowerCase().trim();
  while (NOISE_PREFIX.test(s)) s = s.replace(NOISE_PREFIX, '');
  let tokens = s.split(/\s+/).filter(Boolean);
  const numbered = tokens.findIndex((tok) => tok.startsWith('#') || /\d/.test(tok));
  if (numbered > 0) tokens = tokens.slice(0, numbered);
  else if (tokens.length > 2 && PROVINCES.has(tokens[tokens.length - 1])) tokens = tokens.slice(0, -2);
  return tokens.join(' ').replace(/[^\p{L}\p{N}&' ]/gu, '').replace(/\s+/g, ' ').trim();
}

// Learned folder rules: { [merchant key]: folder }. Moving a bank entry to another folder teaches one.
export function learnFolderRule(rules, store, folder) {
  const key = normalizeMerchant(store);
  return key ? { ...rules, [key]: folder } : rules;
}

// Follows a folder rename (toFolder) or drops the folder's rules when it is deleted (toFolder null).
export function rekeyFolderRules(rules, fromFolder, toFolder) {
  return Object.fromEntries(Object.entries(rules || {})
    .filter(([, folder]) => folder !== fromFolder || toFolder)
    .map(([key, folder]) => [key, folder === fromFolder ? toFolder : folder]));
}
