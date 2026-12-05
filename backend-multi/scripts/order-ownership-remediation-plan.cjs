'use strict';

// Inputs come from an operator-reviewed inventory. This planner never reads
// Stripe or Mongo and cannot execute a write.
const ORDER_ID = /^[a-f0-9]{24}$/;
const PAYMENT_ID = /^pi_[A-Za-z0-9]{1,120}$/;
const CORRELATION = /^[a-f0-9]{64}$/;
const EVIDENCE_DIGEST = /^[a-f0-9]{64}$/;
const REVIEWER_ID = /^[A-Za-z0-9_-]{1,80}$/;

function validUid(uid) {
  return typeof uid === 'string' && uid.length > 0 && uid.length <= 128 &&
    uid === uid.trim() && !/[\/\x00-\x1f\x7f]/.test(uid);
}

function planOrderOwnership(order, evidence) {
  if (!order || typeof order.id !== 'string' || !ORDER_ID.test(order.id)) {
    return { status: 'review', reason: 'INVALID_ORDER_ID' };
  }
  const currentUid = order.firebaseUserId;
  const fieldPresent = Object.hasOwn(order, 'firebaseUserId');
  if (fieldPresent && currentUid !== null && currentUid !== '' && !validUid(currentUid)) {
    return { status: 'review', reason: 'UNRECOGNIZED_OWNER_FIELD' };
  }
  const correlate = typeof order.checkoutCorrelation === 'string' && CORRELATION.test(order.checkoutCorrelation);
  const payment = typeof order.paymentIntentId === 'string' && PAYMENT_ID.test(order.paymentIntentId);
  if (!correlate || !payment) return { status: 'review', reason: 'CHECKOUT_PROVENANCE_UNAVAILABLE' };
  if (!evidence || evidence.source !== 'verified-mobile-checkout-event' ||
      typeof evidence.digest !== 'string' || !EVIDENCE_DIGEST.test(evidence.digest) ||
      typeof evidence.reviewer !== 'string' || !REVIEWER_ID.test(evidence.reviewer) ||
      !validUid(evidence.firebaseUserId)) {
    return { status: 'review', reason: 'OWNERSHIP_EVIDENCE_UNAVAILABLE' };
  }
  if (evidence.orderId !== order.id || evidence.paymentIntentId !== order.paymentIntentId ||
      evidence.checkoutCorrelation !== order.checkoutCorrelation) {
    return { status: 'review', reason: 'CHECKOUT_EVIDENCE_MISMATCH' };
  }
  if (validUid(currentUid)) {
    return currentUid === evidence.firebaseUserId
      ? { status: 'already-attributed' }
      : { status: 'review', reason: 'CONFLICTING_OWNER' };
  }
  if (!Number.isSafeInteger(order.updatedAtMs) || order.updatedAtMs <= 0) {
    return { status: 'review', reason: 'ORDER_VERSION_UNAVAILABLE' };
  }
  return {
    status: 'proposed',
    orderId: order.id,
    expected: {
      updatedAtMs: order.updatedAtMs,
      paymentIntentId: order.paymentIntentId,
      checkoutCorrelation: order.checkoutCorrelation,
      owner: fieldPresent ? { present: true, value: currentUid } : { present: false },
    },
    change: { firebaseUserId: evidence.firebaseUserId },
    audit: { evidenceDigest: evidence.digest, reviewer: evidence.reviewer },
  };
}

module.exports = { planOrderOwnership };
