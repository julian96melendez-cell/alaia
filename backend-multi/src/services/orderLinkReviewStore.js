"use strict";

const { planOrderOwnership } = require("../../scripts/order-ownership-remediation-plan.cjs");
const orderIdPattern = /^[a-f0-9]{24}$/;

function createOrderLinkReviewStore(db, now = Date.now) {
  const orders = db.collection("expressFirebaseOrderProposals");
  const links = db.collection("expressFirebaseLinkCases");

  async function checkProposal(proposal, getLink) {
    const expressId = proposal?.order?.expressUserId;
    if (!orderIdPattern.test(expressId || "")) return false;
    const link = (await getLink(links.doc(expressId))).data();
    if (link?.status !== "approved" || link.expressUserId !== expressId ||
        link.checkedAt !== proposal.linkCheckedAt || link.firebaseUid !== proposal.evidence?.firebaseUserId) {
      return false;
    }
    return planOrderOwnership(proposal.order, proposal.evidence).status === "proposed";
  }

  function publicProposal(id, proposal) {
    return {
      id, label: proposal.label, firebaseUid: proposal.evidence.firebaseUserId,
      version: proposal.version, status: proposal.status, decision: proposal.decision ?? null,
    };
  }

  return {
    async list() {
      const snapshot = await orders.orderBy("label").limit(50).get();
      return (await Promise.all(snapshot.docs.map(async doc => {
        const proposal = doc.data();
        if (doc.id !== proposal.order?.id || !Number.isSafeInteger(proposal.version)) return null;
        if (proposal.status === "pending_review" && !await checkProposal(proposal, ref => ref.get())) return null;
        if (!["pending_review", "approved", "rejected"].includes(proposal.status)) return null;
        return publicProposal(doc.id, proposal);
      }))).filter(Boolean);
    },

    async decide({ id, version, decision, reason, reviewerId }) {
      if (!orderIdPattern.test(id || "") || !orderIdPattern.test(reviewerId || "") ||
          !Number.isSafeInteger(version) || !["approved", "rejected"].includes(decision) ||
          typeof reason !== "string" || reason.trim().length < 8 || reason.length > 500 ||
          /[\x00-\x1f\x7f]/.test(reason)) throw Error("INVALID_ORDER_REVIEW");
      return db.runTransaction(async tx => {
        const ref = orders.doc(id);
        const proposal = (await tx.get(ref)).data();
        if (!proposal) throw Error("ORDER_REVIEW_NOT_FOUND");
        if (proposal.status !== "pending_review" || proposal.order?.id !== id || proposal.version !== version ||
            !await checkProposal(proposal, link => tx.get(link))) throw Error("ORDER_REVIEW_CONFLICT");
        const audit = { reviewerId, reason: reason.trim(), decidedAt: now() };
        tx.update(ref, { status: decision, decision: audit });
        return publicProposal(id, { ...proposal, status: decision, decision: audit });
      });
    },
  };
}

module.exports = { createOrderLinkReviewStore };
