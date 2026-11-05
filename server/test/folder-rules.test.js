import { test } from 'node:test';
import assert from 'node:assert/strict';
import { learnFolderRule, rekeyFolderRules } from '../../merchant.js';

test('moving a bank entry teaches a rule under the merchant key', () => {
  assert.deepEqual(learnFolderRule({}, 'POS COSTCO #12', 'Дім'), { costco: 'Дім' });
});

test('a later move of the same merchant overrides the rule', () => {
  assert.deepEqual(learnFolderRule({ costco: 'Дім' }, 'Costco', 'Продукти'), { costco: 'Продукти' });
});

test('a store with no usable name teaches nothing', () => {
  assert.deepEqual(learnFolderRule({ costco: 'Дім' }, '* * *', 'Інше'), { costco: 'Дім' });
});

test('renaming a folder moves its rules to the new name', () => {
  assert.deepEqual(
    rekeyFolderRules({ costco: 'Дім', rogers: 'Інше' }, 'Дім', 'Мій дім'),
    { costco: 'Мій дім', rogers: 'Інше' },
  );
});

test('deleting a folder drops its rules', () => {
  assert.deepEqual(rekeyFolderRules({ costco: 'Дім', rogers: 'Інше' }, 'Дім', null), { rogers: 'Інше' });
});
