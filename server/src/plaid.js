// Plaid's REST API over fetch (its Node SDK doesn't run on Workers). Credentials travel in the JSON body.
const HOSTS = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };

export class PlaidError extends Error {
  constructor(status, body) {
    // Plaid's own explanation goes in the message (it names fields, never credentials) so the Worker log shows it.
    super(`Plaid ${status}: ${body?.error_code || 'error'}${body?.error_message ? ` — ${body.error_message}` : ''}`);
    this.status = status;
    this.code = body?.error_code || null;
  }
}

export const plaidErrorCode = (err) => (err instanceof PlaidError ? err.code : null);

export function createPlaid({ env, clientId, secret, fetch }) {
  const host = HOSTS[env];
  if (!host) throw new Error(`unknown PLAID_ENV ${env}`);
  // Keys pasted into `wrangler secret put` often carry a space or line break.
  const id = String(clientId || '').trim();
  const key = String(secret || '').trim();
  return async function plaid(endpoint, body) {
    const res = await fetch(`${host}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, client_id: id, secret: key }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new PlaidError(res.status, json);
    return json;
  };
}
