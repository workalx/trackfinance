// Plaid client and configuration. Secret values come from Secret Manager at run time and never leave the server.
import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';
import { defineSecret, defineString } from 'firebase-functions/params';

export const PLAID_CLIENT_ID = defineSecret('PLAID_CLIENT_ID');
export const PLAID_SECRET = defineSecret('PLAID_SECRET');
export const TOKEN_KEY = defineSecret('TOKEN_KEY');
export const PLAID_ENV = defineString('PLAID_ENV', { default: 'sandbox' });
export const PLAID_WEBHOOK_URL = defineString('PLAID_WEBHOOK_URL', {
  default: 'https://northamerica-northeast1-trackfinance-505602.cloudfunctions.net/plaidWebhook',
});
export const SECRETS = [PLAID_CLIENT_ID, PLAID_SECRET, TOKEN_KEY];

let client = null;

export function plaid() {
  if (!client) {
    client = new PlaidApi(new Configuration({
      basePath: PlaidEnvironments[PLAID_ENV.value()],
      baseOptions: {
        headers: {
          'PLAID-CLIENT-ID': PLAID_CLIENT_ID.value(),
          'PLAID-SECRET': PLAID_SECRET.value(),
        },
      },
    }));
  }
  return client;
}

export const plaidErrorCode = (err) => err?.response?.data?.error_code || null;
