'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const { accountDeletionAccess, createAccountDeletionRouter } = require('../src/routes/accountDeletionRoutes');
const { createAccountDeletionService } = require('../src/services/accountDeletionService');

const syntheticUid = 'qa-5a-launch-eligible01';
const receipt = 'a'.repeat(64);
const env = {
  ACCOUNT_DELETION_API_MODE: 'synthetic',
  ACCOUNT_DELETION_TEST_UIDS: syntheticUid,
  ACCOUNT_DELETION_TEST_EXPIRES_AT: new Date(2000000).toISOString(),
};

test('temporary settings fail closed if the mode, UID list or expiry is invalid', () => {
  for (const overrides of [
    { ACCOUNT_DELETION_API_MODE: 'typo' },
    { ACCOUNT_DELETION_TEST_UIDS: syntheticUid + ',customer' },
    { ACCOUNT_DELETION_TEST_UIDS: '' },
    { ACCOUNT_DELETION_TEST_EXPIRES_AT: '' },
    { ACCOUNT_DELETION_TEST_EXPIRES_AT: new Date(1000000).toISOString() },
  ]) assert.equal(accountDeletionAccess({ ...env, ...overrides }, () => 1000000), null);
});

test('temporary mode restricts new requests and stored receipts to the synthetic UID', async t => {
  let time = 1000000;
  let receiptUid = 'customer';
  const mutations = [];
  const service = createAccountDeletionService({
    store: {
      request: async uid => mutations.push(['request', uid]),
      findReceipt: async () => ({ uid: receiptUid }),
      claim: async uid => { mutations.push(['claim', uid]); return null; },
      get: async () => ({ status: 'completed', code: 'DELETION_COMPLETED' }),
    },
  });
  const app = express();
  app.use(express.json());
  app.use(createAccountDeletionRouter({
    now: () => time,
    isEnabled: () => true,
    getAccess: () => accountDeletionAccess(env, () => time),
    getAuth: () => ({ verifyIdToken: async uid => ({ uid, auth_time: 1000 }) }),
    getService: () => service,
  }));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const post = (route, body, uid) => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(uid && { Authorization: 'Bearer ' + uid }) },
    body: JSON.stringify(body),
  });

  const body = { confirmation: true, receipt };
  assert.equal((await post('/deletion', body, 'customer')).status, 403);
  assert.equal((await post('/deletion/resume', { receipt })).status, 404);
  assert.deepEqual(mutations, []);
  assert.equal((await post('/deletion', body, syntheticUid)).status, 200);
  receiptUid = syntheticUid;
  assert.equal((await post('/deletion/resume', { receipt })).status, 200);
  assert.deepEqual(mutations, [['request', syntheticUid], ['claim', syntheticUid], ['claim', syntheticUid]]);
  time = 2000000;
  assert.equal((await post('/deletion', body, syntheticUid)).status, 503);
  assert.equal((await post('/deletion/resume', { receipt })).status, 503);
  assert.equal(mutations.length, 3);
});
