"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { excludeAttestedGuestTestOrders } = require("../src/services/accountDeletionGuestTestOrders");
const { legacyOrderOwnershipStatus, unattributedOrderFilter } = require("../src/services/accountDeletionLegacyOrderGuard");

const manifest = Array.from({ length: 7 }, (_, i) => ({
  orderId: String(i + 1).padStart(24, "0"),
  sessionId: "cs_test_Synthetic" + i,
  paymentIntentId: i < 2 ? "pi_Synthetic" + i : null,
}));
const encoded = JSON.stringify(manifest);

test("absent, incomplete, duplicate or live attestations retain the existing guard", () => {
  const original = unattributedOrderFilter();
  for (const input of [undefined, "{malformed", JSON.stringify(manifest.slice(1)),
    JSON.stringify([manifest[0], ...manifest.slice(0, 6)]),
    JSON.stringify([{ ...manifest[0], sessionId: "cs_live_Synthetic0" }, ...manifest.slice(1)]),
    JSON.stringify([{ ...manifest[0], paymentIntentId: null }, ...manifest.slice(1)])]) {
    assert.equal(excludeAttestedGuestTestOrders(original, input), original);
  }
});

test("an unattributed order still blocks the global inventory after filtering", async () => {
  let filter;
  const model = { exists: value => {
    filter = value;
    return { maxTimeMS: async milliseconds => {
      assert.equal(milliseconds, 5000);
      return { _id: "an-express-order" };
    } };
  } };
  assert.equal(await legacyOrderOwnershipStatus(model, encoded), "unattributed");
  assert.equal(filter.$and[1].$nor.length, 7);
  assert.deepEqual(filter.$and[0], unattributedOrderFilter());
});

test("real Mongo preserves the distinction between attested guests and unresolved orders",
  { skip: !process.env.FIVEA_GUEST_ORDERS_TEST_MONGO }, async t => {
    const mongoose = require("mongoose");
    const uri = new URL(process.env.FIVEA_GUEST_ORDERS_TEST_MONGO);
    assert.equal(uri.protocol, "mongodb:");
    assert.equal(uri.hostname, "127.0.0.1");
    assert.equal(uri.pathname, "/guest_orders_demo");
    assert.equal(uri.username, "");
    assert.equal(uri.password, "");
    const conn = await mongoose.createConnection(uri.toString(), { serverSelectionTimeoutMS: 5000 }).asPromise();
    t.after(() => conn.close());
    const model = conn.model("GuestOrderFixture", new mongoose.Schema({}, { strict: false }), "ordens");
    const guests = manifest.map(({ orderId, sessionId, paymentIntentId }) => ({
      _id: new mongoose.Types.ObjectId(orderId), stripeSessionId: sessionId,
      ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
    }));
    await model.collection.insertMany(guests);
    assert.equal(await legacyOrderOwnershipStatus(model, undefined), "unattributed");
    assert.equal(await legacyOrderOwnershipStatus(model, encoded), "attributed");

    const original = guests[0];
    for (const mutation of [{ usuario: new mongoose.Types.ObjectId() }, { firebaseUid: "new-owner" },
      { stripeSessionId: "cs_live_Changed" }, { stripeSessionId: [original.stripeSessionId] },
      { stripePaymentIntentId: "pi_Changed" }, { firestoreOrderId: "linked-order" }]) {
      await model.collection.replaceOne({ _id: original._id }, { ...original, ...mutation });
      assert.equal(await legacyOrderOwnershipStatus(model, encoded), "unattributed");
    }
    await model.collection.replaceOne({ _id: original._id }, original);
    await model.collection.insertMany(Array.from({ length: 55 }, () => ({ usuario: new mongoose.Types.ObjectId() })));
    const query = excludeAttestedGuestTestOrders(unattributedOrderFilter(), encoded);
    assert.equal(await model.countDocuments(query), 55);
    assert.equal(await legacyOrderOwnershipStatus(model, encoded), "unattributed");
  });
