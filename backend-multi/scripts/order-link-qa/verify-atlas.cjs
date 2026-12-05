'use strict';

const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { createOrderLinkQaApplier, revertOrderLinkQa, orderCollection } = require('./apply.cjs');
const runId = 'qa-atlas-b01-apply-revert-v1';

function fixture(proposal) {
  return {
    _id: new ObjectId(proposal.order.id),
    usuario: new ObjectId(proposal.order.expressUserId),
    source: 'qa-synthetic-order-link',
    runId,
    stripePaymentIntentId: proposal.order.paymentIntentId,
    checkoutIntent: { stripeCorrelation: proposal.order.checkoutCorrelation },
    updatedAt: new Date(proposal.order.updatedAtMs),
    payloadCanary: 'preserve-other-fields',
    ...(Object.hasOwn(proposal.order, 'firebaseUserId') ? { firebaseUserId: proposal.order.firebaseUserId } : {}),
  };
}

function withoutAudit(record) {
  const { orderLinkApplication, updatedAt, ...data } = record;
  return data;
}

async function verifyAtlasOrderLink({ firestore, database, atlasQaHost }) {
  const options = { firestore, database, atlasQaHost };
  const apply = createOrderLinkQaApplier(options);
  const proposals = firestore.collection('expressFirebaseOrderProposals');
  const [approved, excluded] = await Promise.all(['B-01', 'B-02'].map(async label => {
    const snapshot = await proposals.where('label', '==', label).limit(2).get();
    assert.equal(snapshot.size, 1);
    const doc = snapshot.docs[0], value = doc.data();
    assert.equal(value.order.id, doc.id);
    return value;
  }));
  assert.equal(approved.status, 'approved');
  assert.equal(excluded.status, 'rejected');
  const original = fixture(approved), untouched = fixture(excluded);
  const orders = orderCollection(database, atlasQaHost);
  const fetch = _id => orders.findOne({ _id });
  for (const row of [original, untouched]) {
    await orders.updateOne({ _id: row._id }, { $setOnInsert: row }, { upsert: true });
    assert.equal((await fetch(row._id)).runId, runId);
  }

  const request = { id: approved.order.id, version: approved.version, operatorId: runId };
  const exclude = () => apply({ ...request, id: excluded.order.id, version: excluded.version });
  const existing = await fetch(original._id);
  if (!existing.orderLinkApplication?.revertedAt) {
    if (!existing.orderLinkApplication) assert.deepEqual(existing, original);
    try {
      const result = await apply(request);
      assert.ok(['applied', 'already_applied'].includes(result.status));
      const applied = await fetch(original._id);
      assert.deepEqual(withoutAudit(applied), { ...withoutAudit(original), firebaseUserId: approved.evidence.firebaseUserId });
      assert.equal(applied.orderLinkApplication.approvalReviewerId, approved.decision.reviewerId);
      assert.equal(applied.orderLinkApplication.evidenceDigest, approved.evidence.digest);
      assert.equal((await apply(request)).status, 'already_applied');
      assert.equal((await exclude()).status, 'excluded');
      assert.deepEqual(await fetch(untouched._id), untouched);
    } finally {
      const applied = await fetch(original._id);
      if (applied.orderLinkApplication?.operatorId === runId) {
        assert.equal((await revertOrderLinkQa({ ...options, original, applied, operatorId: runId })).status, 'reverted');
      }
    }
  }
  const reverted = await fetch(original._id);
  assert.deepEqual(withoutAudit(reverted), withoutAudit(original));
  assert.equal(reverted.orderLinkApplication.revertedBy, runId);
  assert.ok(reverted.orderLinkApplication.revertedAt instanceof Date);
  assert.equal((await apply(request)).status, 'conflict');
  assert.equal((await exclude()).status, 'excluded');
  assert.deepEqual(await fetch(untouched._id), untouched);
  for (const decision of [approved, excluded]) {
    assert.deepEqual((await proposals.doc(decision.order.id).get()).data(), decision);
  }
}

module.exports = { verifyAtlasOrderLink };
