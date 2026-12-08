"use strict";
const crypto = require("node:crypto");
const { publicState } = require("./accountDeletionStore");
const validReceipt = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const digest = value => crypto.createHash("sha256").update(value).digest("hex");
function createAccountDeletionService({
  store, data, auth, canRun, runExclusive, now = Date.now,
}) {
  async function advance(uid, automatic, hasOrderWriteExclusion = () => false) {
    const owner = crypto.randomUUID(), job = await store.claim(uid, owner, now(), { automatic });
    if (!job) return publicState(await store.get(uid));
    let stage = job.status;
    const finish = async (status, code) => {
      await store.checkpoint(uid, owner, status, code, now());
      return publicState(await store.get(uid));
    };
    try {
      // Pending financial coordination is deliberately not improvised. This
      // feature remains usable with finance OFF; enabling finance needs review.
      if (!canRun()) return await finish(stage, "FINANCIAL_COORDINATION_REVIEW");
      // An inventory read cannot fence an external MongoDB or Firestore writer.
      // Require exclusion that covers the whole purge and Auth deletion.
      if (hasOrderWriteExclusion() !== true) {
        const code = await data.reviewInventory(uid, { identityPending: stage === "identity_pending" });
        return await finish("review_required", code || "FINANCIAL_COORDINATION_REVIEW");
      }
      if (stage !== "identity_pending") {
        const result = await data.purge(uid, { owner, now });
        if (result.review) return await finish("review_required", result.review);
        if (!result.done) return await finish("cleaning", "DELETION_PENDING");
        // Durable boundary before the irreversible Auth operation.
        await store.checkpoint(uid, owner, "identity_pending", "DELETION_PENDING", now());
        return await advance(uid, automatic, hasOrderWriteExclusion);
      }
      const review = await data.review(uid, { identityPending: true });
      if (review) return await finish("review_required", review);
      if (!canRun()) return await finish(stage, "FINANCIAL_COORDINATION_REVIEW");
      // A slow inventory must not let an expired worker delete an identity.
      await store.renewIdentityLease(uid, owner, now());
      try { await auth.revokeRefreshTokens(uid); }
      catch (e) { if (e.code !== "auth/user-not-found") throw e; }
      const lateReview = await data.review(uid, { identityPending: true });
      if (lateReview) return await finish("review_required", lateReview);
      await store.renewIdentityLease(uid, owner, now());
      if (!canRun() || hasOrderWriteExclusion() !== true) {
        return await finish("review_required", "FINANCIAL_COORDINATION_REVIEW");
      }
      try { await auth.deleteUser(uid); }
      catch (e) { if (e.code !== "auth/user-not-found") throw e; }
      return await finish("completed", "DELETION_COMPLETED");
    } catch {
      // Persist a retryable state; never expose SDK messages or assume success.
      try { return await finish(stage, "DELETION_RETRY_REQUIRED"); }
      catch { return { status: "pending", code: "DELETION_RETRY_REQUIRED" }; }
    }
  }
  async function execute(uid, automatic = false) {
    if (!runExclusive || !canRun()) return advance(uid, automatic);
    try {
      const exclusion = await runExclusive(held => advance(uid, automatic, held));
      if (exclusion.acquired) return exclusion.result;
      return advance(uid, automatic);
    } catch {
      // An ambiguous release must never cause the destructive phase to run again.
      try { return publicState(await store.get(uid)); }
      catch { return { status: "pending", code: "DELETION_RETRY_REQUIRED" }; }
    }
  }
  return {
    // Trusted in-process executor only. Never mounted as an HTTP endpoint.
    async processPending() {
      const summary = { scanned: 0, completed: 0, pending: 0, errors: 0, paused: false };
      if (!canRun()) return { ...summary, paused: true };
      for (const stage of ["requested", "cleaning", "identity_pending"]) {
        const candidates = await store.nextCandidates(stage);
        for (const uid of candidates) {
          if (!canRun()) return { ...summary, paused: true };
          summary.scanned++;
          try {
            const state = await execute(uid, true);
            summary[state.status === "completed" ? "completed" : "pending"]++;
          } catch { summary.errors++; }
        }
      }
      return summary;
    },
    async request(uid, receipt) {
      if (!validReceipt(receipt)) throw Error("Invalid receipt");
      await store.request(uid, digest(receipt), now());
      return execute(uid);
    },
    async resume(receipt, allowed = () => true) {
      if (!validReceipt(receipt)) return null;
      const job = await store.findReceipt(digest(receipt));
      if (!job || !allowed(job.uid)) return null;
      return execute(job.uid);
    },
  };
}
let instance;
function getAccountDeletionService() {
  if (!instance) {
    const { admin, firestore } = require("../config/firebaseAdmin");
    const { createDeletionStore } = require("./accountDeletionStore");
    const { createDeletionData } = require("./accountDeletionData");
    const { financialOperationsEnabled } = require("../config/financialOperations");
    const auth = admin.auth();
    const firebaseOptions = admin.app().options;
    const { createLegacyAccountReviewReader } = require("./accountDeletionLegacyOrderGuard");
    const { createSyntheticFixtureVerifier } = require("./accountDeletionSyntheticFixture");
    // The deployment must establish that every order writer, including
    // external writers, honors this coordinator before enabling the gate.
    const runExclusive = process.env.ACCOUNT_DELETION_ORDER_WRITERS_COORDINATED === "true"
      ? require("./orderWriteCoordinator").orderWriteCoordinator.runExclusive
      : undefined;
    instance = createAccountDeletionService({ runExclusive, store: createDeletionStore(firestore), auth,
      data: createDeletionData({ db: firestore, auth,
        mongoOrderInventoryVerified: require("./accountDeletionMongoGuard").createMongoOrderInventoryGuard({
          getConnection: () => require("mongoose").connection,
          getOrderModel: () => require("../models/Orden"),
          getAccountReview: createLegacyAccountReviewReader({
            manifestJson: process.env.ACCOUNT_DELETION_LEGACY_ACCOUNT_REVIEWS,
            projectId: firebaseOptions.projectId || firebaseOptions.credential?.projectId,
            auth,
          }),
          isConfirmedSynthetic: createSyntheticFixtureVerifier(auth),
        }),
        hasMongoOrders: async uid => Boolean(await require("../models/Orden").exists({ firebaseUserId: uid })),
      }), canRun: () => !financialOperationsEnabled() });
  }
  return instance;
}
async function accountDeletionBlocked(uid) {
  const { firestore } = require("../config/firebaseAdmin");
  return (await firestore.collection("accountDeletions").doc(uid).get()).exists;
}
module.exports = { createAccountDeletionService, getAccountDeletionService, accountDeletionBlocked, validReceipt };
