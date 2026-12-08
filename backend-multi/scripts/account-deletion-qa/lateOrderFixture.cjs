"use strict";

const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");

function afterInventory({ data, orders, uid, mongoUri }) {
  assert.equal(mongoUri, "mongodb://127.0.0.1:27021/5a_account_deletion_qa");
  assert.match(uid, /^qa-5a-launch-review-[a-f0-9]{12}$/);
  const orderId = new ObjectId();
  return async (account, phase) => {
    assert.equal(account, uid);
    const review = await data.reviewInventory(account, phase);
    if (review === null) {
      await orders.updateOne({ _id: orderId }, {
        $setOnInsert: { firebaseUserId: uid, synthetic: true },
      }, { upsert: true });
      console.info("QA late-order fixture ran after inventory");
    }
    return review;
  };
}

module.exports = { afterInventory };
