// Plaid signs every webhook with a JWT in the Plaid-Verification header: ES256, at most 5 minutes old,
// carrying the SHA-256 of the exact request body. Anything else is not from Plaid.
import { createHash, timingSafeEqual } from 'node:crypto';
import { decodeProtectedHeader, importJWK, jwtVerify } from 'jose';

const MAX_AGE = '5 min';

export async function verifyPlaidWebhook({ jwt, rawBody, getKey }) {
  try {
    if (!jwt) return false;
    const { alg, kid } = decodeProtectedHeader(jwt);
    if (alg !== 'ES256' || !kid) return false;
    const jwk = await getKey(kid);
    if (!jwk || jwk.expired_at) return false;
    const key = await importJWK({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, 'ES256');
    const { payload } = await jwtVerify(jwt, key, { algorithms: ['ES256'], maxTokenAge: MAX_AGE });
    const expected = Buffer.from(createHash('sha256').update(rawBody).digest('hex'));
    const claimed = Buffer.from(String(payload.request_body_sha256 || ''));
    return claimed.length === expected.length && timingSafeEqual(claimed, expected);
  } catch {
    return false;
  }
}
