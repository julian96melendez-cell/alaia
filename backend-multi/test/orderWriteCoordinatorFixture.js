"use strict";

const assert = require("node:assert/strict");
const { coordinateOrderHandler } = require("../src/services/orderWriteCoordinator");

// Exercise the actual HTTP wrapper while substituting only the admission store.
// Individual tests can inspect admission/release or fail if a guard is violated.
function createOrderWriteCoordinatorFixture({ onAdmission = () => {} } = {}) {
  const admissions = [];
  return {
    admissions,
    coordinateOrderHandler(source, handler) {
      return coordinateOrderHandler(source, handler, {
        async runWriter(writer, work, { settled }) {
          assert.equal(writer, source);
          onAdmission(writer);
          const admission = { source: writer, settled: false };
          admissions.push(admission);
          const result = await work();
          admission.settled = settled(result);
          return result;
        },
      });
    },
  };
}

module.exports = { createOrderWriteCoordinatorFixture };
