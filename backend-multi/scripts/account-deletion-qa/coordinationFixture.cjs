"use strict";

const assert = require("node:assert/strict");

async function verifyDraining(writer, exclusive) {
  await writer.runWriter("qa-in-flight-order", async () => {
    assert.deepEqual(await exclusive.runExclusive(() => assert.fail("Writer still active")), {
      acquired: false,
    });
  });
  console.info("QA order coordination waited for an admitted writer");
}

function reviewWithCompetingWriters({ exclusive, writer, legacyReview }) {
  return async (uid, phase) => {
    const result = await exclusive.runExclusive(async held => {
      assert.equal(held(), true);
      await assert.rejects(
        writer.runWriter("qa-competing-order", () => assert.fail("Coordinated writer entered exclusion")),
        { code: "ORDER_WRITES_UNAVAILABLE" },
      );
      console.info("QA order coordination rejected a competing writer");
      // The legacy fixture uses its own Mongo client and deliberately bypasses
      // the coordinator. The deletion service still has no exclusion proof.
      return legacyReview(uid, phase);
    });
    return result.acquired ? result.result : "FINANCIAL_COORDINATION_REVIEW";
  };
}

module.exports = { verifyDraining, reviewWithCompetingWriters };
