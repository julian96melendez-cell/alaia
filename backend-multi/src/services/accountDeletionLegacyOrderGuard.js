"use strict";
const { createHash } = require("node:crypto");
const { BSON } = require("mongodb");

const MAX_REVIEWED_ORDERS = 128;
const MAX_RAW_ORDER_BYTES = 256 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const ORDER_ID = /^[a-f0-9]{24}$/;

const { excludeAttestedGuestTestOrders } = require("./accountDeletionGuestTestOrders");

// Read-only, global uncertainty check. A legacy Express owner or an email does
// not prove that a Firebase account is unrelated to an unattributed order.
function unattributedOrderFilter() {
  return { $or: [
    { $expr: { $ne: [{ $type: "$firebaseUserId" }, "string"] } },
    { firebaseUserId: { $regex: "^\\s*$" } },
  ] };
}
async function legacyOrderOwnershipStatus(model, guestTestOrders = process.env.ACCOUNT_DELETION_ATTESTED_GUEST_TEST_ORDERS) {
  try {
    const query = model.exists(excludeAttestedGuestTestOrders(unattributedOrderFilter(), guestTestOrders));
    if (!query || typeof query.maxTimeMS !== "function") return "unknown";
    // Only the driver's explicit absence result permits progress.
    const found = await query.maxTimeMS(5000);
    if (found === null) return "attributed";
    return found && found._id ? "unattributed" : "unknown";
  } catch { return "unknown"; }
}
async function legacyOrderOwnershipVerified(model) {
  return await legacyOrderOwnershipStatus(model) === "attributed";
}
// Only operators can supply this manifest. A request, receipt or email match
// cannot create an exclusion. Bind the review to the precise Auth account.
function createLegacyAccountReviewReader({ manifestJson, projectId, auth }) {
  let manifest;
  try { manifest = JSON.parse(manifestJson); } catch { return async () => null; }
  return async function getAccountReview(uid, database) {
    if (!projectId || manifest?.version !== 1 || manifest.firebaseProject !== projectId ||
        !database || manifest.mongoDatabase !== database ||
        !manifest.accounts || !Object.hasOwn(manifest.accounts, uid)) return null;
    const review = manifest.accounts[uid];
    const account = await auth.getUser(uid);
    if (account.uid !== uid || !account.metadata?.creationTime ||
        review?.createdAt !== new Date(account.metadata.creationTime).toISOString()) return null;
    return review?.excludedOrders;
  };
}

async function reviewedLegacyOrdersExcluded(db, uid, getAccountReview) {
  const exclusions = await getAccountReview(uid, db.databaseName);
  if (!Array.isArray(exclusions) || exclusions.length === 0 || exclusions.length > MAX_REVIEWED_ORDERS) return false;
  const reviewed = new Map();
  for (const order of exclusions) {
    if (typeof order?.orderId !== "string" || !ORDER_ID.test(order.orderId) ||
        typeof order.snapshotSha256 !== "string" || !SHA256.test(order.snapshotSha256) ||
        typeof order.evidenceSha256 !== "string" || !SHA256.test(order.evidenceSha256) ||
        reviewed.has(order.orderId)) return false;
    reviewed.set(order.orderId, order.snapshotSha256);
  }
  const cursor = db.collection("ordens").find(excludeAttestedGuestTestOrders(unattributedOrderFilter(), process.env.ACCOUNT_DELETION_ATTESTED_GUEST_TEST_ORDERS), {
    raw: true, maxTimeMS: 5000, limit: reviewed.size + 1,
  });
  try {
    for await (const raw of cursor) {
      if (!Buffer.isBuffer(raw) || raw.length > MAX_RAW_ORDER_BYTES) return false;
      const id = BSON.deserialize(raw)._id;
      if (!(id instanceof BSON.ObjectId)) return false;
      const orderId = id.toHexString();
      const digest = createHash("sha256").update(raw).digest("hex");
      if (reviewed.get(orderId) !== digest) return false;
      reviewed.delete(orderId);
    }
    return true;
  } finally {
    await cursor.close();
  }
}

module.exports = { createLegacyAccountReviewReader, reviewedLegacyOrdersExcluded, legacyOrderOwnershipVerified, legacyOrderOwnershipStatus, unattributedOrderFilter };
