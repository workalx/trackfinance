import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMerchant as serverNormalize } from '../src/rules.js';
import { normalizeMerchant as appNormalize } from '../../merchant.js';

// The app saves learned folder rules under its key; the server looks them up under its own. They must agree.
const samples = [
  'Costco',
  'COSTCO WHOLESALE',
  'POS PURCHASE COSTCO WHOLESALE #1234 TORONTO ON',
  'Tim Hortons Toronto ON',
  "McDonald's",
  'INTERAC E-TRANSFER JOHN',
  'Rogers',
  'Сільпо',
  '',
];

test('the app and the server normalize merchant names the same way', () => {
  samples.forEach((name) => assert.equal(appNormalize(name), serverNormalize(name), name));
});
