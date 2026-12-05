'use strict';

const { ObjectId } = require('mongodb');
const { planOrderOwnership } = require('../order-ownership-remediation-plan.cjs');

const FIREBASE_QA_PROJECT = 'qa-5a-deletion-261204';
const MONGO_QA_DATABASE = '5a_order_link_application_qa';
const ATLAS_QA_DATABASE = '5a_account_deletion_qa';
const ATLAS_FIXTURES = 'order_link_qa_fixtures';
const objectId = /^[a-f0-9]{24}$/;

function orderCollection(database, atlasQaHost) {
  const mongo = database.client.options;
  if (database.databaseName === MONGO_QA_DATABASE && mongo.directConnection &&
      mongo.hosts.length === 1 && mongo.hosts[0].host === '127.0.0.1') return database.collection('ordens');
  if (database.databaseName === ATLAS_QA_DATABASE &&
      typeof atlasQaHost === 'string' && /^[a-z0-9.-]+\.mongodb\.net$/.test(atlasQaHost) &&
      mongo.srvHost === atlasQaHost && mongo.tls === true && !mongo.tlsInsecure &&
      !mongo.tlsAllowInvalidHostnames && !mongo.tlsAllowInvalidCertificates) {
    return database.collection(ATLAS_FIXTURES);
  }
  throw Error('ORDER_LINK_QA_ONLY');
}

function createOrderLinkQaApplier({ firestore, database, atlasQaHost, now = Date.now }) {
  if (firestore.projectId !== FIREBASE_QA_PROJECT) throw Error('ORDER_LINK_QA_ONLY');
  const orders = orderCollection(database, atlasQaHost);
  const proposals = firestore.collection('expressFirebaseOrderProposals');
  const accounts = firestore.collection('expressFirebaseLinkCases');

  return async function apply({ id, version, operatorId }) {
    if (typeof id !== 'string' || !objectId.test(id) || !Number.isSafeInteger(version) ||
        typeof operatorId !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(operatorId)) {
      throw Error('INVALID_APPLICATION_REQUEST');
    }

    const proposal = (await proposals.doc(id).get()).data();
    if (!proposal || proposal.status !== 'approved') return { status: 'excluded' };
    const approval = proposal.decision;
    if (proposal.version !== version || proposal.order?.id !== id ||
        typeof proposal.order.expressUserId !== 'string' || !objectId.test(proposal.order.expressUserId) ||
        typeof approval?.reviewerId !== 'string' || !objectId.test(approval.reviewerId) ||
        !Number.isSafeInteger(approval.decidedAt) || typeof approval.reason !== 'string' || !approval.reason.trim()) {
      return { status: 'conflict' };
    }
    const link = (await accounts.doc(proposal.order.expressUserId).get()).data();
    if (link?.status !== 'approved' || link.expressUserId !== proposal.order.expressUserId ||
        link.checkedAt !== proposal.linkCheckedAt || link.firebaseUid !== proposal.evidence?.firebaseUserId) {
      return { status: 'conflict' };
    }
    const plan = planOrderOwnership(proposal.order, proposal.evidence);
    if (plan.status !== 'proposed') return { status: 'conflict' };

    const expected = plan.expected;
    const uid = plan.change.firebaseUserId;
    const ownerType = !expected.owner.present ? 'missing' : expected.owner.value === null ? 'null' : 'string';
    const ownerFilter = [{ $eq: [{ $type: '$firebaseUserId' }, ownerType] }];
    if (ownerType === 'string') ownerFilter.push({ $eq: ['$firebaseUserId', expected.owner.value] });
    const identity = {
      _id: new ObjectId(id),
      usuario: new ObjectId(proposal.order.expressUserId),
      source: 'qa-synthetic-order-link',
      stripePaymentIntentId: expected.paymentIntentId,
      'checkoutIntent.stripeCorrelation': expected.checkoutCorrelation,
    };
    const audit = {
      proposalId: id,
      proposalVersion: version,
      firebaseUid: uid,
      evidenceDigest: plan.audit.evidenceDigest,
      approvalReviewerId: approval.reviewerId,
      approvalDecidedAt: new Date(approval.decidedAt),
      operatorId,
      appliedAt: new Date(now()),
    };

    // The UID and its audit marker are committed in the same Mongo document update.
    const result = await orders.updateOne({
      ...identity,
      updatedAt: new Date(expected.updatedAtMs),
      orderLinkApplication: { $exists: false },
      $expr: { $and: ownerFilter },
    }, {
      $set: { firebaseUserId: uid, orderLinkApplication: audit, updatedAt: audit.appliedAt },
    });
    if (result.modifiedCount === 1) return { status: 'applied' };
    const prior = await orders.findOne({
      ...identity,
      firebaseUserId: uid,
      'orderLinkApplication.revertedAt': { $exists: false },
      'orderLinkApplication.proposalId': id,
      'orderLinkApplication.proposalVersion': version,
      'orderLinkApplication.firebaseUid': uid,
      'orderLinkApplication.evidenceDigest': plan.audit.evidenceDigest,
    }, { projection: { _id: 1 } });
    return { status: prior ? 'already_applied' : 'conflict' };
  };
}

async function revertOrderLinkQa({ database, atlasQaHost, original, applied, operatorId }) {
  const orders = orderCollection(database, atlasQaHost);
  const audit = applied.orderLinkApplication;
  const hasOwner = Object.hasOwn(original, 'firebaseUserId');
  if (!original._id.equals(applied._id) || original.source !== 'qa-synthetic-order-link' ||
      applied.source !== original.source || audit?.proposalId !== String(original._id) ||
      audit.operatorId !== operatorId || audit.firebaseUid !== applied.firebaseUserId || audit.revertedAt ||
      !(audit.appliedAt instanceof Date) || applied.updatedAt.getTime() !== audit.appliedAt.getTime() ||
      (hasOwner && ![null, ''].includes(original.firebaseUserId))) throw Error('INVALID_ROLLBACK_SNAPSHOT');
  const changes = {
    $set: { 'orderLinkApplication.revertedBy': operatorId },
    $currentDate: { 'orderLinkApplication.revertedAt': true, updatedAt: true },
  };
  if (hasOwner) changes.$set.firebaseUserId = original.firebaseUserId;
  else changes.$unset = { firebaseUserId: '' };
  const result = await orders.updateOne({
    _id: original._id,
    source: original.source,
    usuario: original.usuario,
    updatedAt: applied.updatedAt,
    stripePaymentIntentId: original.stripePaymentIntentId,
    'checkoutIntent.stripeCorrelation': original.checkoutIntent.stripeCorrelation,
    runId: original.runId,
    firebaseUserId: applied.firebaseUserId,
    orderLinkApplication: audit,
  }, changes);
  return { status: result.modifiedCount === 1 ? 'reverted' : 'conflict' };
}

module.exports = { createOrderLinkQaApplier, revertOrderLinkQa, orderCollection, FIREBASE_QA_PROJECT, MONGO_QA_DATABASE };
