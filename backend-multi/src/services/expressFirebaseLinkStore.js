"use strict";

const MAX_ATTEMPTS = 5;
const MAX_REVIEW_CASES = 50;
const EXPRESS_ID = /^[a-f0-9]{24}$/;
const safeUid = uid => typeof uid === "string" && /^[^\s\/\x00-\x1f\x7f]{1,128}$/.test(uid);

function createExpressFirebaseLinkStore(db, now = Date.now) {
  const challenges = db.collection("expressFirebaseLinkChallenges");
  const cases = db.collection("expressFirebaseLinkCases");
  function current(snapshot, binding, expressUserId, time) {
    const record = snapshot.data();
    if (!snapshot.exists || !record || record.browserBinding !== binding ||
        record.expressUserId !== expressUserId || !Number.isSafeInteger(record.expiresAt) ||
        time >= record.expiresAt) throw Error("INVALID_LINK_REQUEST");
    return record;
  }
  return {
    async create(record) {
      await challenges.doc(record.challengeDigest).create({
        ...record, attempts: 0, expiresAtTimestamp: new Date(record.expiresAt),
      });
    },
    async read(challengeDigest) {
      const snap = await challenges.doc(challengeDigest).get();
      return snap.exists ? snap.data() : null;
    },
    async reserveAttempt(challengeDigest, binding, expressUserId) {
      const ref = challenges.doc(challengeDigest);
      await db.runTransaction(async tx => {
        const record = current(await tx.get(ref), binding, expressUserId, now());
        if (!Number.isSafeInteger(record.attempts) || record.attempts >= MAX_ATTEMPTS) throw Error("INVALID_LINK_REQUEST");
        tx.update(ref, { attempts: record.attempts + 1 });
      });
    },
    async consumeAndRecord(evidence) {
      const challenge = challenges.doc(evidence.challengeDigest);
      const review = cases.doc(evidence.expressUserId);
      return db.runTransaction(async tx => {
        const initial = await tx.get(challenge);
        const existing = await tx.get(review);
        const time = now();
        const record = current(initial, evidence.browserBinding, evidence.expressUserId, time);
        if (!Number.isSafeInteger(record.attempts) || record.attempts < 1 ||
            evidence.checkedAt < record.createdAt || evidence.checkedAt > time) throw Error("INVALID_LINK_REQUEST");
        if (existing.exists) {
          const saved = existing.data();
          if (saved.firebaseUid !== evidence.firebaseUid || saved.status !== "pending_review") throw Error("LINK_REVIEW_CONFLICT");
        } else {
          tx.create(review, {
            expressUserId: evidence.expressUserId,
            firebaseUid: evidence.firebaseUid,
            checkedAt: evidence.checkedAt,
            status: "pending_review",
          });
        }
        tx.delete(challenge);
        return { status: "pending_review" };
      });
    },
    async listPending() {
      const snapshot = await cases.where("status", "==", "pending_review").limit(MAX_REVIEW_CASES).get();
      return snapshot.docs.map(doc => {
        const value = doc.data();
        if (!EXPRESS_ID.test(doc.id) || value.expressUserId !== doc.id ||
            !safeUid(value.firebaseUid) || !Number.isSafeInteger(value.checkedAt) ||
            value.status !== "pending_review") throw Error("LINK_REVIEW_UNAVAILABLE");
        return { expressUserId: doc.id, firebaseUid: value.firebaseUid, checkedAt: value.checkedAt };
      }).sort((a, b) => a.checkedAt - b.checkedAt);
    },
    async decide({ expressUserId, firebaseUid, checkedAt, reviewerId, decision, reason }) {
      if (!EXPRESS_ID.test(expressUserId || "") || !EXPRESS_ID.test(reviewerId || "") ||
          expressUserId === reviewerId || !safeUid(firebaseUid) || !Number.isSafeInteger(checkedAt) ||
          !["approved", "rejected"].includes(decision) || typeof reason !== "string" ||
          reason.trim().length < 8 || reason.length > 500 || /[\x00-\x1f\x7f]/.test(reason)) {
        throw Error("INVALID_REVIEW_DECISION");
      }
      const ref = cases.doc(expressUserId);
      return db.runTransaction(async tx => {
        const snap = await tx.get(ref), data = snap.data();
        if (!snap.exists) throw Error("LINK_REVIEW_NOT_FOUND");
        if (data.status !== "pending_review" || data.expressUserId !== expressUserId ||
            data.firebaseUid !== firebaseUid || data.checkedAt !== checkedAt) throw Error("LINK_REVIEW_CONFLICT");
        tx.update(ref, {
          status: decision,
          decision: { reviewerId, reason: reason.trim(), decidedAt: now() },
        });
        return { status: decision };
      });
    },
  };
}

module.exports = { createExpressFirebaseLinkStore };
