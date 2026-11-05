# Bank Sync — Move Server to Cloudflare Workers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the existing bank-sync server on Cloudflare Workers Free instead of Firebase Cloud Functions, with unchanged behaviour.

**Architecture:** `functions/` becomes `server/`. The pure modules (`rules.js`, `plan.js`, `items.js`, `lease.js`) move as-is. Everything that touched `node:crypto`, `firebase-admin`, `firebase-functions` or the Plaid SDK is replaced by small fetch/WebCrypto modules with injected `fetch`, so the sync and API handlers become unit-testable against in-memory fakes. One Worker serves `/api/*`, `/plaid/webhook` and the cron.

**Tech Stack:** Cloudflare Workers (ES modules, `nodejs_compat` off), `wrangler` (dev dependency), `jose` 6, Firestore REST v1, Plaid REST, Node 22 `node:test` for tests.

**Spec:** `docs/superpowers/specs/2026-10-28-bank-sync-plaid-design.md` (see the 2026-11-04 note under Architecture). Supersedes Task 4's glue in `docs/superpowers/plans/2026-10-28-bank-sync-plaid.md`.

## Global Constraints

- Branch `feat/bank-sync`; no push, merge, or deploy without the user's OK right before it.
- Secrets only as Worker secrets typed by the user: `PLAID_CLIENT_ID`, `PLAID_SECRET`, `TOKEN_KEY`, `FIREBASE_SERVICE_ACCOUNT`. Vars in `wrangler.toml`: `PLAID_ENV = "sandbox"`, `FIREBASE_PROJECT_ID = "trackfinance-505602"`, `ALLOWED_ORIGINS = "https://workalx.github.io,http://127.0.0.1:5500,http://localhost:5500"`.
- Free-plan budget per invocation: ≤ 50 external `fetch` calls, ~10 ms CPU. Cache the Google OAuth token and Plaid webhook keys per isolate.
- Token blob format stays `v1:<iv>:<tag>:<ct>` (base64), AES-256-GCM — readable by both old and new code.
- Lease: `LONGEST_TIMEOUT_MS = 900_000` (cron wall time), `LEASE_MS = 960_000`.
- Response shapes of every endpoint equal the old callables' return values; errors are `{ error: <code> }` with HTTP 400/401/403/500, details only in `console.error`.
- Webhook URL sent to Plaid = `new URL('/plaid/webhook', request.url)` of the `createLinkToken` request (no config).

## Review Focus

1. Firestore REST field paths with non-ASCII / apostrophes (`storesByFolder.\`Обов'язкові платежі\``) — test in Task 2.
2. A merge-update of an entry the user deleted meanwhile must not recreate it and must not fail the other writes — `batchWrite` + `currentDocument.exists` — test in Task 2/4.
3. Expired or wrong-project Firebase ID token rejected; missing `Authorization` → 401; disallowed Origin gets no CORS header — test in Task 3/5.
4. Cron with many connections stays under 50 subrequests (fan-out through the `SELF` service binding) — test in Task 5.
5. Webhook + manual sync at the same time → one sync, no duplicate entries — test in Task 4 with the in-memory Firestore fake.

---

### Task 1: Move to `server/`, WebCrypto crypto + webhook

**Files:** `git mv functions server`; delete `server/index.js`, `server/src/plaid.js`, `server/src/sync.js`, `server/.env`, `server/test/smoke.test.js`; `server/package.json` deps → `jose` only, devDeps `wrangler`; `firebase.json` keeps only `firestore`; `.gitignore` paths → `server/`; `functions/test/*.test.js` imports of `../../merchant.js` unchanged (same depth).

**Interfaces — Produces:**
- `encryptToken(plain, keyB64) → Promise<string>`, `decryptToken(blob, keyB64) → Promise<string>` (WebCrypto).
- `verifyPlaidWebhook({ jwt, rawBody, getKey }) → Promise<boolean>` (WebCrypto SHA-256, constant-time compare).
- `LEASE_MS`, `LONGEST_TIMEOUT_MS` per Global Constraints.

- [ ] Tests first: crypto tests become async and add "decrypts a blob made by the old node:crypto format" (fixed vector generated with `node:crypto` inside the test); lease test asserts the new numbers. Run → FAIL. Implement. Run → PASS. Commit.

### Task 2: Firestore REST client

**Files:** `server/src/firestore-codec.js`, `server/src/firestore.js`, `server/src/google-auth.js`; tests `firestore-codec.test.js`, `firestore.test.js`, `google-auth.test.js`.

**Interfaces — Produces:**
- `toValue(js)`, `fromValue(value)`, `toFields(obj)`, `fromFields(fields)`; `Date` ↔ `timestampValue`; integers → `integerValue` (string), other numbers → `doubleValue`.
- `fieldPath(...segments) → string` (backtick-quote segments not matching `^[A-Za-z_][A-Za-z_0-9]*$`, escaping `` ` `` and `\`).
- `createFirestore({ projectId, getAccessToken, fetch }) → db` with `db.get(path) → data|null`, `db.getAll(paths) → Map<path,data>`, `db.queryEqual(collection, field, value) → [{ id, data }]`, `db.batchWrite(ops) → [{ ok, code }]`, `db.runTransaction(async (tx) => …)` where `tx.get(path)` and `tx.set/update/delete(…)` buffer writes; retries on `ABORTED` up to 5 times.
  - op shapes: `{ set: path, data }`, `{ update: path, data, mustExist: true }` (updateMask = top-level keys of data), `{ delete: path }`, `{ arrayUnion: path, field: [seg…], values }`.
- `getAccessToken(serviceAccountJson, { fetch, now })` — RS256 JWT (`jose.SignJWT`, scope `https://www.googleapis.com/auth/datastore`) → `https://oauth2.googleapis.com/token`; cached until 60 s before expiry.

- [ ] Tests first (fake `fetch` recording requests): codec round-trips nested maps/arrays/null/Date/int/double; `fieldPath('storesByFolder', "Обов'язкові платежі")` === ``storesByFolder.`Обов'язкові платежі` ``; `batchWrite` sends `currentDocument: { exists: true }` for `mustExist` updates and maps per-write `status.code`; transaction sends `beginTransaction` → reads with `transaction` → `commit` with it, and retries once on a 409 `ABORTED`; access token requested once for two calls. FAIL → implement → PASS → commit.

### Task 3: Firebase ID token verification + Plaid client

**Files:** `server/src/firebase-auth.js`, `server/src/plaid.js`; tests `firebase-auth.test.js`, `plaid.test.js`.

**Interfaces — Produces:**
- `verifyIdToken(token, { projectId, jwks }) → Promise<uid>` (throws on bad/expired token, wrong `aud`/`iss`, empty `sub`). `jwks` defaults to `createRemoteJWKSet('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')`.
- `createPlaid({ env, clientId, secret, fetch }) → (endpoint, body) => Promise<json>`; base `https://<env>.plaid.com`; non-2xx → throws `PlaidError` with `.code = error_code`. `plaidErrorCode(err)`.

- [ ] Tests first (local key pair + `createLocalJWKSet`): valid token → uid; wrong audience/issuer/expired → throws. Plaid: posts JSON with `client_id`/`secret`; error JSON → `PlaidError` with code. FAIL → implement → PASS → commit.

### Task 4: Sync and API handlers on injected deps

**Files:** `server/src/sync.js`, `server/src/api.js`, `server/test/fakes.js` (in-memory Firestore implementing the Task 2 `db` interface, scripted Plaid), `server/test/sync.test.js`, `server/test/api.test.js`.

**Interfaces — Produces:**
- `runSync(itemId, { db, plaid, tokenKey, now })`, `setItemStatus(itemId, status, deps)` — same behaviour as the old `functions/src/sync.js` (lease claim/fence/finish, fetchChanges restart, planSync, writes via `batchWrite` ignoring missing docs for `mustExist` updates, store list `arrayUnion`, cursor commit in a transaction under the lease).
- `handlers = { createLinkToken, exchangePublicToken, syncBank, disconnectBank, disconnectAllBanks, sandboxAddPurchases }`, each `(uid, data, ctx) → result`, `ctx = { db, plaid, tokenKey, env, webhookUrl, now }`; `handleWebhook({ type, code, itemId, error }, deps)`. `HttpError(status, code)`.

- [ ] Tests first: sync imports a Sandbox-shaped page into `users/u/entries/plaid_*` and saves the cursor; a second `runSync` while the lease is held sets `syncAgain` and writes nothing; a `mustExist` update on a deleted entry leaves it deleted; `exchangePublicToken` for an institution already connected returns `duplicate: true` and revokes the new item; `disconnectAllBanks` removes `plaidItems` + `bankConnections`; another user's `itemId` → 403. FAIL → implement → PASS → commit.

### Task 5: Worker entry, CORS, cron fan-out, wrangler config

**Files:** `server/src/worker.js`, `server/wrangler.toml`, `server/test/worker.test.js`.

**Interfaces — Produces:** `export default { fetch(request, env, ctx), scheduled(controller, env, ctx) }`; internal route `POST /internal/sync/<itemId>` accepted only with header `x-internal-key` = hex SHA-256 of `'internal:' + TOKEN_KEY`, reached via `env.SELF.fetch` (service binding to itself). `wrangler.toml`: `name = "trackfinance-bank"`, `main = "src/worker.js"`, `compatibility_date = "2026-10-01"`, `[triggers] crons = ["0 */6 * * *"]`, `[[services]] binding = "SELF"`, `service = "trackfinance-bank"`, `[vars]` per Global Constraints.

- [ ] Tests first (fake env, fake `SELF`): OPTIONS from an allowed origin → 204 with CORS headers; from another origin → no `access-control-allow-origin`; `/api/syncBank` without token → 401; webhook with bad signature → 401; `scheduled` with 60 connections makes 1 query + 60 `SELF.fetch` calls and no Plaid calls. FAIL → implement → PASS → commit.

### Task 6: Client switch, docs, local run

**Files:** `bank.js` (call `${BANK_API_URL}/api/<name>` with `Authorization: Bearer ${await auth.currentUser.getIdToken()}`; `BANK_API_URL` constant at the top, filled in after the first deploy), `firebase-config.js` (drop Functions SDK; keep `?v=` bumps), `docs/bank-sync-setup.md` (rewrite for Cloudflare), `README.md`, `privacy.html` (server is Cloudflare, not Google Cloud).

- [ ] `npx wrangler dev` in `server/` starts; `curl -X OPTIONS` with the GitHub Pages origin returns CORS headers; app at port 5500 loads with no module errors; full test suite green. Commit.

### Task 7: Deploy + Sandbox E2E (needs the user)

- [ ] User: Cloudflare account, `npx wrangler login`, service-account key, four `wrangler secret put`. Ask for OK → `npx wrangler deploy`. Put the printed URL into `BANK_API_URL`, commit. E2E exactly as in the setup guide (connect `user_transactions_dynamic`, `sandboxAddPurchases`, check folders, re-folder one, disconnect).
