'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const { createExpressFirebaseLinkReviewRouter } = require('../../src/routes/expressFirebaseLinkReviewRoutes');

async function startDecisionPreview(admin) {
  const env = process.env;
  const origin = env.CORS_ALLOWED_ORIGINS || '';
  assert.match(origin, /^https:\/\/alaia-[a-z0-9]+-julian96melendez-1821s-projects\.vercel\.app$/);
  assert.equal(admin.app().options.projectId, 'qa-5a-deletion-261204');
  assert.equal(env.EXPRESS_FIREBASE_LINK_PROJECT_ID, 'qa-5a-deletion-261204');
  assert.equal(env.ACCOUNT_DELETION_API_ENABLED, 'false');
  assert.equal(env.EXPRESS_FIREBASE_LINK_REVIEW_ENABLED, 'true');
  assert.equal(env.EXPRESS_FIREBASE_LINK_ADMIN_REVIEW_ENABLED, 'true');
  assert.equal(env.EXPRESS_FIREBASE_ORDER_REVIEW_ENABLED, 'false');
  const ids = env.EXPRESS_FIREBASE_LINK_INVITED_IDS.split(',');
  const reviewerId = env.EXPRESS_FIREBASE_LINK_REVIEWER_ID;
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.length === 2 && [...ids, reviewerId].every(id => /^[a-f0-9]{24}$/.test(id)) && !ids.includes(reviewerId));
  const firestore = admin.firestore();
  const cases = firestore.collection('expressFirebaseLinkCases');
  const records = await Promise.all(ids.map(id => cases.doc(id).get()));
  for (const [index, snapshot] of records.entries()) {
    const record = snapshot.data();
    assert.equal(record.expressUserId, ids[index]);
    assert.match(record.firebaseUid, /^qa-scoped-review-[bd]-[a-f0-9]+$/);
    const firebase = await admin.auth().getUser(record.firebaseUid);
    assert.equal(firebase.email, firebase.uid + '@example.invalid');
    assert.ok(record.status === 'pending_review' ||
      (record.status === 'approved' && record.decision?.reviewerId === reviewerId));
  }
  assert.equal(new Set(records.map(doc => doc.data().firebaseUid.split('-')[3])).size, 2);
  const password = env.QA_LINK_REVIEWER_PASSWORD;
  assert.ok(typeof password === 'string' && password.length >= 24);
  const reviewer = firestore.collection('expressFirebaseLinkReviewers').doc(reviewerId);
  if (!(await reviewer.get()).exists) {
    await reviewer.create({
      email: 'qa-scoped-reviewer@example.invalid', emailVerified: true, active: true,
      passwordHash: await bcrypt.hash(password, 10), version: 1, assignedUntil: Date.now() + 60 * 60_000,
    });
  }

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ ok: true, environment: '5a-decision-qa' }));
  app.post('/api/mobile/account/deletion', (_req, res) => res.status(503).json({ code: 'ACCOUNT_DELETION_API_DISABLED' }));
  app.post('/api/mobile/account/deletion/resume', (_req, res) => res.status(503).json({ code: 'ACCOUNT_DELETION_API_DISABLED' }));
  app.use('/api/express-firebase-link-review',
    (req, res, next) => req.get('Origin') === origin ? next() : res.sendStatus(403),
    cors({ origin, credentials: true, methods: ['GET', 'POST'], allowedHeaders: ['Content-Type'] }),
    cookieParser(), express.json({ limit: '12kb' }),
    createExpressFirebaseLinkReviewRouter({ protect: (_req, res) => res.sendStatus(401) }));
  app.listen(Number(env.PORT || 10000), '0.0.0.0');
}

module.exports = { startDecisionPreview };
