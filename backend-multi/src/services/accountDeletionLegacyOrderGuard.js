"use strict";

// Read-only, global uncertainty check. A legacy Express owner or an email does
// not prove that a Firebase account is unrelated to an unattributed order.
function unattributedOrderFilter() {
  return { $or: [
    { $expr: { $ne: [{ $type: "$firebaseUserId" }, "string"] } },
    { firebaseUserId: { $regex: "^\\s*$" } },
  ] };
}
async function legacyOrderOwnershipVerified(model) {
  try {
    const query = model.exists(unattributedOrderFilter());
    if (!query || typeof query.maxTimeMS !== "function") return false;
    // Only the driver's explicit absence result permits progress.
    return await query.maxTimeMS(5000) === null;
  } catch { return false; }
}
module.exports = { legacyOrderOwnershipVerified, unattributedOrderFilter };
