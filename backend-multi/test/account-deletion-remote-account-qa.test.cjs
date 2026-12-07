'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { MongoClient, ObjectId, BSON } = require('mongodb');
const { createMongoOrderInventoryGuard } = require('../src/services/accountDeletionMongoGuard');
const { createLegacyAccountReviewReader, unattributedOrderFilter } = require('../src/services/accountDeletionLegacyOrderGuard');
const { createDeletionData } = require('../src/services/accountDeletionData');

test('remote QA leaves uncertain synthetic accounts in review and keeps the public API closed', async () => {
  assert.equal(process.env.ACCOUNT_DELETION_API_ENABLED, 'false');
  const client = new MongoClient('mongodb://127.0.0.1:27017', { directConnection: true, serverSelectionTimeoutMS: 5000 });
  try {
    const db = client.db('qa_account_review_' + randomUUID().replaceAll('-', ''));
    const collection = db.collection('ordens');
    const first = new ObjectId();
    await collection.insertMany([{ _id: first, usuario: 'synthetic-express-a' }, { usuario: 'synthetic-express-b' }]);
    const rawOrders = await collection.find(unattributedOrderFilter(), { raw: true }).toArray();
    const forReview = rawOrders.map(raw => ({
      orderId: BSON.deserialize(raw)._id.toHexString(),
      snapshotSha256: createHash('sha256').update(raw).digest('hex'),
      evidenceSha256: 'a'.repeat(64),
    }));
    const createdAt = '2026-01-01T00:00:00.000Z';
    const auth = { getUser: async uid => ({ uid, metadata: { creationTime: createdAt } }) };
    const getAccountReview = createLegacyAccountReviewReader({ projectId: 'synthetic-qa', auth, manifestJson: JSON.stringify({
      version: 1, firebaseProject: 'synthetic-qa', mongoDatabase: db.databaseName,
      accounts: { eligible: { createdAt, excludedOrders: forReview }, uncertain: { createdAt, excludedOrders: forReview.slice(0, 1) } },
    }) });
    const connection = { readyState: 1, db };
    const model = { db: connection, collection: { name: 'ordens' },
      exists: filter => ({ maxTimeMS: maxTimeMS => collection.findOne(filter, { maxTimeMS }) }),
    };
    const guard = createMongoOrderInventoryGuard({ getConnection: () => connection, getOrderModel: () => model, getAccountReview });
    const data = createDeletionData({
      db: { collection: () => assert.fail('unresolved inventory must stop before Firestore') },
      auth, mongoOrderInventoryVerified: guard,
      hasMongoOrders: () => assert.fail('unresolved inventory must stop before cleanup'),
    });
    const before = await collection.find().toArray();
    assert.equal(await guard('eligible', 'review'), true);
    assert.deepEqual(await data.purge('uncertain'), { review: 'DATA_INVENTORY_REVIEW' });
    assert.equal(await data.review('uncertain'), 'DATA_INVENTORY_REVIEW');
    assert.equal(await data.review('unreviewed'), 'DATA_INVENTORY_REVIEW');
    assert.deepEqual(await collection.find().toArray(), before);
    await collection.updateOne({ _id: first }, { $set: { usuario: 'synthetic-changed' } });
    assert.equal(await data.review('eligible'), 'DATA_INVENTORY_REVIEW');
  } finally {
    await client.close();
  }
});

test('request and retry routes both return 503 without accessing Auth or deletion', async () => {
  const { once } = require('node:events');
  const express = require('express');
  const { createAccountDeletionRouter } = require('../src/routes/accountDeletionRoutes');
  const app = express();
  app.use(createAccountDeletionRouter({
    getAuth: () => assert.fail('disabled route accessed Auth'),
    getService: () => assert.fail('disabled route accessed deletion'),
  }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    for (const path of ['/deletion', '/deletion/resume']) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + path, { method: 'POST' });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'ACCOUNT_DELETION_API_DISABLED');
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
