# Bank Sync via Plaid — Design

Lets a signed-in user connect their bank (first target: the big Canadian
banks — CIBC, Scotiabank, RBC, TD, BMO, etc.) so card spending lands in
TrackFinance automatically, already sorted into the right folder.

## Intent

The user doesn't want to type expenses in by hand. The moment they care
about: they pay at Costco with their CIBC card, and later that purchase is
simply *there* in TrackFinance — recorded, with the store name, and already
in the folder it belongs in. Same for every purchase.

Every user of the app should be able to do this for their own bank: pick
their bank, sign in to it once, and from then on it just fills in.

## Goals

- "Connect bank" flow in the app: user picks their bank from a list, signs
  in to the bank, and the connection is saved to their account.
- Every new card/account purchase is written as a normal TrackFinance entry
  (date, store, amount) without the user doing anything.
- Each imported entry is put into a folder automatically.
- The app gets better at folders over time: when the user moves a bank
  entry to another folder, later purchases at that store go to that folder.
- Works for all three UI languages (uk / en / ru).

## Non-goals (for this iteration)

- Going live with real banks. This iteration is built and tested against
  **Plaid Sandbox** only. Applying for Plaid Production, pricing, and paying
  per connection are a later step.
- Ukrainian banks (Monobank etc.). The provider code should not make adding
  another provider hard, but only Plaid is built now.
- Income tracking, balances, budgeting from bank data, investment accounts.
- Native mobile apps / reading phone notifications.
- Importing a bank statement file (CSV/OFX). Considered; deferred.

## Anti-goals (would be a failure even if it "works")

- Plaid secret or a bank access token ever reaching the browser, the git
  repo, or the chat. Secrets live only in Firebase Secret Manager (and a
  git-ignored local file for the emulator).
- The same purchase appearing twice because a sync ran twice or a webhook
  was retried.
- Salary, refunds, or moving money between the user's own accounts showing
  up as spending. TrackFinance counts spending only.
- Paying for a credit card from a chequing account being counted as
  spending when both accounts are connected (the card purchases are already
  counted).
- Breaking anything for users who never connect a bank. Manual entry,
  reports, recurring payments etc. must behave exactly as today.
- Deploying to the live Firebase project or merging to `main` without the
  user's explicit OK — the user reviews the branch first.

## Context / current state

- Static, buildless PWA (vanilla ES modules, no bundler), hosted on GitHub
  Pages from `main` at https://workalx.github.io/trackfinance/.
- Firebase project `trackfinance-505602`: Google Auth + Firestore.
  No server code exists today.
- Firestore layout today:
  - `users/{uid}` — profile: `customFolders`, `storesByFolder`,
    `removedDefaultStores`, `language`, `theme`, `style`, `photo`,
    `currency`, `recurring`, `budgets`, `onboardingDone`.
  - `users/{uid}/entries/{id}` — `{ day, month, year, store, amount, folder,
    note?, createdAt }`. `amount` is a plain positive number; currency is a
    single profile-level display setting (`CURRENCIES` includes `CAD`).
- Folders: fixed `['Продукти', "Обов'язкові платежі", 'Інше']` (these
  Ukrainian strings are the stored keys; labels come from
  `FIXED_FOLDER_LABELS`) plus `profileData.customFolders`.
- `firestore.rules`: a user can read/write everything under `users/{uid}`.
- The user will: switch the Firebase project to the Blaze plan, create a
  Plaid account and get Sandbox keys, install `firebase-tools` and log in.

## Decisions made with the user

- **Provider: Plaid** (covers the major Canadian banks, ships its own
  bank-picker UI "Plaid Link", returns a spending category per
  transaction, has webhooks).
- ~~Server: Firebase Cloud Functions (Blaze plan)~~ — **superseded
  2026-11-04**, see "Server move to Cloudflare Workers" below. Google
  requires a CA$40 prepayment to activate billing; the user has no budget
  now and plans to sell the app later.
- **Server: Cloudflare Workers, Free plan** (no card; commercial use
  allowed, so selling the app later needs no migration). Firebase stays on
  the free Spark plan (Auth + Firestore).
- **Every purchase is imported automatically** and **the folder is chosen
  automatically** — no manual "inbox"/approval step.
- All work happens on branch `feat/bank-sync`; the user reviews, then
  merges to `main` themselves.
- **The Banks section is visible to every user** once merged, even while
  the backend is on Plaid Sandbox. No feature flag / allowlist. Going to
  Production later is a secrets + Plaid-dashboard change, not a UI release.
- **Testing webhooks:** the Worker may be deployed with Sandbox keys to the
  user's Cloudflare account so Plaid can reach the webhook. Claude asks the
  user right before each deploy.
- **Recurring payments vs bank:** when the user has a bank connected and
  also has recurring payments set up, the app warns once (right after a
  connection succeeds, and in the Banks section while both exist) that
  those payments will now come from the bank too, and offers to turn the
  recurring payments off. No automatic duplicate matching.
- **Interac e-Transfers to other people are spending** → imported into
  `Інше` (unless a learned rule says otherwise). Only transfers between the
  user's own accounts are skipped.

## How it should behave

### Connecting a bank

Settings screen gets a **Banks** section:

- "Connect bank" button → opens Plaid Link (bank picker + bank sign-in,
  Plaid's own UI) → on success the connection appears in the list.
- Each connected bank row: bank name, last synced time, status (OK /
  needs re-login), a **Sync now** button, a **Disconnect** button
  (with a confirm dialog, using the existing `openDialog`).
- If Plaid says the login expired (`ITEM_LOGIN_REQUIRED`), the row shows
  "needs re-login" and a button that opens Plaid Link in update mode.

### What gets imported

- Only money going **out** (Plaid: positive `amount` = outflow).
- Skip by Plaid `personal_finance_category`:
  - primary `INCOME`, `TRANSFER_IN`;
  - detailed `LOAN_PAYMENTS_CREDIT_CARD_PAYMENT` (paying the card off);
  - `TRANSFER_OUT` **only when it is a move between the user's own
    accounts** — savings/investment transfers, and account-to-account
    transfers that have a matching opposite `TRANSFER_IN` (same amount,
    within a couple of days) on another of the user's connected accounts.
    All other outgoing transfers (Interac e-Transfers to other people,
    cash withdrawals) are imported, into `Інше` by default.
  Other loan payments (mortgage, car loan) *are* imported. The builder
  decides the exact own-account matching; when unsure, import — the user
  can delete an entry, but can't see one that was silently skipped.
- History: **only transactions dated on or after the day the bank was
  connected** (builder's call, flagged for the user — avoids flooding the
  app with months of history the user may already have typed in by hand).
- Each imported transaction becomes an entry in `users/{uid}/entries`:
  - `day/month/year` from the transaction date (`date`, not
    `authorized_date`… builder may prefer `authorized_date` when present —
    it's closer to when the user actually paid; builder's call).
  - `store` = Plaid `merchant_name`, falling back to a cleaned `name`;
    trimmed to the app's existing 40-char store limit.
  - `amount` = Plaid amount (positive number).
  - `folder` = see folder rules below.
  - `createdAt` = server timestamp.
  - Extra fields: `source: 'bank'`, `bankTxId`, `bankItemId`,
    `bankCategory` (Plaid detailed category), and `currency` (ISO code
    from Plaid).
- **Document id** of an imported entry = deterministic from the Plaid
  transaction id (e.g. `plaid_<transaction_id>`), written with `set`,
  so re-syncs and retried webhooks can never duplicate it.
- Pending vs posted: builder's call. Acceptable approaches: import posted
  only, or import pending and replace it when Plaid reports the posted
  version (it arrives in `added` with `pending_transaction_id`, and the
  pending one appears in `removed`). Whichever is chosen, a user's edits to
  the folder must not be silently lost, and no double entry may remain.
- Transactions Plaid later marks as `removed`: delete the matching entry.
- If the user deletes an imported entry, it stays deleted (the sync cursor
  moves forward; nothing re-adds it).
- The merchant is added to that folder's store list
  (`storesByFolder`) if not already there, so it shows up in the store
  suggestions like any other store.
- Currency: if the transaction currency differs from the profile currency,
  still import it as-is (the app has no conversion), but keep `currency`
  on the entry. No UI for this beyond a small badge is required now.

### Choosing the folder

In this order:

1. **Learned rule** for this merchant (see below), if the folder still
   exists.
2. **Category map** from Plaid `personal_finance_category`:
   - `FOOD_AND_DRINK_GROCERIES` and other grocery/supermarket categories
     → `Продукти`
   - `RENT_AND_UTILITIES_*`, `LOAN_PAYMENTS_*` (except the credit card
     payment, which is skipped), insurance, phone/internet, and
     government fees/taxes → `Обов'язкові платежі`
   - everything else → `Інше`
   The builder picks the exact Plaid detailed codes for each bucket; keep
   the map in one place so it's easy to adjust.
3. Fallback → `Інше`.

**Learning:** when the user changes the folder of an entry with
`source: 'bank'` (via the existing edit dialog), the app saves a rule
`normalized merchant → folder` on the profile (e.g. field
`bankFolderRules`). Future imports from that merchant use it. Existing
past entries are not moved automatically. Folder rename/delete must
keep these rules consistent (the app already has `rekeyFolderSettings`
for stores — rules should follow the same path).

### Entry list

Imported entries look and behave like manual ones (edit, delete, undo,
reports, budgets, print). They get a small bank badge so the user can
tell them apart. Budget-crossing toasts don't need to fire for imports.

## Architecture

> **2026-11-04 — Server move to Cloudflare Workers.** The behaviour below
> (endpoints, sync, lease, webhook, data, rules) stays as specified; only
> the hosting changes. Where this section says "callable", "Secret
> Manager" or "region", read the Workers equivalent:
>
> - Code lives in `server/` (replaces `functions/`), one Worker, deployed
>   with `wrangler` to the user's own Cloudflare account (Free plan).
> - **Endpoints:** `POST /api/<name>` for `createLinkToken`,
>   `exchangePublicToken`, `syncBank`, `disconnectBank`,
>   `disconnectAllBanks`, `sandboxAddPurchases`; `POST /plaid/webhook`.
>   The browser sends `Authorization: Bearer <Firebase ID token>`; the
>   Worker verifies it against Google's securetoken JWKS (issuer
>   `https://securetoken.google.com/trackfinance-505602`, audience the
>   project id). CORS allows only the app's origins (GitHub Pages + local
>   dev server).
> - **Firestore** is reached through its REST API. Google enforces
>   `iam.disableServiceAccountKeyCreation` on this project (inherited, the
>   user can't override it), so the Worker signs in as a dedicated Firebase
>   Auth user (email + password as Worker secrets) and `firestore.rules`
>   grant that uid access to `plaidItems`, users' `entries` and
>   `bankConnections`, read of profiles and updates of `storesByFolder`
>   only (2026-11-07). A service-account key still works if a project
>   allows it. Leases use Firestore REST transactions.
> - **Plaid** is called with plain `fetch` (the Node SDK doesn't run on
>   Workers).
> - **Secrets** (Worker secrets, typed by the user): `PLAID_CLIENT_ID`,
>   `PLAID_SECRET`, `TOKEN_KEY`, `BANK_SYNC_EMAIL`, `BANK_SYNC_PASSWORD`. Plain
>   vars: `PLAID_ENV`, `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY` (public),
>   `ALLOWED_ORIGINS`.
> - **Schedule:** Cron Trigger every hour, syncing the 25 connections that waited longest (service bindings allow at most 32 invocations per request). The Free plan allows only 50
>   outgoing requests per invocation, so the cron run only lists the
>   connections and starts one separate invocation per connection (service
>   binding to itself); each sync then has its own budget.
> - **Crypto:** WebCrypto (AES-256-GCM, SHA-256) instead of `node:crypto`.
> - Free-plan limits that shape the code: 10 ms CPU per invocation (network
>   waits don't count), 50 external subrequests per invocation, 15 min
>   wall time for cron, 100k requests/day.

### Server — `functions/` (Cloud Functions for Firebase, Node 22) — superseded, see note above

- Callable (auth-required) functions:
  - `createLinkToken` — Link token for the signed-in user
    (`country_codes: ['CA']`, `products: ['transactions']`,
    webhook URL set, languages matching the user's app language where
    Plaid supports it — `en`/`fr`; fall back to `en`). Also supports
    update mode for an existing item.
  - `exchangePublicToken` — swaps the public token for an access token,
    saves the connection, kicks off the first sync.
  - `syncBank` — runs sync for one of the caller's items (Sync now).
  - `disconnectBank` — calls Plaid `/item/remove`, deletes stored secrets
    and the connection record. Already-imported entries stay.
- HTTP function `plaidWebhook` — handles `SYNC_UPDATES_AVAILABLE`
  (run sync) and item error / login-required webhooks (mark status).
  Verifies the `Plaid-Verification` header (JWT) as Plaid documents.
- Scheduled function (e.g. every 6 h) — syncs all items, as a safety net
  for missed webhooks.
- Sync uses `/transactions/sync` with a stored cursor, looping while
  `has_more`. A sync for one item must not run twice concurrently (e.g.
  webhook + scheduled at the same time) — use a Firestore transaction /
  lease on the item doc.
- Secrets in Firebase Secret Manager: `PLAID_CLIENT_ID`, `PLAID_SECRET`,
  plus `PLAID_ENV` (sandbox now). Access tokens are additionally
  encrypted at rest with a key from Secret Manager (builder's call on the
  exact scheme; AES-256-GCM is fine).
- Region: builder's call (`northamerica-northeast1` Montréal is a sensible
  default for Canadian users if Firestore's location allows).

### Data

- `plaidItems/{itemId}` (top-level, **no client access at all** in rules):
  `uid`, encrypted access token, `cursor`, `institutionId`,
  `institutionName`, `connectedAt`, `status`, `lastSyncAt`, lock fields.
- `users/{uid}/bankConnections/{itemId}` (client read-only): what the UI
  shows — `institutionName`, `status`, `lastSyncAt`, `connectedAt`.
- `users/{uid}` profile: `bankFolderRules` map.
- `users/{uid}/entries/plaid_<txId>`: imported entries (see above).

### Firestore rules

- Keep current per-user rules, but make `bankConnections` read-only for
  the client (only functions write it).
- Deny all client access to `plaidItems`.
- The rules file isn't deployed by this work without the user's OK.

### Client (`app.js`, `index.html`, `i18n.js`, `styles.css`)

- Load Plaid Link from `https://cdn.plaid.com/link/v2/stable/link-initialize.js`
  only when the user opens the connect flow.
- Use the Firebase Functions web SDK (same pinned `10.14.1` CDN version as
  the other Firebase modules) for callables.
- Banks section in Settings, bank badge on entries, learned-rule saving
  in the edit dialog, all strings in uk/en/ru.
- `sw.js` already lets cross-origin requests through; bump cache-busting
  `?v=` query strings on changed assets, as the project does today.
- **Account deletion** (`deleteAccount` flow) must also disconnect all of
  the user's banks (Plaid `/item/remove` + delete `plaidItems`) — a
  callable `disconnectAllBanks` or equivalent, called before the data is
  wiped.

### Repo / tooling

- Add `firebase.json` + `.firebaserc` (project `trackfinance-505602`) for
  functions and rules; hosting stays on GitHub Pages.
- `functions/package.json` with `firebase-functions`, `firebase-admin`,
  `plaid`.
- `.gitignore`: `functions/node_modules`, `functions/.secret.local`,
  `.runtime.local`, emulator logs.
- A short `docs/bank-sync-setup.md` for the user: set secrets
  (`firebase functions:secrets:set …` — the user types the keys, never
  shared in chat), register the webhook/redirect URIs in the Plaid
  dashboard, run the emulator, deploy when ready.

## Testing

- Unit tests (Node's built-in `node:test`, no extra framework) for the
  pure parts: transaction → entry mapping, skip rules, folder choice
  (rules → category map → fallback), merchant normalization.
- Local end-to-end against Plaid Sandbox using the Firebase emulators
  (Functions + Firestore; Auth as the builder sees fit) and the local
  static server (`.claude/launch.json` → port 5500). Sandbox test
  login: `user_good` / `pass_good`. Use `/sandbox/item/fire_webhook` or
  `/transactions/refresh` to simulate new transactions.
- Webhook path is tested end to end by deploying **functions only**, with
  Sandbox keys, to `trackfinance-505602` — after asking the user each
  time. Rules and anything else are not deployed without a separate OK.

## Left to the builder

- Exact Plaid detailed-category → folder map.
- Pending-transaction strategy (within the constraints above).
- `date` vs `authorized_date`.
- Token encryption scheme, region, schedule interval, lock mechanism.
- Exact UI layout/styling of the Banks section and badge, following
  the existing settings-section patterns and both themes.

## Calls made by Claude (user should check)

- Import only from the day of connection, not past history.
- Skip income, transfers between the user's own accounts, and
  credit-card payoffs.
- Disconnecting a bank keeps already-imported entries.
- Learned rules affect future imports only, not past entries.
- Deleting an imported entry is permanent (it isn't re-imported).
