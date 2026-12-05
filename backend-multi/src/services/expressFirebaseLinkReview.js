"use strict";

const { createHash, randomBytes } = require("node:crypto");
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const EXPRESS_ID = /^[a-f0-9]{24}$/;
const HEX_DIGEST = /^[a-f0-9]{64}$/;
const digest = value => createHash("sha256").update(value).digest("hex");

function validUid(uid) {
  return typeof uid === "string" && uid.length > 0 && uid.length <= 128 &&
    uid === uid.trim() && !/[\/\x00-\x1f\x7f]/.test(uid);
}

// Verifiers must authenticate server-side and return challenge-bound proof.
// The store owns the atomic consume-and-record transaction. No route mounts
// this coordinator and nothing here changes an order or links an account.
function createExpressFirebaseLinkReview({
  store, verifyExpress, verifyFirebase, now = Date.now,
  random = () => randomBytes(32).toString("hex"),
}) {
  function verifyBoundProof(proof, record, key, time) {
    return proof?.challengeDigest === record.challengeDigest &&
      proof?.browserBinding === record.browserBinding &&
      Number.isSafeInteger(proof.authenticatedAtMs) &&
      proof.authenticatedAtMs >= record.createdAt &&
      proof.authenticatedAtMs <= time &&
      (key === "expressUserId" ? EXPRESS_ID.test(proof[key] || "") : validUid(proof[key]));
  }

  return {
    async start({ browserBinding, expressUserId }) {
      if (typeof browserBinding !== "string" || !HEX_DIGEST.test(browserBinding) ||
          typeof expressUserId !== "string" || !EXPRESS_ID.test(expressUserId)) throw Error("INVALID_LINK_REQUEST");
      const challenge = random();
      if (!HEX_DIGEST.test(challenge)) throw Error("INVALID_LINK_CHALLENGE");
      const createdAt = now();
      await store.create({
        challengeDigest: digest(challenge), browserBinding, expressUserId,
        createdAt, expiresAt: createdAt + CHALLENGE_TTL_MS,
      });
      return challenge;
    },
    async submit({ challenge, browserBinding, expressProof, firebaseProof }) {
      if (typeof challenge !== "string" || !HEX_DIGEST.test(challenge) ||
          typeof browserBinding !== "string" || !HEX_DIGEST.test(browserBinding)) throw Error("INVALID_LINK_REQUEST");
      const challengeDigest = digest(challenge);
      const record = await store.read(challengeDigest);
      if (!record || record.challengeDigest !== challengeDigest ||
          record.browserBinding !== browserBinding || now() >= record.expiresAt) throw Error("INVALID_LINK_REQUEST");
      const binding = { challengeDigest, browserBinding };
      const [express, firebase] = await Promise.all([
        verifyExpress(expressProof, binding), verifyFirebase(firebaseProof, binding),
      ]);
      const time = now();
      if (time >= record.expiresAt || !verifyBoundProof(express, record, "expressUserId", time) ||
          express.expressUserId !== record.expressUserId || !verifyBoundProof(firebase, record, "firebaseUid", time)) {
        throw Error("INVALID_LINK_REQUEST");
      }
      return store.consumeAndRecord({
        challengeDigest, browserBinding, expressUserId: express.expressUserId,
        firebaseUid: firebase.firebaseUid, checkedAt: time, status: "pending_review",
      });
    },
  };
}

module.exports = { createExpressFirebaseLinkReview };
