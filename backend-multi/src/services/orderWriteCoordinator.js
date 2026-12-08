"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const { randomUUID } = require("node:crypto");

const STATE_ID = "order-writes";
const MAX_WRITERS = 128;
const options = { writeConcern: { w: "majority" } };

function unavailable() {
  return Object.assign(new Error("Order writes temporarily unavailable"), {
    statusCode: 503, code: "ORDER_WRITES_UNAVAILABLE",
  });
}

function createOrderWriteCoordinator(getCollection, report = console.warn) {
  const context = new AsyncLocalStorage();

  async function state() {
    const collection = getCollection();
    await collection.updateOne({ _id: STATE_ID }, {
      $setOnInsert: { exclusive: null, writers: [] },
    }, { ...options, upsert: true });
    return collection;
  }

  async function runWriter(source, work, { settled = () => true } = {}) {
    if (context.getStore()?.writing === true) return work();
    const collection = await state();
    const id = randomUUID();
    const admission = await collection.updateOne({
      _id: STATE_ID, exclusive: { $type: 10 }, writers: { $type: "array" }, [`writers.${MAX_WRITERS - 1}`]: { $exists: false },
    }, { $push: { writers: { id, source, startedAt: new Date() } } }, options);
    if (admission.modifiedCount !== 1) throw unavailable();

    const scope = { writing: true };
    let completed = false;
    try {
      const result = await context.run(scope, work);
      completed = settled(result) === true;
      return result;
    } finally {
      scope.writing = false;
      if (completed) {
        await collection.updateOne({ _id: STATE_ID }, { $pull: { writers: { id } } }, options);
      } else {
        // Preserve unfinished reservations across restarts. There is no TTL
        // that can reopen the gap while the remote side may still be writing.
        report("Order writer requires reconciliation", { source, reservationId: id });
      }
    }
  }

  async function runExclusive(work) {
    const collection = await state();
    const owner = randomUUID();
    const admitted = await collection.updateOne({
      _id: STATE_ID, exclusive: { $type: 10 }, "writers.0": { $exists: false }, writers: { $type: "array" },
    }, { $set: { exclusive: { owner, startedAt: new Date() } } }, options);
    if (admitted.modifiedCount !== 1) return { acquired: false };
    const scope = { active: true };
    try {
      const result = await work(() => scope.active);
      scope.active = false;
      await collection.updateOne({ _id: STATE_ID, "exclusive.owner": owner }, {
        $set: { exclusive: null },
      }, options);
      return { acquired: true, result };
    } catch (error) {
      report("Order write exclusion requires reconciliation", { reservationId: owner });
      throw error;
    } finally {
      scope.active = false;
    }
  }

  return { runWriter, runExclusive };
}

const coordinator = createOrderWriteCoordinator(() => {
  const connection = require("mongoose").connection;
  if (connection.readyState !== 1 || !connection.db) throw unavailable();
  return connection.db.collection("orderWriteCoordination");
});

function coordinateOrderHandler(source, handler, writes = coordinator) {
  return async (req, res, next) => {
    // Transfer control to Express only after the scoped handler has resolved.
    let delegated = false;
    let delegatedError;
    try {
      await writes.runWriter(source, () => handler(req, res, error => {
        delegated = true;
        delegatedError = error;
      }), { settled: () => !delegated && res.writableEnded && res.statusCode < 500 });
    } catch (error) {
      if (!res.headersSent && error.code === "ORDER_WRITES_UNAVAILABLE") {
        return res.status(503).json({ ok: false, code: error.code });
      }
      return next(error);
    }
    if (delegated) return next(delegatedError);
  };
}

module.exports = { createOrderWriteCoordinator, coordinateOrderHandler, orderWriteCoordinator: coordinator };
