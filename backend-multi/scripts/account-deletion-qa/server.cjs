'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const { MongoClient } = require('mongodb');
const { createAccountDeletionRouter } = require('../../src/routes/accountDeletionRoutes');
const { createExpressFirebaseLinkReviewRouter } = require('../../src/routes/expressFirebaseLinkReviewRoutes');

const service = 'srv-dc9pu0uk1f9s73fo8m60';
const database = '5a_account_deletion_qa';
const participant = 'a'.repeat(24);

async function start() {
  assert.equal(process.env.RENDER_SERVICE_ID, service);
  const uri = new URL(process.env.MONGO_URI);
  assert.equal(uri.protocol, 'mongodb+srv:');
  assert.equal(uri.hostname, process.env.QA_MONGO_EXPECTED_HOST);
  assert.equal(uri.pathname, '/' + database);
  assert.equal(uri.port, '');
  assert.ok(uri.username && uri.password);
  assert.equal(process.env.QA_FIREBASE_PROJECT, 'qa-5a-deletion-261204');
  assert.notEqual(process.env.ALAIA_FINANCIAL_OPERATIONS_ENABLED, 'true');

  const client = new MongoClient(uri.href, {
    tls: true, tlsAllowInvalidCertificates: false, tlsAllowInvalidHostnames: false,
    retryWrites: false, serverSelectionTimeoutMS: 10000,
  });
  await client.connect();
  let reads = 0;
  const app = express();
  // The literal production project ID is only a selector for the exact deployed
  // pilot gate. No Firebase client is loaded and proof adapters always fail closed.
  process.env.EXPRESS_FIREBASE_LINK_PROJECT_ID = 'shiboapp-7ec65';
  process.env.EXPRESS_FIREBASE_LINK_REVIEW_ENABLED = 'true';
  process.env.EXPRESS_FIREBASE_LINK_INVITED_IDS = participant;
  process.env.ACCOUNT_DELETION_API_MODE = 'synthetic';
  process.env.ACCOUNT_DELETION_TEST_UIDS = 'qa-5a-launch-pilot-gate-only';
  process.env.ACCOUNT_DELETION_TEST_EXPIRES_AT = new Date(Date.now() + 60000).toISOString();
  app.use('/pilot', createExpressFirebaseLinkReviewRouter({
    reviewerSession: { login: (_req, res) => res.sendStatus(401), protect: (_req, res) => res.sendStatus(401) },
    protect: async (req, res, next) => {
      try {
        await client.db(database).collection('orders').findOne(
          { _id: 'qa-pilot-switch-synthetic-probe' }, { projection: { _id: 1 }, maxTimeMS: 5000 },
        );
        reads++;
        req.usuarioId = participant;
        req.usuario = { email: 'pilot-switch@example.invalid' };
        next();
      } catch {
        res.sendStatus(503);
      }
    },
    getStore: () => assert.fail('The gate test never loads Firestore'),
    getProofs: () => assert.fail('The gate test never loads Firebase Auth'),
  }));
  app.use('/account', createAccountDeletionRouter({
    getAuth: () => assert.fail('The gate test never signs in'),
    getService: () => assert.fail('The gate test never deletes anything'),
  }));
  const internal = await new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  const root = 'http://127.0.0.1:' + internal.address().port;
  const observations = [];
  try {
    for (const flag of ['false', 'true', 'false']) {
      process.env.ACCOUNT_DELETION_API_ENABLED = flag;
      const pilot = await fetch(root + '/pilot');
      const deletion = await fetch(root + '/account/deletion', { method: 'POST' });
      assert.equal(pilot.status, flag === 'true' ? 503 : 200);
      assert.equal(deletion.status, flag === 'true' ? 401 : 503);
      assert.equal((await pilot.json()).code, flag === 'true' ? 'LINK_REVIEW_UNAVAILABLE' : undefined);
      assert.equal(reads, observations.length === 2 ? 2 : 1);
      observations.push({ enabled: flag === 'true', pilot: pilot.status, deletion: deletion.status });
    }
  } finally {
    process.env.ACCOUNT_DELETION_API_ENABLED = 'false';
    internal.closeAllConnections();
    await new Promise(resolve => internal.close(resolve));
    await client.close();
  }
  console.log(JSON.stringify({ event: 'QA_PILOT_SWITCH_VERIFIED', observations, atlasReads: reads }));
  const status = express();
  status.get('/healthz', (_req, res) => res.json({ ok: true, environment: '5a-pilot-switch-qa', observations }));
  status.listen(Number(process.env.PORT || 10000), '0.0.0.0');
}

start().catch(error => {
  console.error('QA_PILOT_SWITCH_FAILED', error.name);
  process.exit(1);
});
