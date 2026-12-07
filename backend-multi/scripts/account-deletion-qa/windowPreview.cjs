"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
const admin = require("firebase-admin");
const { BSON } = require("mongodb");
const { Firestore } = require("@google-cloud/firestore");
const { createAccountDeletionService } = require("../../src/services/accountDeletionService");
const { createDeletionData } = require("../../src/services/accountDeletionData");
const { createDeletionStore } = require("../../src/services/accountDeletionStore");
const { createMongoOrderInventoryGuard } = require("../../src/services/accountDeletionMongoGuard");
const { createLegacyAccountReviewReader } = require("../../src/services/accountDeletionLegacyOrderGuard");
const { createAccountDeletionRouter } = require("../../src/routes/accountDeletionRoutes");
const { accountDeletionApiEnabled, accountDeletionAccess } = require("../../src/config/accountDeletionAccess");

const projectId = "qa-5a-deletion-261204";
const origin = "https://alaia-mknyluflz-julian96melendez-1821s-projects.vercel.app";
const expiresAt = "2026-12-07T07:00:00.000Z";
const uids = new Set(["qa-5a-launch-eligible-a1728ceefecd", "qa-5a-launch-review-a1728ceefecd"]);
const mongoUri = "mongodb://127.0.0.1:27021/5a_account_deletion_qa";
const fixture = name => readFileSync(join(__dirname, name));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

let stage = "isolation";

async function start() {
  assert.equal(process.env.RENDER_SERVICE_ID, "srv-dc9pu0uk1f9s73fo8m60");
  assert.equal(process.env.QA_FIREBASE_PROJECT, projectId);
  assert.equal(process.env.QA_PREVIEW_ORIGIN, origin);
  assert.equal(process.env.MONGO_URI, mongoUri);
  assert.equal(process.env.ALAIA_FINANCIAL_OPERATIONS_ENABLED, "false");
  assert.equal(process.env.ACCOUNT_DELETION_TEST_FIXTURE_UID || "", "");
  assert.equal(process.env.ACCOUNT_DELETION_TEST_FIXTURE_CREATED_AT_MS || "", "");
  assert.equal(process.env.ACCOUNT_DELETION_ATTESTED_GUEST_TEST_ORDERS || "", "");
  assert.ok(!process.env.FIRESTORE_EMULATOR_HOST && !process.env.FIREBASE_AUTH_EMULATOR_HOST);

  const enabled = accountDeletionApiEnabled();
  let auth, store, firestore;
  if (enabled) {
    assert.equal(process.env.ACCOUNT_DELETION_API_MODE, "synthetic");
    assert.equal(process.env.ACCOUNT_DELETION_TEST_EXPIRES_AT, expiresAt);
    assert.deepEqual(new Set(process.env.ACCOUNT_DELETION_TEST_UIDS.split(",")), uids);
    const remaining = Date.parse(expiresAt) - Date.now();
    assert.ok(remaining > 0 && remaining <= 30 * 60 * 1000);
    const ttl = Date.parse(process.env.QA_FIREBASE_ACCESS_EXPIRES_AT);
    const token = process.env.QA_FIREBASE_ACCESS_TOKEN;
    assert.ok(token && ttl >= Date.parse(expiresAt));
    admin.initializeApp({ projectId, credential: { async getAccessToken() {
      const expires = Math.floor((ttl - Date.now()) / 1000);
      assert.ok(expires > 0);
      return { access_token: token, expires_in: expires };
    } } });
    auth = admin.auth();
    stage = "firestore-auth";
    // The Firebase Admin Firestore factory accepts only ADC or a certificate.
    // Keep the QA token scoped by giving the Firestore transport explicit headers.
    const firestoreAuth = {
      universeDomain: "googleapis.com",
      async getProjectId() { return projectId; },
      async getUniverseDomain() { return "googleapis.com"; },
      async getRequestHeaders() {
        assert.ok(Date.now() < ttl);
        return { Authorization: "Bearer " + token };
      },
    };
    firestore = new Firestore({ projectId, auth: firestoreAuth, preferRest: true });
    store = createDeletionStore(firestore);
    assert.ok((await firestore.collection("users").doc([...uids][0]).get()).exists);
    stage = "firebase-auth";
    const statuses = await Promise.all([...uids].map(uid => auth.getUser(uid)));
    assert.ok(statuses.every(identity => identity.email === identity.uid + "@example.invalid" && identity.emailVerified));
  }

  stage = "fixture";
  const manifest = fixture("window-review.json");
  const review = JSON.parse(manifest);
  const order = BSON.EJSON.parse(fixture("window-order.ejson").toString("utf8"));
  const [eligible] = uids;
  const proof = review.accounts[eligible].excludedOrders[0];
  assert.equal(proof.orderId, order._id.toHexString());
  assert.equal(proof.evidenceSha256, sha256(fixture("window-evidence.json")));
  process.env.ACCOUNT_DELETION_LEGACY_ACCOUNT_REVIEWS = manifest.toString("utf8");
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 8000 });
  const orders = mongoose.connection.db.collection("ordens");
  await orders.insertOne(order);
  const actual = await orders.findOne({ _id: order._id }, { raw: true });
  assert.equal(sha256(actual), proof.snapshotSha256);
  let service;
  if (auth) {
    stage = "account-inventory";
    const orderModel = require("../../src/models/Orden");
    const guard = createMongoOrderInventoryGuard({
      getConnection: () => mongoose.connection,
      getOrderModel: () => orderModel,
      getAccountReview: createLegacyAccountReviewReader({
        manifestJson: manifest.toString("utf8"), projectId, auth,
      }),
    });
    assert.equal(await guard(eligible), true);
    assert.equal(await guard([...uids][1]), false);
    service = createAccountDeletionService({ auth, store,
      data: createDeletionData({ db: firestore, auth, mongoOrderInventoryVerified: guard,
        hasMongoOrders: async uid => Boolean(await orderModel.exists({ firebaseUserId: uid })),
      }),
      canRun: () => Boolean(accountDeletionAccess()),
    });
  }

  const app = express();
  app.disable("x-powered-by");
  app.get("/healthz", (_req, res) => res.json({ ok: true, environment: "5a-deletion-qa", apiEnabled: enabled && Boolean(accountDeletionAccess()) }));
  app.use("/api/mobile/account",
    (req, res, next) => req.get("Origin") === origin ? next() : res.sendStatus(403),
    cors({ origin, methods: ["POST"], allowedHeaders: ["Authorization", "Content-Type"] }),
    express.json({ limit: "4kb" }),
    createAccountDeletionRouter({ getService: () => service, getAuth: () => ({
      async verifyIdToken(token, checkRevoked) {
        assert.ok(auth);
        const identity = await auth.verifyIdToken(token, checkRevoked);
        assert.ok(uids.has(identity.uid) && identity.email === identity.uid + "@example.invalid");
        return identity;
      },
    }) }));
  app.listen(Number(process.env.PORT || 10000), "0.0.0.0");
}

start().catch(error => {
  console.error("QA window startup failed:", stage, error.code || error.name);
  process.exitCode = 1;
  void mongoose.disconnect();
});
