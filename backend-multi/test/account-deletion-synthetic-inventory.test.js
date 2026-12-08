'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createMongoOrderInventoryGuard } = require('../src/services/accountDeletionMongoGuard');
const { createSyntheticFixtureVerifier } = require('../src/services/accountDeletionSyntheticFixture');

const uid = 'qa-5a-launch-eligible-7340128895cf';
const control = 'qa-5a-launch-control-7340128895cf';
const createdAt = 1796484584544;
const testTime = createdAt + 60000;
const env = {
  ACCOUNT_DELETION_API_ENABLED: 'true',
  ACCOUNT_DELETION_API_MODE: 'synthetic',
  ACCOUNT_DELETION_TEST_UIDS: [uid, control].join(','),
  ACCOUNT_DELETION_TEST_EXPIRES_AT: new Date(testTime + 60000).toISOString(),
  ACCOUNT_DELETION_TEST_FIXTURE_UID: uid,
  ACCOUNT_DELETION_TEST_FIXTURE_CREATED_AT_MS: String(createdAt),
};
const identity = {
  uid, email: uid + '@example.invalid', emailVerified: true,
  metadata: { creationTime: new Date(createdAt).toUTCString() },
};
const verifier = (user = identity, config = env, now = () => testTime) =>
  createSyntheticFixtureVerifier({ getUser: async () => user }, config, now);

test('the exact fixture requires an active window and matching verified Auth provenance', async () => {
  assert.equal(await verifier()(uid), true);
  assert.equal(await verifier()(control), false);
  assert.equal(await verifier()('real-customer'), false);
  for (const user of [
    { ...identity, email: 'real@example.invalid' },
    { ...identity, emailVerified: false },
    { ...identity, metadata: { creationTime: new Date(createdAt + 1000).toUTCString() } },
  ]) assert.equal(await verifier(user)(uid), false);
  assert.equal(await verifier(identity, { ...env, ACCOUNT_DELETION_API_MODE: undefined })(uid), false);
  assert.equal(await verifier(identity, { ...env, ACCOUNT_DELETION_API_ENABLED: 'false' })(uid), false);
  assert.equal(await verifier(identity, env, () => testTime + 60000)(uid), false);
});

test('Auth absence only permits recovery past the durable identity checkpoint', async () => {
  const make = code => createSyntheticFixtureVerifier({ async getUser() { throw Object.assign(new Error(), { code }); } }, env, () => testTime);
  assert.equal(await make('auth/user-not-found')(uid), false);
  assert.equal(await make('auth/user-not-found')(uid, { identityPending: true }), true);
  assert.equal(await make('app/network-error')(uid, { identityPending: true }), false);
  assert.equal(await make('auth/user-not-found')(control, { identityPending: true }), false);
});

test('Mongo permits only the accredited fixture when an unattributed ordens record exists', async () => {
  const cursor = { toArray: async () => [], close: async () => {} };
  const db = { listCollections(filter) { assert.deepEqual(filter, { name: 'orders' }); return cursor; } };
  const connection = { readyState: 1, db };
  const model = { db: connection, collection: { name: 'ordens' },
    exists: () => ({ maxTimeMS: async () => ({ _id: 'synthetic-order' }) }) };
  const guard = createMongoOrderInventoryGuard({
    getConnection: () => connection,
    getOrderModel: () => model,
    isConfirmedSynthetic: verifier(),
  });
  assert.equal(await guard(uid), true);
  assert.equal(await guard(control), false);
  assert.equal(await guard('real-customer'), false);

  model.exists = () => ({ maxTimeMS: async () => { throw Error('metadata error'); } });
  assert.equal(await guard(uid), false);
  model.exists = () => ({ maxTimeMS: async () => ({ _id: 'synthetic-order' }) });
  cursor.toArray = async () => [{ name: 'orders' }];
  assert.equal(await guard(uid), false);
});

test('the existing review receipt can complete without changing the control account', async () => {
  const { createAccountDeletionService } = require('../src/services/accountDeletionService');
  const receipt = 'a'.repeat(64);
  let job = { uid, status: 'review_required', code: 'DATA_INVENTORY_REVIEW' };
  const personal = new Map([[uid, ['profile', 'cart']], [control, ['profile', 'cart']]]);
  const identities = new Map([[uid, identity], [control, { ...identity, uid: control }]]);
  const auth = {
    getUser: async id => identities.get(id),
    revokeRefreshTokens: async id => assert.equal(id, uid),
    deleteUser: async id => { assert.equal(id, uid); identities.delete(id); },
  };
  const cursor = { toArray: async () => [], close: async () => {} };
  const connection = { readyState: 1, db: { listCollections: () => cursor } };
  const model = { db: connection, collection: { name: 'ordens' },
    exists: () => ({ maxTimeMS: async () => ({ _id: 'unattributed-order' }) }) };
  const guard = createMongoOrderInventoryGuard({
    getConnection: () => connection,
    getOrderModel: () => model,
    isConfirmedSynthetic: createSyntheticFixtureVerifier(auth, env, () => testTime),
  });
  const store = {
    findReceipt: async () => job,
    claim: async id => { assert.equal(id, uid); return job; },
    get: async () => job,
    checkpoint: async (id, _owner, status, code) => {
      assert.equal(id, uid);
      job = { uid, status, code };
    },
    renewIdentityLease: async id => assert.equal(id, uid),
  };
  const data = {
    purge: async id => {
      if (!await guard(id)) return { review: 'DATA_INVENTORY_REVIEW' };
      assert.equal(id, uid);
      personal.delete(id);
      return { done: true };
    },
    review: async (id, phase) => {
      assert.deepEqual(phase, { identityPending: true });
      return await guard(id, phase) ? null : 'DATA_INVENTORY_REVIEW';
    },
  };
  const service = createAccountDeletionService({ store, data, auth, canRun: () => true, runExclusive: async work => ({ acquired: true, result: await work(() => true) }) });
  assert.deepEqual(await service.resume(receipt, id => id === uid),
    { status: 'completed', code: 'DELETION_COMPLETED' });
  assert.equal(personal.has(uid), false);
  assert.equal(identities.has(uid), false);
  assert.deepEqual(personal.get(control), ['profile', 'cart']);
  assert.equal(identities.has(control), true);
});

test('an unfenced request and its retry leave the profile and Auth identity untouched', async () => {
  const { createAccountDeletionService } = require('../src/services/accountDeletionService');
  const receipt = 'b'.repeat(64);
  let job = { uid, status: 'requested', code: 'DELETION_PENDING' };
  let inventoryCode = null;
  const store = {
    request: async () => {},
    findReceipt: async () => job,
    claim: async () => job,
    get: async () => job,
    checkpoint: async (_uid, _owner, status, code) => { job = { uid, status, code }; },
  };
  const service = createAccountDeletionService({
    store, canRun: () => true,
    data: {
      reviewInventory: async () => inventoryCode,
      purge: async () => assert.fail('Unfenced purge'),
    },
    auth: {
      revokeRefreshTokens: async () => assert.fail('Unfenced token revocation'),
      deleteUser: async () => assert.fail('Unfenced identity deletion'),
    },
  });

  assert.deepEqual(await service.request(uid, receipt),
    { status: 'pending', code: 'FINANCIAL_COORDINATION_REVIEW' });
  inventoryCode = 'LEGAL_REVIEW_REQUIRED';
  assert.deepEqual(await service.resume(receipt),
    { status: 'pending', code: 'LEGAL_REVIEW_REQUIRED' });
  assert.equal(job.status, 'review_required');
});

test('a new order during token revocation blocks identity deletion', async () => {
  const { createAccountDeletionService } = require('../src/services/accountDeletionService');
  const receipt = 'c'.repeat(64);
  let job = { uid, status: 'identity_pending', code: 'DELETION_PENDING' };
  let lateOrder = false;
  const service = createAccountDeletionService({
    store: {
      findReceipt: async () => job,
      claim: async () => job,
      get: async () => job,
      checkpoint: async (_uid, _owner, status, code) => { job = { uid, status, code }; },
      renewIdentityLease: async () => {},
    },
    data: { review: async () => lateOrder ? 'LEGAL_REVIEW_REQUIRED' : null },
    auth: {
      revokeRefreshTokens: async () => { lateOrder = true; },
      deleteUser: async () => assert.fail('Identity deleted despite late order'),
    },
    canRun: () => true,
    runExclusive: async work => ({ acquired: true, result: await work(() => true) }),
  });

  assert.deepEqual(await service.resume(receipt),
    { status: 'pending', code: 'LEGAL_REVIEW_REQUIRED' });
  assert.equal(job.status, 'review_required');
});
