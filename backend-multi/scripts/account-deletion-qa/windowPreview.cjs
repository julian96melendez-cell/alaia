"use strict";

const assert = require("node:assert/strict");
const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
const { MongoClient } = require("mongodb");
const admin = require("firebase-admin");
const { Firestore } = require("@google-cloud/firestore");
const { createAccountDeletionService } = require("../../src/services/accountDeletionService");
const { createDeletionData } = require("../../src/services/accountDeletionData");
const { createDeletionStore } = require("../../src/services/accountDeletionStore");
const { createMongoOrderInventoryGuard } = require("../../src/services/accountDeletionMongoGuard");
const { createAccountDeletionRouter } = require("../../src/routes/accountDeletionRoutes");
const { accountDeletionApiEnabled, accountDeletionAccess } = require("../../src/config/accountDeletionAccess");

const projectId = "qa-5a-deletion-261204";
const origin = "https://alaia-mknyluflz-julian96melendez-1821s-projects.vercel.app";
const mongoUri = "mongodb://127.0.0.1:27021/5a_account_deletion_qa";
const { afterInventory } = require("./lateOrderFixture.cjs");
const { createOrderWriteCoordinator } = require("../../src/services/orderWriteCoordinator");
const { verifyDraining, reviewWithCompetingWriters } = require("./coordinationFixture.cjs");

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
  let auth, store, firestore, uid;
  if (enabled) {
    assert.equal(process.env.ACCOUNT_DELETION_API_MODE, "synthetic");
    const expiresAt = process.env.ACCOUNT_DELETION_TEST_EXPIRES_AT;
    uid = process.env.ACCOUNT_DELETION_TEST_UIDS;
    assert.match(uid || "", /^qa-5a-launch-review-[a-f0-9]{12}$/);
    const remaining = Date.parse(expiresAt) - Date.now();
    assert.ok(remaining > 0 && remaining <= 20 * 60 * 1000);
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
    const profile = await firestore.collection("users").doc(uid).get();
    assert.ok(profile.exists && profile.get("uid") === uid && profile.get("role") === "customer");
    stage = "firebase-auth";
    const identity = await auth.getUser(uid);
    assert.equal(identity.email, uid + "@example.invalid");
    assert.equal(identity.emailVerified, true);
  }

  stage = "fixture";
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 8000 });
  let service;
  if (auth) {
    stage = "account-inventory";
    const orderModel = require("../../src/models/Orden");
    const guard = createMongoOrderInventoryGuard({
      getConnection: () => mongoose.connection,
      getOrderModel: () => orderModel,
    });
    const orders = mongoose.connection.db.collection("ordens");
    const legacyClient = await MongoClient.connect(mongoUri, { serverSelectionTimeoutMS: 8000 });
    const writer = createOrderWriteCoordinator(() => legacyClient.db().collection("orderWriteCoordination"));
    const exclusive = createOrderWriteCoordinator(() => mongoose.connection.db.collection("orderWriteCoordination"));
    await verifyDraining(writer, exclusive);
    assert.equal(await orders.countDocuments(), 0);
    assert.equal(await guard(uid), true);
    const data = createDeletionData({ db: firestore, auth, mongoOrderInventoryVerified: guard,
      hasMongoOrders: async account => Boolean(await orderModel.exists({ firebaseUserId: account })),
    });
    const legacyReview = afterInventory({ data, orders: legacyClient.db().collection("ordens"), uid, mongoUri });
    service = createAccountDeletionService({ auth, store,
      data: { ...data, reviewInventory: reviewWithCompetingWriters({ exclusive, writer, legacyReview }) },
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
        assert.ok(identity.uid === uid && identity.email === uid + "@example.invalid");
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
