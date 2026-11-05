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
