"use strict";

const MAX_ATTEMPTS = 5;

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
  };
}

module.exports = { createExpressFirebaseLinkStore };
