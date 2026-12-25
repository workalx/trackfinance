// The bank-sync Worker: /api/* for the signed-in app, /plaid/webhook for Plaid, and a cron safety net.
import { handlers, handleWebhook, HttpError } from './api.js';
import { runSync } from './sync.js';
import { createFirestore } from './firestore.js';
import { createTokenSource, createPasswordTokenSource } from './google-auth.js';
import { createPlaid } from './plaid.js';
import { verifyIdToken } from './firebase-auth.js';
import { verifyPlaidWebhook, sha256Hex } from './webhook.js';

const CRON_CONCURRENCY = 6;
// Workers Free: 50 outgoing requests per invocation, and at most 32 Worker invocations per request through a
// service binding. Each hourly cron run therefore syncs the banks that have waited longest, a batch at a time.
const FREE_SUBREQUESTS = 50;
export const CRON_BATCH = 25;

// Counts this invocation's outgoing requests so a sync can stop before the platform cuts it off.
export function createBudget(limit, baseFetch) {
  let used = 0;
  return {
    fetch: (...args) => { used += 1; return baseFetch(...args); },
    remaining: () => limit - used,
  };
}

// The cron reaches each connection's sync through the SELF service binding with this key, which only
// someone holding TOKEN_KEY can compute.
export const internalKey = (env) => sha256Hex(`internal:${env.TOKEN_KEY}`);

function allowedOrigin(request, env) {
  const origin = request.headers.get('origin');
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return origin && allowed.includes(origin) ? origin : null;
}

function corsHeaders(origin) {
  return origin
    ? {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-max-age': '86400',
      vary: 'Origin',
    }
    : { vary: 'Origin' };
}

const json = (status, body, origin) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...corsHeaders(origin) },
});

// Isolate-level caches: a new Google token or Plaid key only when the old one is gone.
let tokenCache = null;
const webhookKeys = new Map();

function defaultBuildCtx(env, request) {
  // A service-account key when the project allows one; otherwise the dedicated bank-sync Firebase user.
  const identity = env.FIREBASE_SERVICE_ACCOUNT || `${env.BANK_SYNC_EMAIL}:${env.BANK_SYNC_PASSWORD}`;
  if (!tokenCache || tokenCache.identity !== identity) {
    const getAccessToken = env.FIREBASE_SERVICE_ACCOUNT
      ? createTokenSource(env.FIREBASE_SERVICE_ACCOUNT, { fetch })
      : createPasswordTokenSource({ apiKey: env.FIREBASE_API_KEY, email: env.BANK_SYNC_EMAIL, password: env.BANK_SYNC_PASSWORD, fetch });
    tokenCache = { identity, getAccessToken };
  }
  const budget = createBudget(FREE_SUBREQUESTS, fetch);
  return {
    db: createFirestore({ projectId: env.FIREBASE_PROJECT_ID, getAccessToken: tokenCache.getAccessToken, fetch: budget.fetch }),
    plaid: createPlaid({ env: env.PLAID_ENV, clientId: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, fetch: budget.fetch }),
    budget,
    tokenKey: env.TOKEN_KEY,
    env,
    webhookUrl: request ? new URL('/plaid/webhook', request.url).href : null,
    now: Date.now,
  };
}

const defaultVerifyUser = (token, env) => verifyIdToken(token, { projectId: env.FIREBASE_PROJECT_ID });

async function getWebhookKey(kid, ctx) {
  if (!webhookKeys.has(kid)) {
    const { key } = await ctx.plaid('/webhook_verification_key/get', { key_id: kid });
    webhookKeys.set(kid, key);
  }
  return webhookKeys.get(kid);
}

export function createApp({ buildCtx = defaultBuildCtx, verifyUser = defaultVerifyUser } = {}) {
  async function api(name, request, env, origin) {
    if (!Object.hasOwn(handlers, name)) return json(404, { error: 'not-found' }, origin);
    const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    let uid;
    try {
      if (!token) throw new Error('no token');
      uid = await verifyUser(token, env);
    } catch {
      return json(401, { error: 'unauthenticated' }, origin);
    }
    const data = await request.json().catch(() => ({}));
    try {
      return json(200, await handlers[name](uid, data, buildCtx(env, request)), origin);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.code }, origin);
      // Plaid and Firestore details stay in the Worker log; the app only learns that it failed.
      console.error(`[${name}] failed`, { code: err.code || null, message: err.message });
      return json(500, { error: 'internal' }, origin);
    }
  }

  async function webhook(request, env, exec) {
    const rawBody = await request.text();
    const ctx = buildCtx(env, request);
    const ok = await verifyPlaidWebhook({
      jwt: request.headers.get('plaid-verification'), rawBody, getKey: (kid) => getWebhookKey(kid, ctx),
    });
    if (!ok) return new Response(null, { status: 401 });
    // Answer Plaid at once and finish the sync in the background. A failure is logged, not retried:
    // the hourly cron catches up, within the hour while there are no more than CRON_BATCH connections.
    exec.waitUntil(handleWebhook(JSON.parse(rawBody), ctx)
      .catch((err) => console.error('[plaidWebhook] handling failed', { message: err.message })));
    return new Response(null, { status: 200 });
  }

  async function internalSync(itemId, request, env) {
    if (request.headers.get('x-internal-key') !== await internalKey(env)) return new Response(null, { status: 403 });
    await runSync(itemId, buildCtx(env, null))
      .catch((err) => console.error('[scheduledSync] item failed', { itemId, message: err.message }));
    return new Response(null, { status: 200 });
  }

  return {
    async fetch(request, env, exec) {
      const { pathname } = new URL(request.url);
      const origin = allowedOrigin(request, env);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (request.method !== 'POST') return json(405, { error: 'method-not-allowed' }, origin);
      const apiMatch = pathname.match(/^\/api\/([A-Za-z]+)$/);
      if (apiMatch) return api(apiMatch[1], request, env, origin);
      if (pathname === '/plaid/webhook') return webhook(request, env, exec);
      const syncMatch = pathname.match(/^\/internal\/sync\/([A-Za-z0-9_-]+)$/);
      if (syncMatch) return internalSync(syncMatch[1], request, env);
      return json(404, { error: 'not-found' }, origin);
    },

    // Each connection syncs in its own invocation (own request budget) through the SELF binding.
    async scheduled(controller, env, exec) {
      const ctx = buildCtx(env, null);
      const waited = (item) => (item.data.lastSyncAt instanceof Date ? item.data.lastSyncAt.getTime() : -Infinity);
      const items = (await ctx.db.queryEqual('plaidItems', 'status', 'ok'))
        .sort((a, b) => waited(a) - waited(b))
        .slice(0, CRON_BATCH);
      const key = await internalKey(env);
      const run = async () => {
        for (let i = 0; i < items.length; i += CRON_CONCURRENCY) {
          await Promise.all(items.slice(i, i + CRON_CONCURRENCY).map(({ id }) => env.SELF.fetch(
            `https://trackfinance-bank.internal/internal/sync/${id}`,
            { method: 'POST', headers: { 'x-internal-key': key } },
          ).catch((err) => console.error('[scheduledSync] dispatch failed', { itemId: id, message: err.message }))));
        }
      };
      exec.waitUntil(run());
    },
  };
}

export default createApp();
