"use strict";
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
module.exports = { legacyOrderOwnershipVerified, legacyOrderOwnershipStatus, unattributedOrderFilter };
