'use strict';

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const { rateLimit } = require('express-rate-limit');
const { createAccountDeletionRouter } = require('../../src/routes/accountDeletionRoutes');

const FIREBASE_PROJECT = 'qa-5a-deletion-261204';
const DATABASE = '5a_account_deletion_qa';
const FIXTURES = new Set(['qa-eligible', 'qa-review', 'qa-control']);

function config(env) {
  const credentials = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON || '{}');
  if (credentials.project_id !== FIREBASE_PROJECT) {
    throw new Error('Expected the dedicated 5A QA Firebase project');
  }
  const mongo = new URL(env.MONGO_URI || 'about:blank');
  if (mongo.protocol !== 'mongodb+srv:' || mongo.pathname !== '/' + DATABASE ||
      mongo.hostname !== env.QA_MONGO_EXPECTED_HOST ||
      !mongo.username || !mongo.password ||
      [...mongo.searchParams].some(([key, value]) =>
        /^(tls|ssl)$/i.test(key) && value.toLowerCase() !== 'true' ||
        /^(tlsInsecure|tlsAllowInvalid(?:Certificates|Hostnames))$/i.test(key) && value.toLowerCase() !== 'false')) {
    throw new Error('Expected the dedicated TLS MongoDB QA cluster and database');
  }
  const origin = new URL(env.QA_PREVIEW_ORIGIN || 'about:blank');
  if (origin.protocol !== 'https:' || !origin.hostname.endsWith('.vercel.app') ||
      origin.origin !== env.QA_PREVIEW_ORIGIN) {
    throw new Error('Expected the exact HTTPS origin of the Vercel preview');
  }
  if (env.FIRESTORE_EMULATOR_HOST || env.FIREBASE_AUTH_EMULATOR_HOST ||
      env.ALAIA_FINANCIAL_OPERATIONS_ENABLED === 'true') {
    throw new Error('Unexpected emulator or financial setting in hosted QA');
  }
  return { mongo: env.MONGO_URI, origin: origin.origin };
}

async function start() {
  const qa = config(process.env);
  const { admin } = require('../../src/config/firebaseAdmin');
  await mongoose.connect(qa.mongo, { serverSelectionTimeoutMS: 10000 });
  await require('../../src/models/Orden').createCollection();
  const auth = admin.auth();
  const app = express();
  // Render terminates TLS and sets the forwarding header for its proxy.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ ok: true, environment: '5a-deletion-qa' }));
  app.use('/api/mobile/account',
    (req, res, next) => req.get('Origin') === qa.origin ? next() : res.sendStatus(403),
    cors({ origin: qa.origin, methods: ['POST'], allowedHeaders: ['Authorization', 'Content-Type'] }),
    rateLimit({ windowMs: 60_000, limit: 30 }),
    express.json({ limit: '4kb' }),
    createAccountDeletionRouter({
      getAuth: () => ({
        async verifyIdToken(token, checkRevoked) {
          const decoded = await auth.verifyIdToken(token, checkRevoked);
          if (!FIXTURES.has(decoded.uid) || decoded.email !== decoded.uid + '@example.invalid') {
            throw new Error('Expected a synthetic QA identity');
          }
          return decoded;
        },
      }),
    }));
  await require("./linkPreview.cjs").mountLinkPreview(app);
  app.listen(Number(process.env.PORT || 10000), '0.0.0.0');
}

if (require.main === module) {
  start().catch(() => {
    console.error('5A QA startup failed. Check the QA configuration and MongoDB connectivity.');
    process.exit(1);
  });
}

module.exports = { config };
