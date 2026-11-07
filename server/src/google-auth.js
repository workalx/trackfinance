// An OAuth access token for the Firebase service account, cached until shortly before it expires
// (signing a new one costs CPU, which the Workers Free plan has little of).
import { importPKCS8, SignJWT } from 'jose';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';
const REFRESH_EARLY_MS = 60_000;

// The key is read on first use, so endpoints that never touch Firestore (like refusing an unsigned webhook)
// still work while the secret is missing.
export function createTokenSource(serviceAccountJson, { fetch, now = Date.now }) {
  let sa = null;
  let cached = null;
  let keyPromise = null;

  return async function getAccessToken() {
    if (cached && cached.expiresAt - REFRESH_EARLY_MS > now()) return cached.token;
    if (!sa) {
      if (!serviceAccountJson) throw new Error('FIREBASE_SERVICE_ACCOUNT secret is not set');
      sa = JSON.parse(serviceAccountJson);
    }
    keyPromise ||= importPKCS8(sa.private_key, 'RS256');
    const iat = Math.floor(now() / 1000);
    const assertion = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', ...(sa.private_key_id ? { kid: sa.private_key_id } : {}) })
      .setIssuer(sa.client_email)
      .setSubject(sa.client_email)
      .setAudience(TOKEN_URL)
      .setIssuedAt(iat)
      .setExpirationTime(iat + 3600)
      .sign(await keyPromise);
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`Google token request failed: ${json.error || res.status}`);
    cached = { token: json.access_token, expiresAt: now() + json.expires_in * 1000 };
    return cached.token;
  };
}

// Used where the project forbids service-account keys: the Worker signs in as a dedicated Firebase user
// (email + password, kept as Worker secrets) and Firestore rules give that user access to the bank data.
// Its ID token lasts an hour; the refresh token renews it, and a failed refresh signs in again.
const IDENTITY_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword';
const REFRESH_URL = 'https://securetoken.googleapis.com/v1/token';

async function postJson(fetch, url, init) {
  const res = await fetch(url, init);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Firebase sign-in failed: ${json.error?.message || res.status}`);
  return json;
}

export function createPasswordTokenSource({ apiKey, email: rawEmail, password: rawPassword, fetch, now = Date.now }) {
  // Values pasted into `wrangler secret put` often carry a space or line break.
  const email = String(rawEmail || '').trim();
  const password = String(rawPassword || '').trim();
  let cached = null;

  const signIn = async () => {
    if (!apiKey || !email || !password) throw new Error('BANK_SYNC_EMAIL / BANK_SYNC_PASSWORD secrets are not set');
    const json = await postJson(fetch, `${IDENTITY_URL}?key=${apiKey}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    return { token: json.idToken, refresh: json.refreshToken, expiresAt: now() + Number(json.expiresIn) * 1000 };
  };

  const refresh = async (refreshToken) => {
    const json = await postJson(fetch, `${REFRESH_URL}?key=${apiKey}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
    });
    return { token: json.id_token, refresh: json.refresh_token, expiresAt: now() + Number(json.expires_in) * 1000 };
  };

  return async function getAccessToken() {
    if (cached && cached.expiresAt - REFRESH_EARLY_MS > now()) return cached.token;
    cached = cached ? await refresh(cached.refresh).catch(signIn) : await signIn();
    return cached.token;
  };
}
