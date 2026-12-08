"use strict";

const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const { test } = require("node:test");
const { MongoClient } = require("mongodb");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");
const { createAccountDeletionService } = require("../src/services/accountDeletionService");
const { createDeletionStore } = require("../src/services/accountDeletionStore");
const { createDeletionData } = require("../src/services/accountDeletionData");
const { createOrderWriteCoordinator } = require("../src/services/orderWriteCoordinator");

const enabled = process.env.FIVEA_DELETION_FIREBASE_QA === "true";

test("Firebase QA deletion and review through the Mongo writer exclusion", { skip: !enabled }, async t => {
  for (const name of ["FIREBASE_AUTH_EMULATOR_HOST", "FIRESTORE_EMULATOR_HOST"]) {
    assert.match(process.env[name] || "", /^127\.0\.0\.1:\d+$/);
  }
  const app = initializeApp({ projectId: "demo-5a-deletion-exclusion" }, randomUUID());
  const auth = getAuth(app);
  const firestore = getFirestore(app);
  const url = "mongodb://127.0.0.1:27017/qa_deletion_real_exclusion";
  const mongo = new MongoClient(url);
  const competitor = new MongoClient(url);
  const name = "coordinator_" + randomUUID().replaceAll("-", "");
  const reservations = mongo.db().collection(name);
  const writer = createOrderWriteCoordinator(() => competitor.db().collection(name));
  const coordinator = createOrderWriteCoordinator(() => reservations);
  const eligible = "qa-eligible-" + randomUUID();
  const review = "qa-review-" + randomUUID();
  const historicalOrder = firestore.collection("orders").doc(review);
  const profile = uid => firestore.collection("users").doc(uid);
  t.after(async () => {
    await Promise.allSettled([
      reservations.drop(), historicalOrder.delete(),
      ...[eligible, review].flatMap(uid => [
        auth.deleteUser(uid), profile(uid).delete(),
        firestore.collection("accountDeletions").doc(uid).delete(),
      ]),
    ]);
    await Promise.allSettled([mongo.close(), competitor.close(), firestore.terminate()]);
    await deleteApp(app);
  });

  for (const uid of [eligible, review]) {
    await auth.createUser({ uid, email: uid + "@example.invalid" });
    await profile(uid).set({ uid, role: "customer" });
  }
  await historicalOrder.set({ firebaseUserId: review });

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
        writerRejectedAtIdentityDeletion = true;
        return auth.deleteUser(uid);
      },
    },
    canRun: () => true,
    runExclusive: coordinator.runExclusive,
  });

  const eligibleReceipt = randomBytes(32).toString("hex");
  const heldWriterResult = await writer.runWriter("qa-admitted-checkout", () => service.request(eligible, eligibleReceipt));
  assert.equal(heldWriterResult.code, "FINANCIAL_COORDINATION_REVIEW");
  assert.ok((await profile(eligible).get()).exists);
  await auth.getUser(eligible);

  assert.deepEqual(await service.resume(eligibleReceipt), { status: "completed", code: "DELETION_COMPLETED" });
  assert.equal(writerRejectedAtIdentityDeletion, true);
  assert.equal((await profile(eligible).get()).exists, false);
  await assert.rejects(auth.getUser(eligible), { code: "auth/user-not-found" });
  assert.equal(await writer.runWriter("qa-checkout", () => "admitted"), "admitted");

  const reviewReceipt = randomBytes(32).toString("hex");
  assert.equal((await service.request(review, reviewReceipt)).code, "LEGAL_REVIEW_REQUIRED");
  assert.equal((await service.resume(reviewReceipt)).code, "LEGAL_REVIEW_REQUIRED");
  assert.ok((await profile(review).get()).exists);
  assert.ok((await historicalOrder.get()).exists);
  await auth.getUser(review);
  assert.equal((await reservations.findOne({ _id: "order-writes" })).exclusive, null);
});
