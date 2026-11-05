// Plaid's REST API over fetch (its Node SDK doesn't run on Workers). Credentials travel in the JSON body.
const HOSTS = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };

export class PlaidError extends Error {
  constructor(status, body) {
    super(`Plaid ${status}: ${body?.error_code || 'error'}`);
    this.status = status;
    this.code = body?.error_code || null;
  }
}

export const plaidErrorCode = (err) => (err instanceof PlaidError ? err.code : null);

export function createPlaid({ env, clientId, secret, fetch }) {
  const host = HOSTS[env];
  if (!host) throw new Error(`unknown PLAID_ENV ${env}`);
  return async function plaid(endpoint, body) {
    const res = await fetch(`${host}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, client_id: clientId, secret }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new PlaidError(res.status, json);
    return json;
  };
}
