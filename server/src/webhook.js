// Plaid signs every webhook with a JWT in the Plaid-Verification header: ES256, at most 5 minutes old,
// carrying the SHA-256 of the exact request body. Anything else is not from Plaid.
import { decodeProtectedHeader, importJWK, jwtVerify } from 'jose';

const MAX_AGE = '5 min';

export async function sha256Hex(text) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyPlaidWebhook({ jwt, rawBody, getKey }) {
  try {
    if (!jwt) return false;
    const { alg, kid } = decodeProtectedHeader(jwt);
    if (alg !== 'ES256' || !kid) return false;
    const jwk = await getKey(kid);
    if (!jwk || jwk.expired_at) return false;
    const key = await importJWK({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, 'ES256');
    const { payload } = await jwtVerify(jwt, key, { algorithms: ['ES256'], maxTokenAge: MAX_AGE });
    return sameString(String(payload.request_body_sha256 || ''), await sha256Hex(rawBody));
  } catch {
    return false;
  }
}
