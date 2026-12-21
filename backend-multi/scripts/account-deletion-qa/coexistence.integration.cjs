"use strict";

const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const { test } = require("node:test");
const { MongoClient } = require("mongodb");
const { initializeApp, deleteApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");
const { createAccountDeletionService } = require("../../src/services/accountDeletionService");
const { createDeletionStore } = require("../../src/services/accountDeletionStore");
const { createDeletionData } = require("../../src/services/accountDeletionData");
const { createOrderWriteCoordinator } = require("../../src/services/orderWriteCoordinator");

const express = require("express");
const { createAccountDeletionRouter, accountDeletionAccess, accountDeletionApiEnabled } = require("../../src/routes/accountDeletionRoutes");
const { createProductionAssistantSupportRouter } = require("../../src/routes/assistantSupportProduction");
const origin = process.env.SUPPORT_COEXISTENCE_MONGO_URI;
const enabled = process.env.FIVEA_SUPPORT_COEXISTENCE_QA === "true";
const project = "qa-5a-deletion-261204";

test("Firebase QA deletion, support reception and private inbox through Mongo writer exclusion", { skip: !enabled }, async t => {
  assert.equal(process.env.RENDER_SERVICE_ID, "srv-dc9pu0uk1f9s73fo8m60");
  assert.equal(process.env.ACCOUNT_DELETION_API_ENABLED, "false");
  assert.equal(process.env.QA_FIREBASE_PROJECT, project);
  assert.equal(process.env.ALAIA_FINANCIAL_OPERATIONS_ENABLED, "false");
  assert.ok(!process.env.FIREBASE_AUTH_EMULATOR_HOST && !process.env.FIRESTORE_EMULATOR_HOST);
  const credential = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "{}");
  assert.equal(credential.project_id, project);
  assert.ok(process.env.QA_FIREBASE_WEB_API_KEY);
  const app = initializeApp({ projectId: project, credential: cert(credential) }, randomUUID());
  const auth = getAuth(app);
  const firestore = getFirestore(app);
  assert.match(origin, /^mongodb:\/\/127\.0\.0\.1:\d+$/);
  const password = randomBytes(24).toString("hex");
  const bootstrap = new MongoClient(origin);
  try {
    await bootstrap.db("admin").command({ createUser: "qa_bootstrap", pwd: password, roles: [{ role: "root", db: "admin" }] });
  } finally {
    await bootstrap.close();
  }
  const options = { authSource: "admin", auth: { username: "qa_bootstrap", password } };
  const mongo = new MongoClient(origin + "/qa_coexist_orders", options);
  const competitor = new MongoClient(origin + "/qa_coexist_orders", options);
  const supportDb = mongo.db("5a_support_cases");
  const cases = supportDb.collection("support_cases");
  const grants = supportDb.collection("support_grants");
  async function scoped(name, permissions) {
    const pwd = randomBytes(24).toString("hex");
    await supportDb.command({ createRole: name, roles: [], privileges: permissions.map(([collection, actions]) => ({
      resource: { db: supportDb.databaseName, collection }, actions,
    })) });
    await supportDb.command({ createUser: name, pwd, roles: [name] });
    const client = new MongoClient(origin, { authSource: supportDb.databaseName, auth: { username: name, password: pwd } });
    t.after(() => client.close());
    return client;
  }
  const receiver = await scoped("receiver", [["support_cases", ["find", "insert", "update"]]]);
  const reviewer = await scoped("reviewer", [["support_cases", ["find", "update"]], ["support_grants", ["find"]], ["support_audit", ["insert"]]]);
  for (const client of [receiver, reviewer]) {
    await assert.rejects(client.db("qa_coexist_orders").collection("orders").insertOne({ test: true }), { code: 13 });
  }
  await assert.rejects(receiver.db(supportDb.databaseName).collection("support_grants").findOne(), { code: 13 });
  await assert.rejects(reviewer.db(supportDb.databaseName).collection("support_grants").updateOne({}, { $set: { role: "owner" } }), { code: 13 });
  const name = "coordinator_" + randomUUID().replaceAll("-", "");
  const reservations = mongo.db().collection(name);
  const writer = createOrderWriteCoordinator(() => competitor.db().collection(name));
  const coordinator = createOrderWriteCoordinator(() => reservations);
  const eligible = "qa-5a-launch-eligible-" + randomUUID();
  const review = "qa-5a-launch-review-" + randomUUID();
  const owner = "qa-owner-" + randomUUID();
  const delegate = "qa-delegate-" + randomUUID();
  const historicalOrder = firestore.collection("orders").doc(review);
  const profile = uid => firestore.collection("users").doc(uid);
  const created = new Set();
  let orderCreated = false;
  t.after(async () => {
    try {
      if (orderCreated) {
        await historicalOrder.delete();
        assert.equal((await historicalOrder.get()).exists, false);
      }
      for (const uid of created) {
        await auth.deleteUser(uid).catch(error => {
          if (error.code !== "auth/user-not-found") throw error;
        });
        await assert.rejects(auth.getUser(uid), { code: "auth/user-not-found" });
        for (const ref of [profile(uid), firestore.collection("accountDeletions").doc(uid)]) {
          await ref.delete();
          assert.equal((await ref.get()).exists, false);
        }
      }
    } finally {
      await Promise.allSettled([mongo.close(), competitor.close(), firestore.terminate()]);
      await deleteApp(app);
    }
  });

  const tokens = {};
  for (const uid of [eligible, review, owner, delegate]) {
    await assert.rejects(auth.getUser(uid), { code: "auth/user-not-found" });
    assert.equal((await profile(uid).get()).exists, false);
    assert.equal((await firestore.collection("accountDeletions").doc(uid).get()).exists, false);
    await auth.createUser({ uid, email: uid + "@example.invalid", password, emailVerified: true });
    created.add(uid);
    const response = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" +
      encodeURIComponent(process.env.QA_FIREBASE_WEB_API_KEY), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: uid + "@example.invalid", password, returnSecureToken: true }),
    });
    assert.equal(response.status, 200);
    tokens[uid] = (await response.json()).idToken;
    await profile(uid).set({ uid, role: "customer" });
  }
  assert.equal((await historicalOrder.get()).exists, false);
  await historicalOrder.create({ firebaseUserId: review });
  orderCreated = true;

  await grants.insertMany([owner, delegate].map(uid => ({
    _id: uid, role: uid === owner ? "owner" : "delegate", supportScope: "public",
    expiresAt: new Date(Date.now() + 86400000), revokedAt: null,
  })));
  const env = {
    NODE_ENV: "production", ACCOUNT_DELETION_API_ENABLED: "true",
    ACCOUNT_DELETION_API_MODE: "synthetic", ACCOUNT_DELETION_TEST_UIDS: [eligible, review].join(","),
    ACCOUNT_DELETION_TEST_EXPIRES_AT: new Date(Date.now() + 300000).toISOString(),
    ASSISTANT_SUPPORT_ALLOW_WITH_ACCOUNT_DELETION: "true",
    ACCOUNT_DELETION_ORDER_WRITERS_COORDINATED: "true", ALAIA_FINANCIAL_OPERATIONS_ENABLED: "false",
    ASSISTANT_SUPPORT_PHASE: "public", ASSISTANT_SUPPORT_INTAKE: "true", ASSISTANT_SUPPORT_INBOX: "true",
    ASSISTANT_SUPPORT_ATLAS_HOST: "cluster.example.invalid",
    ASSISTANT_SUPPORT_RECEIVER_URI: "mongodb+srv://receiver:fake@cluster.example.invalid/5a_support_cases",
    ASSISTANT_SUPPORT_REVIEWER_URI: "mongodb+srv://reviewer:fake@cluster.example.invalid/5a_support_cases",
    ASSISTANT_SUPPORT_FIREBASE_CREDENTIAL_JSON: '{"project_id":"shiboapp-7ec65"}',
  };
  const http = express();
  http.use(express.json());
  http.use("/support", createProductionAssistantSupportRouter({
    env,
    createAuth: () => ({
      app: { options: { projectId: "shiboapp-7ec65" } },
      async verifyIdToken(token, revoke) {
        assert.equal(revoke, true);
        const identity = await auth.verifyIdToken(token, revoke);
        assert.equal(identity.aud, project);
        // Translate only verified QA identities for the production adapter contract.
        return { ...identity, aud: "shiboapp-7ec65" };
      },
    }),
    createClient: uri => new URL(uri).username === "receiver" ? receiver : reviewer,
  }));
  http.use("/account", createAccountDeletionRouter({
    getAuth: () => auth, getService: () => service,
    isEnabled: () => accountDeletionApiEnabled(env),
    getAccess: () => accountDeletionAccess(env),
  }));
  const server = await new Promise(resolve => { const listener = http.listen(0, "127.0.0.1", () => resolve(listener)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  function call(uid, method, path, body) {
    return fetch("http://127.0.0.1:" + server.address().port + "/support" + path, {
      method, headers: { Authorization: "Bearer " + tokens[uid], "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  const first = await call(eligible, "POST", "", { category: "privacy_request" });
  assert.equal(first.status, 202);
  const reference = (await first.json()).reference;
  assert.equal((await call(eligible, "GET", "/inbox")).status, 403);
  let writerRejectedAtIdentityDeletion = false;
  const service = createAccountDeletionService({
    store: createDeletionStore(firestore),
    data: createDeletionData({ db: firestore, auth, hasMongoOrders: async () => false,
      mongoOrderInventoryVerified: async () => true }),
    auth: {
      revokeRefreshTokens: uid => auth.revokeRefreshTokens(uid),
      async deleteUser(uid) {
        assert.ok((await reservations.findOne({ _id: "order-writes" })).exclusive.owner);
        await assert.rejects(writer.runWriter("qa-checkout", () => assert.fail("Writer admitted")), {
          code: "ORDER_WRITES_UNAVAILABLE",
        });
        const inbox = await call(owner, "GET", "/inbox");
        assert.equal(inbox.status, 200);
        assert.deepEqual((await inbox.json()).cases.map(row => row.reference), [reference]);
        writerRejectedAtIdentityDeletion = true;
        return auth.deleteUser(uid);
      },
    },
    canRun: () => true,
    runExclusive: coordinator.runExclusive,
  });

  async function deletion(uid, path, body) {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/account" + path, {
      method: "POST", headers: { Authorization: "Bearer " + tokens[uid], "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const eligibleReceipt = randomBytes(32).toString("hex");
  const outside = await deletion(owner, "/deletion", { confirmation: true, receipt: randomBytes(32).toString("hex") });
  assert.equal(outside.status, 403);
  const heldWriter = await writer.runWriter("qa-admitted-checkout", () =>
    deletion(eligible, "/deletion", { confirmation: true, receipt: eligibleReceipt }));
  assert.equal(heldWriter.status, 202);
  const heldWriterResult = heldWriter.body;
  assert.equal(heldWriterResult.code, "FINANCIAL_COORDINATION_REVIEW");
  assert.ok((await profile(eligible).get()).exists);
  await auth.getUser(eligible);

  assert.deepEqual(await deletion(eligible, "/deletion/resume", { receipt: eligibleReceipt }),
    { status: 200, body: { ok: true, status: "completed", code: "DELETION_COMPLETED" } });
  assert.equal(writerRejectedAtIdentityDeletion, true);
  assert.equal((await profile(eligible).get()).exists, false);
  await assert.rejects(auth.getUser(eligible), { code: "auth/user-not-found" });
  assert.equal((await call(eligible, "POST", "", { category: "privacy_request" })).status, 401);
  assert.equal(await cases.countDocuments({ reference }), 1);
  assert.equal(await writer.runWriter("qa-checkout", () => "admitted"), "admitted");

  const reviewReceipt = randomBytes(32).toString("hex");
  const request = await deletion(review, "/deletion", { confirmation: true, receipt: reviewReceipt });
  assert.equal(request.status, 202);
  assert.equal(request.body.code, "LEGAL_REVIEW_REQUIRED");
  const resumed = await deletion(review, "/deletion/resume", { receipt: reviewReceipt });
  assert.equal(resumed.status, 202);
  assert.equal(resumed.body.code, "LEGAL_REVIEW_REQUIRED");
  assert.ok((await profile(review).get()).exists);
  assert.ok((await historicalOrder.get()).exists);
  await auth.getUser(review);
  assert.equal((await reservations.findOne({ _id: "order-writes" })).exclusive, null);
  const pending = await call(review, "POST", "", { category: "deletion_review" });
  assert.equal(pending.status, 202);
  const pendingReference = (await pending.json()).reference;
  const retry = await call(review, "POST", "", { category: "deletion_review" });
  assert.equal((await retry.json()).reference, pendingReference);
  assert.equal(await cases.countDocuments({ reference: pendingReference }), 1);
  assert.equal((await call(review, "GET", "/inbox")).status, 403);
  assert.equal((await call(owner, "PATCH", "/inbox/" + pendingReference, { action: "assign", assignedTo: delegate })).status, 200);
  const delegated = await call(delegate, "GET", "/inbox");
  assert.equal(delegated.status, 200);
  assert.deepEqual((await delegated.json()).cases.map(row => row.reference), [pendingReference]);
  assert.equal((await call(delegate, "PATCH", "/inbox/" + pendingReference, { action: "acknowledge", reason: "received" })).status, 200);
  assert.equal((await cases.findOne({ reference: pendingReference })).history[1].action, "acknowledge");
  env.ASSISTANT_SUPPORT_ALLOW_WITH_ACCOUNT_DELETION = "false";
  assert.equal((await call(owner, "GET", "/inbox")).status, 503);
  assert.equal((await call(review, "POST", "", { category: "deletion_review" })).status, 503);
  const stillActive = await deletion(review, "/deletion/resume", { receipt: reviewReceipt });
  assert.equal(stillActive.status, 202);
  env.ACCOUNT_DELETION_API_ENABLED = "false";
  assert.equal((await call(owner, "GET", "/inbox")).status, 200);
  assert.equal((await deletion(review, "/deletion", { confirmation: true, receipt: reviewReceipt })).status, 503);
  assert.equal((await deletion(review, "/deletion/resume", { receipt: reviewReceipt })).status, 503);
});
