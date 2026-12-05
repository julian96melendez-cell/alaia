"use strict";

const COUNT = 7;
const PAYMENT_COUNT = 2;
const ORDER_ID = /^[a-f0-9]{24}$/;
const TEST_SESSION = /^cs_test_[A-Za-z0-9]{1,155}$/;
const PAYMENT_INTENT = /^pi_[A-Za-z0-9]{1,120}$/;

function parseGuestTestOrders(raw) {
  if (typeof raw !== "string" || raw.length > 4096) return [];
  let records;
  try { records = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(records) || records.length !== COUNT) return [];

  const orderIds = new Set(), sessionIds = new Set(), paymentIds = new Set();
  for (const record of records) {
    if (!record || Object.keys(record).sort().join(",") !== "orderId,paymentIntentId,sessionId") return [];
    const { orderId, sessionId, paymentIntentId } = record;
    if (typeof orderId !== "string" || !ORDER_ID.test(orderId) ||
        typeof sessionId !== "string" || !TEST_SESSION.test(sessionId) ||
        (paymentIntentId !== null && (typeof paymentIntentId !== "string" || !PAYMENT_INTENT.test(paymentIntentId)))) return [];
    if (orderIds.has(orderId) || sessionIds.has(sessionId) ||
        (paymentIntentId && paymentIds.has(paymentIntentId))) return [];
    orderIds.add(orderId);
    sessionIds.add(sessionId);
    if (paymentIntentId) paymentIds.add(paymentIntentId);
  }
  return paymentIds.size === PAYMENT_COUNT ? records : [];
}

const fieldType = field => ({ $type: "$" + field });
const absentOrNull = field => ({ $in: [fieldType(field), ["missing", "null"]] });
const exactString = (field, value) => ({
  $and: [{ $eq: [fieldType(field), "string"] }, { $eq: ["$" + field, value] }],
});
const noReference = field => ({ $or: [absentOrNull(field), exactString(field, "")] });

// Keep the original unknown-owner filter. Exclude only document identities
// attested by the private Stripe inventory while their checkout and lack of
// owner evidence still match. Mongo evaluates the filter in one query.
function excludeAttestedGuestTestOrders(unknownOwner, raw) {
  const records = parseGuestTestOrders(raw);
  if (!records.length) return unknownOwner;

  return { $and: [unknownOwner, { $nor: records.map(({ orderId, sessionId, paymentIntentId }) => ({
    _id: orderId,
    $expr: { $and: [
      { $eq: [fieldType("firebaseUserId"), "missing"] },
      absentOrNull("usuario"),
      exactString("stripeSessionId", sessionId),
      paymentIntentId === null ? noReference("stripePaymentIntentId") : exactString("stripePaymentIntentId", paymentIntentId),
      ...["firebaseUid", "uid", "userId", "usuarioFirebaseId", "firestoreOrderId",
        "orderId", "clienteOrderId", "checkoutIntent.stripeCorrelation"].map(noReference),
    ] },
  })) }] };
}

module.exports = { excludeAttestedGuestTestOrders };
