"use strict";
const { legacyOrderOwnershipVerified } = require("./accountDeletionLegacyOrderGuard");

// Mongo `orders` has no verified schema/ownership contract. Its presence blocks
// every account, even if empty: do not guess fields or use the Orden model for it.
function createMongoOrderInventoryGuard({ getConnection, getOrderModel }) {
  return async function mongoOrderInventoryVerified() {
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
      verified = Array.isArray(entries) && entries.length === 0 &&
        await legacyOrderOwnershipVerified(model);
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
