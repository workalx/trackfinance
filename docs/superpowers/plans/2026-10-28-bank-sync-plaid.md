# Bank Sync via Plaid Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Users connect their bank through Plaid Link from Settings; every outgoing purchase is written automatically as a TrackFinance entry in an auto-chosen folder that learns from the user's corrections.

**Architecture:** A new `functions/` Cloud Functions (2nd gen, Node 22, ESM) codebase holds the Plaid secret and access tokens and does all bank I/O: callables for the UI, an HTTP webhook, and a scheduled safety-net sync. All decisions (what to import, which folder, own-transfer pairing, pending→posted) live in pure modules with `node:test` unit tests; the Firestore/Plaid glue around them is thin and verified end to end against Plaid Sandbox. The client gets a new `bank.js` module (Banks settings card, Plaid Link loader) plus small hooks in `app.js`.

**Tech Stack:** Vanilla JS PWA (no build), Firebase JS SDK 10.14.1 from gstatic CDN (adds `firebase-functions.js`), Cloud Functions for Firebase (`firebase-functions`, `firebase-admin`), `plaid` Node SDK, `jose` (webhook JWT), Node built-in `node:test`.

**Spec:** `docs/superpowers/specs/2026-10-28-bank-sync-plaid-design.md`

## Global Constraints

- Branch `feat/bank-sync` only. Never merge to `main`, never push without the user's OK.
- Plaid secret / access tokens never reach the browser, git, or chat. Secrets: `PLAID_CLIENT_ID`, `PLAID_SECRET`, `TOKEN_KEY` in Secret Manager; `PLAID_ENV` = `sandbox`. The user types secret values themselves.
- Deploy **functions only**, and only after asking the user right before each deploy. Firestore rules are deployed only with a separate explicit OK.
- Functions region: `northamerica-northeast1` (client `getFunctions(app, 'northamerica-northeast1')` must match).
- Plaid: `country_codes: ['CA']`, `products: ['transactions']`; Link `language: 'en'` (Plaid has no uk/ru).
- Folder keys are the stored Ukrainian strings: `'Продукти'`, `"Обов'язкові платежі"`, `'Інше'`.
- Imported entry doc id: `plaid_<transaction_id>`; extra fields `source: 'bank'`, `bankTxId`, `bankItemId`, `bankCategory`, `currency`.
- Store name ≤ 40 chars (existing app limit).
- Import only transactions with date ≥ `connectedOn` (the user's local date at connection, `YYYY-MM-DD`).
- Banks section visible to every signed-in user (no flag).
- Users who never connect a bank see no behavior change anywhere.
- All new UI strings in `i18n.js` for `uk`, `en`, `ru`. Bump `?v=` on changed `app.js`/`styles.css` in `index.html` and `sw.js` `ASSETS`; add `bank.js` to `ASSETS`.

## Review Focus

1. A webhook retry or webhook + scheduled sync at the same moment must not create a second entry or skip a page of `transactions/sync` (lock + deterministic ids) — test in Task 4.
2. A pending purchase the user already re-foldered/edited, then posting with a new transaction id, keeps the user's folder/store/note and leaves exactly one entry — test in Task 2.
3. A learned rule pointing to a folder that was later deleted or renamed falls back / follows the rename instead of creating an entry in a non-existent folder — tests in Task 2 and Task 7.
4. Merchant with no `merchant_name` and a noisy `name` like `"POS PURCHASE COSTCO WHOLESALE #1234 TORONTO ON"` still yields a readable ≤40-char store and a stable rule key — test in Task 2.
5. Account deletion while a bank is connected removes the Plaid item and tokens; if that call fails, the account is not half-deleted — Task 7.

---

### Task 1: Functions scaffold + repo tooling

**Files:**
- Create: `firebase.json`, `.firebaserc`, `.gitignore`, `functions/package.json`, `functions/index.js`, `functions/test/smoke.test.js`

**Interfaces:**
- Produces: `functions/` ESM package (`"type": "module"`, `"engines": { "node": "22" }`, `"main": "index.js"`, script `"test": "node --test test/"`).

- [ ] **Step 1:** `firebase.json` → `{ "functions": [{ "source": "functions", "codebase": "default", "ignore": ["node_modules", "test", ".secret.local"] }], "firestore": { "rules": "firestore.rules" } }`. `.firebaserc` → default project `trackfinance-505602`. `.gitignore` → `functions/node_modules/`, `functions/.secret.local`, `.runtime.local`, `*-debug.log`.
- [ ] **Step 2:** In `functions/`: `npm init -y`, set fields above, `npm install firebase-functions firebase-admin plaid jose`. Commit the lockfile.
- [ ] **Step 3:** `functions/index.js` — `initializeApp()` from `firebase-admin/app`, `setGlobalOptions({ region: 'northamerica-northeast1', maxInstances: 5 })`. No exports yet.
- [ ] **Step 4:** `functions/test/smoke.test.js` asserts `await import('../index.js')` resolves.
- [ ] **Step 5:** Run `npm test --prefix functions` → PASS.
- [ ] **Step 6:** Commit `chore: scaffold Cloud Functions for bank sync`.

### Task 2: Transaction rules (pure)

**Files:**
- Create: `functions/src/rules.js`, `functions/test/rules.test.js`

**Interfaces:**
- Produces:
  - `FOLDERS = { products: 'Продукти', mandatory: "Обов'язкові платежі", other: 'Інше' }`
  - `normalizeMerchant(name: string) → string` — rule key: lowercase, drop `#123`/store numbers/digits-only tokens, drop leading `pos purchase|purchase|interac|visa debit` noise, drop trailing 2-letter province code and city after it, collapse spaces.
  - `storeName(tx) → string` — `merchant_name` else title-cased cleaned `name`; ≤40 chars.
  - `skipReason(tx) → null | 'income' | 'inflow' | 'card-payment' | 'own-transfer-category' | 'before-connection' ` (takes `tx` and `{ connectedOn }`). Skips: `amount <= 0`; primary `INCOME`, `TRANSFER_IN`; detailed `LOAN_PAYMENTS_CREDIT_CARD_PAYMENT`, `TRANSFER_OUT_SAVINGS`, `TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS`; `(authorized_date ?? date) < connectedOn`.
  - `chooseFolder(tx, { rules, folders }) → string` — learned `rules[normalizeMerchant(storeName(tx))]` if in `folders`; else category map; else `'Інше'`.
  - `CATEGORY_FOLDERS` — single exported map, detailed code → folder key. Products: `FOOD_AND_DRINK_GROCERIES`, `GENERAL_MERCHANDISE_SUPERSTORES`. Mandatory: every `RENT_AND_UTILITIES_*`, `LOAN_PAYMENTS_*` except credit-card payment, `GENERAL_SERVICES_INSURANCE`, `GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT`, `GOVERNMENT_AND_NON_PROFIT_GOVERNMENT_DEPARTMENTS_AND_AGENCIES`. Matched by exact detailed code, then by primary prefix for `RENT_AND_UTILITIES` / `LOAN_PAYMENTS`.
  - `toEntry(tx, { itemId, folder, previous? }) → { id, data }` — `id = 'plaid_' + tx.transaction_id`; date from `authorized_date ?? date`; `amount` = `tx.amount` rounded to cents; `currency = tx.iso_currency_code ?? tx.unofficial_currency_code`; `bankCategory = tx.personal_finance_category?.detailed ?? null`; when `previous` (an existing entry) is given, keep its `folder`, `store`, `note`.
  - `pairOwnTransfers(outs, ins) → Set<transaction_id of outs>` — out (`TRANSFER_OUT_ACCOUNT_TRANSFER`) pairs with an unused in (`TRANSFER_IN_ACCOUNT_TRANSFER`) of equal `|amount|`, different `account_id`, dates ≤ 3 days apart. Each in pairs at most once.

- [ ] **Step 1: Write failing tests** (`rules.test.js`), including:
  - `skipReason` → `'inflow'` for `amount: -2500`; `'income'` for primary `INCOME`; `'card-payment'` for `LOAN_PAYMENTS_CREDIT_CARD_PAYMENT`; `null` for `LOAN_PAYMENTS_MORTGAGE_PAYMENT`; `null` for an Interac e-Transfer `TRANSFER_OUT_ACCOUNT_TRANSFER` (pairing is separate); `'before-connection'` for date `2026-10-27` with `connectedOn: '2026-10-28'`; `null` for the same day.
  - `chooseFolder`: Costco `FOOD_AND_DRINK_GROCERIES` → `'Продукти'`; `RENT_AND_UTILITIES_TELEPHONE` → `"Обов'язкові платежі"`; `ENTERTAINMENT_TV_AND_MOVIES` → `'Інше'`; rule `{ costco: 'Дім' }` with `folders` containing `'Дім'` → `'Дім'`; same rule with `'Дім'` absent from `folders` → `'Продукти'`.
  - `normalizeMerchant('POS PURCHASE COSTCO WHOLESALE #1234 TORONTO ON') === 'costco wholesale'`; `normalizeMerchant('Costco') === 'costco'`.
  - `storeName({ merchant_name: null, name: 'POS PURCHASE COSTCO WHOLESALE #1234 TORONTO ON' }) === 'Costco Wholesale'`; a 60-char merchant is cut to 40.
  - `toEntry` with `previous = { folder: 'Дім', store: 'Costco', note: 'gift' }` keeps those three and takes the new `amount`/date.
  - `pairOwnTransfers`: one out −500/+500 in on another account 2 days later → paired; same account → not paired; 4 days apart → not paired; two outs of 500 and one in → exactly one paired.
- [ ] **Step 2:** `npm test --prefix functions` → FAIL (module missing).
- [ ] **Step 3:** Implement `functions/src/rules.js` per Interfaces.
- [ ] **Step 4:** `npm test --prefix functions` → PASS.
- [ ] **Step 5:** Commit `feat(bank): transaction import rules`.

### Task 3: Sync planner (pure) + token crypto

**Files:**
- Create: `functions/src/plan.js`, `functions/src/crypto.js`, `functions/test/plan.test.js`, `functions/test/crypto.test.js`

**Interfaces:**
- Consumes: Task 2 exports.
- Produces:
  - `planSync({ added, modified, removed }, ctx) → { writes: [{ id, data, merge }], deletes: [id], stores: [{ folder, store }], recentTransfers }` where `ctx = { itemId, connectedOn, rules, folders, existing: Map<id, entry>, recentTransfers: [{ id, kind: 'in'|'out', amount, date, account_id, imported }] }`.
    - `added`: skip by `skipReason`; transfer outs/ins go through `pairOwnTransfers` against batch + `ctx.recentTransfers`; a paired out is skipped, and a previously imported out that now pairs is added to `deletes`. Posted tx with `pending_transaction_id` whose pending entry exists in `existing` → write with `previous` = that entry, and delete the pending id.
    - `modified`: write `{ amount, day, month, year, currency }` with `merge: true` only (user fields untouched); skip if not in `existing`.
    - `removed`: delete `plaid_<id>` — except ids already replaced by a posted tx in the same plan.
    - `stores`: one `{ folder, store }` per new (non-`previous`) write.
    - `recentTransfers`: input + this batch's transfers, dropping entries older than 7 days relative to the newest date.
  - `encryptToken(plain, keyB64) → string` / `decryptToken(blob, keyB64) → string` — AES-256-GCM, random 12-byte IV, output `v1:<iv b64>:<tag b64>:<ct b64>`.
- [ ] **Step 1: Failing tests** — `plan.test.js`: duplicate `added` of the same tx twice yields one write id; pending edited to folder `'Дім'` + posted with `pending_transaction_id` → one write (new id, folder `'Дім'`) and the pending id in `deletes` even though it also appears in `removed` (deleted once); `modified` only writes the 5 fields with `merge: true`; previously imported out paired by a new in → its id in `deletes`; Interac out with no matching in → written to `'Інше'`. `crypto.test.js`: round-trip; tampered blob throws; two encryptions differ.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement both modules.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(bank): sync planner and token encryption`.

### Task 4: Plaid glue — callables, sync runner, webhook, schedule

**Files:**
- Create: `functions/src/plaid.js`, `functions/src/sync.js`, `functions/src/webhook.js`, `functions/test/webhook.test.js`
- Modify: `functions/index.js`

**Interfaces:**
- Consumes: Tasks 2–3.
- Produces (exports of `index.js`, all v2):
  - `createLinkToken` (onCall) `{ itemId? } → { linkToken }` — update mode when `itemId` belongs to caller.
  - `exchangePublicToken` (onCall) `{ publicToken, connectedOn: 'YYYY-MM-DD' } → { itemId, institutionName }` — validates `connectedOn` format; writes `plaidItems/{itemId}` `{ uid, token (encrypted), cursor: null, institutionId, institutionName, connectedOn, connectedAt, status: 'ok', lastSyncAt: null, recentTransfers: [] }` and `users/{uid}/bankConnections/{itemId}` `{ institutionName, status, connectedAt, lastSyncAt }`; then `runSync(itemId)`.
  - `syncBank` (onCall) `{ itemId } → { ok: true }`.
  - `disconnectBank` (onCall) `{ itemId }` and `disconnectAllBanks` (onCall) `{}` — Plaid `itemRemove` (ignore `ITEM_NOT_FOUND`), delete `plaidItems` doc and `bankConnections` doc. Entries stay.
  - `plaidWebhook` (onRequest) — `verifyPlaidWebhook` first (401 on failure); `TRANSACTIONS:SYNC_UPDATES_AVAILABLE` → `runSync`; `ITEM:ERROR` with `ITEM_LOGIN_REQUIRED`, `ITEM:PENDING_EXPIRATION`, `ITEM:LOGIN_REPAIRED` → status `'login_required'`/`'ok'` in both docs. Always 200 after verification.
  - `scheduledSync` (onSchedule `every 6 hours`) — `runSync` for every `plaidItems` doc, sequentially.
  - Every callable: `auth` required (`unauthenticated` otherwise); item must have `uid === auth.uid` (`permission-denied`).
- `sync.js`: `runSync(itemId)` — Firestore transaction takes a lease (`syncLockUntil = now + 2 min`); if a valid lease exists set `syncAgain: true` and return. Loop `transactionsSync` from cursor while `has_more` (accumulate; on `TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION` restart from the saved cursor). Load `users/{uid}` (rules = `bankFolderRules`, folders = fixed + `customFolders`) and existing entries referenced by the batch; `planSync`; apply in `BulkWriter`; `stores` via `update(FieldPath('storesByFolder', folder), arrayUnion(store))` skipping the app's defaults (`{ 'Продукти': ['Walmart', 'Dollarama', 'Freshco', 'Costco'] }`); then save cursor, `recentTransfers`, `lastSyncAt`, clear lease; if `syncAgain` was set, run once more. Plaid `ITEM_LOGIN_REQUIRED` error → status `'login_required'`.
- `webhook.js`: `verifyPlaidWebhook({ jwt, rawBody, getKey }) → boolean` — ES256 via `jose`; `iat` ≤ 5 min old; `request_body_sha256` equals SHA-256 hex of raw body. `getKey(kid)` wraps `webhookVerificationKeyGet` with an in-memory cache.
- Link token: `client_name: 'TrackFinance'`, `language: 'en'`, `webhook` = param `PLAID_WEBHOOK_URL` (default `https://northamerica-northeast1-trackfinance-505602.cloudfunctions.net/plaidWebhook`), `transactions: { days_requested: 30 }`.
- [ ] **Step 1: Failing test** `webhook.test.js` (local ES256 key pair via `jose.generateKeyPair`): valid → true; body changed → false; `iat` 10 min old → false; wrong key → false.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement `webhook.js`. **Step 4:** Run → PASS.
- [ ] **Step 5:** Implement `plaid.js` (client from `PLAID_ENV`/secrets via `defineSecret`), `sync.js`, exports in `index.js`.
- [ ] **Step 6:** `npm test --prefix functions` → all PASS; `node -e "import('./functions/index.js')"` loads without throwing.
- [ ] **Step 7:** Commit `feat(bank): Plaid callables, sync, webhook and schedule`.

### Task 5: Firestore rules

**Files:** Modify: `firestore.rules`

- [ ] **Step 1:** Inside `match /users/{uid}`: add `match /bankConnections/{itemId} { allow read: if request.auth != null && request.auth.uid == uid; allow write: if false; }` **before** the `/{document=**}` wildcard, and narrow the wildcard so it excludes `bankConnections` (e.g. wildcard on `entries/{id}` explicitly; keep any other existing subpaths working). Top-level `plaidItems` gets no rule (denied by default).
- [ ] **Step 2:** Re-read the rules: owner can still read/write profile and entries; client can read but not write `bankConnections`; nothing can read `plaidItems`.
- [ ] **Step 3:** Commit `feat(bank): lock down bank connection data in rules`. (Deploy needs a separate OK.)

### Task 6: Client — Banks card and Plaid Link

**Files:**
- Create: `bank.js`
- Modify: `firebase-config.js`, `index.html` (new card before "Регулярні платежі"; bump `?v=`), `i18n.js`, `styles.css`, `sw.js`, `app.js` (wire-up only)

**Interfaces:**
- Consumes: Task 4 callables.
- Produces:
  - `firebase-config.js` exports `functions = getFunctions(app, 'northamerica-northeast1')`.
  - `bank.js` exports `setupBanks({ t, tf, showToast, askConfirm, getUser, getProfile, onRecurringOff })`, `startBankSubscriptions(uid)`, `stopBankSubscriptions()`, `renderBanks()`, `disconnectAllBanks() → Promise<void>`, `hasBankConnections() → boolean`.
  - Plaid Link loaded on demand from `https://cdn.plaid.com/link/v2/stable/link-initialize.js` (once).
  - Connect: `createLinkToken` → `Plaid.create({ token, onSuccess })` → `exchangePublicToken({ publicToken, connectedOn: <local YYYY-MM-DD> })` → toast `bankConnected`; then, if `profile.recurring.length`, `askConfirm` (`bankRecurringWarnTitle` / `bankRecurringWarnMessage` / `bankRecurringTurnOff`) → `onRecurringOff()`.
  - Card lists `users/{uid}/bankConnections` (onSnapshot): name, `bankLastSync` / `bankNeverSynced`, status badge (`bankStatusOk` / `bankStatusLoginRequired`), buttons Sync now (`bankSyncNow`), Re-login (`bankReconnect`, only when `login_required`, Link update mode with `{ itemId }`), Disconnect (`bankDisconnect` → `askConfirm` danger with `bankDisconnectTitle`/`bankDisconnectMessage`). Empty state `bankEmpty`. While connections exist and `recurring.length > 0`: hint `bankRecurringHint` + button `bankRecurringTurnOff`.
  - Errors → toast `bankActionFailed` (warn) and `console.error('[bank] …')`, matching the app's logging style.
- i18n keys (uk/en/ru): `banksTitle`, `banksHint`, `bankConnect`, `bankConnected`, `bankSyncNow`, `bankSyncStarted`, `bankDisconnect`, `bankDisconnectTitle`, `bankDisconnectMessage`, `bankReconnect`, `bankStatusOk`, `bankStatusLoginRequired`, `bankLastSync` (`{time}`), `bankNeverSynced`, `bankEmpty`, `bankActionFailed`, `bankRecurringWarnTitle`, `bankRecurringWarnMessage`, `bankRecurringTurnOff`, `bankRecurringHint`, `bankBadge`.
- [ ] **Step 1:** Implement the above; styles reuse `.settings-card`, `.settings-folders-list`, `.settings-folder-row`, `.settings-action`; status badge styled like `.settings-folder-badge`, works in light/dark and all 7 styles.
- [ ] **Step 2:** In `app.js`: call `setupBanks` via `runSetup('setupBanks', …)`; start/stop bank subscriptions inside `startDataSubscriptions` / `stopDataSubscriptions`; re-render on language change; `onRecurringOff` = `saveProfileFields({ recurring: [] })` + `renderSettingsRecurring()`.
- [ ] **Step 3:** Serve with `.claude/launch.json` `trackfinance` (port 5500), sign in: Banks card renders in uk/en/ru, empty state shows, no console errors; with no bank connected every other screen behaves as before.
- [ ] **Step 4:** Commit `feat(bank): Banks settings card with Plaid Link`.

### Task 7: Client — imported entries, learned folders, account deletion

**Files:** Modify: `app.js`, `styles.css`, `i18n.js`

**Interfaces:**
- Consumes: Task 6 `disconnectAllBanks`, `hasBankConnections`; entry fields from Task 2.
- Produces: profile field `bankFolderRules: { [normalizedMerchant]: folder }`; client copy of `normalizeMerchant` in `bank.js` identical to Task 2's (same test strings must give same output — keep a comment pointing to `functions/src/rules.js`).
- [ ] **Step 1:** `render()`: entries with `source === 'bank'` show a bank icon badge (`bankBadge` title/aria) next to the store, like the recurring badge; if `entry.currency` differs from the profile currency, show the code (e.g. `CAD`) as a small tag.
- [ ] **Step 2:** `startDataSubscriptions` profile parsing adds `bankFolderRules` (object, default `{}`).
- [ ] **Step 3:** `editEntry`: when `entry.source === 'bank'` and the folder changed, save `bankFolderRules[normalizeMerchant(entry.store)] = folder` (spread-and-replace, like other profile maps).
- [ ] **Step 4:** `rekeyFolderSettings`: rules pointing at `fromFolder` move to `toFolder`, or are dropped when `toFolder` is null; include `bankFolderRules` in its return.
- [ ] **Step 5:** `notifyBudgetCrossing` is never called for imports (it isn't today — imports come via snapshot; confirm nothing new calls it).
- [ ] **Step 6:** `deleteAccount`: after re-auth and before wiping, `if (hasBankConnections()) await disconnectAllBanks()`; on failure show `deleteAccountFailed`, resubscribe, and stop (nothing deleted).
- [ ] **Step 7:** Manual check on port 5500: rename a custom folder with a rule → rule follows; delete it → rule dropped.
- [ ] **Step 8:** Commit `feat(bank): bank badge, learned folders, clean account deletion`.

### Task 8: Setup guide, privacy note, Sandbox end-to-end

**Files:**
- Create: `docs/bank-sync-setup.md`
- Modify: `privacy.html` (add Plaid as a processor: what's read — transactions; tokens stored encrypted; disconnect removes access), `README.md` (feature line)

- [ ] **Step 1:** Write `docs/bank-sync-setup.md` (Ukrainian): Blaze; `firebase login`; `firebase functions:secrets:set PLAID_CLIENT_ID` / `PLAID_SECRET` / `TOKEN_KEY` (generate with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`); deploy `firebase deploy --only functions`; rules deploy separately; Sandbox login `user_good` / `pass_good`; switching to Production later (`PLAID_ENV`, Production secret, OAuth redirect URI registration in Plaid dashboard).
- [ ] **Step 2:** Commit `docs(bank): setup guide and privacy note`.
- [ ] **Step 3:** **Ask the user** to set the three secrets, then **ask for OK** and run `firebase deploy --only functions`.
- [ ] **Step 4:** E2E on port 5500: connect a Sandbox bank with user `user_transactions_dynamic` (any password) → card shows bank, status OK. Sandbox's built-in history predates `connectedOn`, so nothing imports yet (expected). Create today-dated purchases with `/sandbox/transactions/create` (a Costco grocery purchase, a phone bill, an Interac e-Transfer out, a payroll deposit) and fire `SYNC_UPDATES_AVAILABLE` with `/sandbox/item/fire_webhook`, via a one-off Node script in the scratchpad (keys read from env, never printed) → the three spendings appear (deposit does not) with bank badge in expected folders; no duplicates after firing the webhook twice. Move one to another folder → the next import from that merchant lands there. Disconnect → card empty, entries remain. Check `firebase functions:log` has no errors.
- [ ] **Step 5:** Ask whether to deploy `firestore.rules`; if yes, `firebase deploy --only firestore:rules` and re-check the app still loads data.
