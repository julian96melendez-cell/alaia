"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { MongoClient } = require("mongodb");
const express = require("express");
const { createOrderWriteCoordinator, coordinateOrderHandler } = require("../src/services/orderWriteCoordinator");

const uri = process.env.FIVEA_ORDER_COORDINATION_TEST_MONGO;
function defer() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test("registered HTTP writers and exclusive checkout coordinate across Mongo clients", { skip: !uri }, async t => {
  const target = new URL(uri);
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/qa_order_coordination_integration");
  const first = await MongoClient.connect(uri);
  const second = await MongoClient.connect(uri);
  t.after(() => Promise.all([first.close(), second.close()]));
  const store = first.db().collection("orderWriteCoordination");
  const orders = first.db().collection("ordens");
  const active = createOrderWriteCoordinator(() => store, () => {});
  const other = createOrderWriteCoordinator(() => second.db().collection(store.collectionName), () => {});
  const entered = defer(), release = defer();

  const app = express();
  const pass = (_req, _res, next) => next();
  const auth = (req, _res, next) => { req.usuario = { _id: "qa-owner" }; next(); };
  function loadRouter(name, mocks, coordinator) {
    const module = { exports: {} };
    runInNewContext(readFileSync(require.resolve("../src/routes/" + name), "utf8"), {
      module, Buffer, process: { env: {} }, console: { log() {}, error() {} },
      require(id) {
        if (id === "../services/orderWriteCoordinator") {
          return { coordinateOrderHandler: (source, handler) => coordinateOrderHandler(source, handler, coordinator) };
        }
        if (Object.hasOwn(mocks, id)) return mocks[id];
        if (!id.startsWith(".")) return require(id);
        return {};
      },
    });
    return module.exports;
  }
  const stripe = loadRouter("stripeRoutes", {
    "../middleware/auth": { proteger: auth },
    "../middleware/firebaseAuth": { verificarFirebase: pass },
    "../services/checkoutLifecycle": { getLifecycle: () => ({
      async prepare() {
        entered.resolve();
        await release.promise;
        await orders.insertOne({ _id: "checkout" });
        return { order: { _id: "checkout" }, checkoutUrl: "https://example.invalid/qa" };
      },
    }) },
    "../payments/stripeWebhookController": {
      async procesarWebhookStripe(_req, res) {
        await orders.updateOne({ _id: "evt" }, { $setOnInsert: { synthetic: true } }, { upsert: true });
        res.sendStatus(204);
      },
    },
  }, active);
  const adminOrders = loadRouter("ordenRoutes", {
    "../middleware/auth": { proteger: auth, soloAdmin: pass },
    "../middleware/firebaseAuth": { verificarFirebase: pass },
    "../controllers/ordenController": {
      crearOrden: pass, obtenerMisOrdenesMobile: pass, obtenerMisOrdenes: pass,
      obtenerOrdenPorId: pass, obtenerOrdenPublica: pass,
    },
    "../controllers/adminOrdenController": {
      adminMetrics: pass, adminListarOrdenes: pass, adminObtenerOrden: pass,
      async adminActualizarEstado(_req, res) {
        await orders.updateOne({ _id: "checkout" }, { $set: { adminUpdated: true } });
        res.sendStatus(204);
      },
    },
    "../controllers/ordenRealtimeController": { conectarOrdenStream: pass },
    "../controllers/ordenTimelineController": { obtenerTimelinePublico: pass },
  }, other);
  app.use("/api/stripe/webhook", express.raw({ type: "application/json" }));
  app.use("/api/stripe", stripe);
  app.use("/api/ordenes", adminOrders);
  app.post("/uncertain", coordinateOrderHandler("uncertain", async (_req, res) => {
    await orders.insertOne({ _id: "uncertain" });
    res.sendStatus(500);
  }, other));
  const listener = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise(resolve => { listener.closeAllConnections(); listener.close(resolve); }));
  const http = (path, method = "POST") => fetch("http://127.0.0.1:" + listener.address().port + path, { method, headers: { "Content-Type": "application/json", "stripe-signature": "qa-synthetic" }, body: "{}" });

  const pending = http("/api/stripe/checkout");
  await entered.promise;
  try {
    assert.deepEqual(await other.runExclusive(() => assert.fail("writer still active")), { acquired: false });
  } finally { release.resolve(); }
  assert.equal((await pending).status, 201);
  for (let i = 0; i < 100 && (await store.findOne({ _id: "order-writes" })).writers.length; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }

  let carried;
  assert.deepEqual(await other.runExclusive(async held => {
    carried = held;
    assert.equal(held(), true);
    const webhook = await http("/api/stripe/webhook");
    const admin = await http("/api/ordenes/admin/qa-order/estado", "PUT");
    assert.equal(webhook.status, 503);
    assert.equal(admin.status, 503);
    assert.equal((await webhook.json()).code, "ORDER_WRITES_UNAVAILABLE");
    assert.equal(await orders.countDocuments({ _id: "evt" }), 0);
    assert.equal((await orders.findOne({ _id: "checkout" })).adminUpdated, undefined);
    return "blocked";
  }), { acquired: true, result: "blocked" });
  assert.equal(carried(), false);
  assert.equal((await http("/api/stripe/webhook")).status, 204);
  assert.equal((await http("/api/stripe/webhook")).status, 204);
  assert.equal(await orders.countDocuments({ _id: "evt" }), 1);

  assert.equal((await http("/uncertain")).status, 500);
  const row = await store.findOne({ _id: "order-writes" });
  assert.ok(row.writers.some(writer => writer.source === "uncertain"));
  assert.deepEqual(await active.runExclusive(() => assert.fail("unknown partial outcome")), { acquired: false });
});
