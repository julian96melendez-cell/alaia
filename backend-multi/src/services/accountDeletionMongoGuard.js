"use strict";
const { legacyOrderOwnershipStatus, reviewedLegacyOrdersExcluded } = require("./accountDeletionLegacyOrderGuard");

// Mongo `orders` has no verified schema/ownership contract. Its presence blocks
// every account, even if empty: do not guess fields or use the Orden model for it.
function createMongoOrderInventoryGuard({ getConnection, getOrderModel, getAccountReview, isConfirmedSynthetic = async () => false }) {
  return async function mongoOrderInventoryVerified(uid, phase) {
    let cursor;
    let verified = false;
    try {
      const connection = getConnection();
      const model = getOrderModel();
      if (connection?.readyState !== 1 || !connection.db || model?.db !== connection || model.collection?.name !== "ordens") return false;
      cursor = connection.db.listCollections({ name: "orders" }, {
        nameOnly: true, authorizedCollections: false, maxTimeMS: 5000,
      });
      const entries = await cursor.toArray();
      // Only an explicitly successful, complete empty result allows the existing
      // ordens ownership checks. Errors/invalid metadata never mean "no orders".
      if (Array.isArray(entries) && entries.length === 0) {
        const ownership = await legacyOrderOwnershipStatus(model);
        verified = ownership === "attributed" ||
          (ownership === "unattributed" && (
            await isConfirmedSynthetic(uid, phase) === true ||
            (getAccountReview && uid && await reviewedLegacyOrdersExcluded(connection.db, uid, getAccountReview))
          )) === true;
      }
    } catch { verified = false; }
    finally {
      if (cursor) {
        try { await cursor.close(); }
        catch { verified = false; }
      }
    }
    return verified;
  };
}
module.exports = { createMongoOrderInventoryGuard };
