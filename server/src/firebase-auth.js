// Checks the Firebase ID token the app sends (Authorization: Bearer …) and returns the signed-in user's uid.
import { createRemoteJWKSet, jwtVerify } from 'jose';

const GOOGLE_JWKS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let googleKeys = null;

export async function verifyIdToken(token, { projectId, jwks }) {
  googleKeys ||= createRemoteJWKSet(new URL(GOOGLE_JWKS));
  const { payload } = await jwtVerify(token, jwks || googleKeys, {
    algorithms: ['RS256'],
    issuer: `https://securetoken.google.com/${projectId}`,
    audience: projectId,
  });
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('ID token has no subject');
  return payload.sub;
}
