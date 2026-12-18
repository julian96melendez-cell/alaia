"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
const { MongoClient } = require("mongodb");
const { randomBytes } = require("node:crypto");
const { createAssistantSupportRouter } = require("../src/routes/assistantSupportRoutes");

const origin = process.env.SUPPORT_PUBLIC_INTEGRATION_URI;
const project = "shiboapp-7ec65";

test("production record and grant scopes with real isolated MongoDB permissions", { skip: !origin }, async t => {
  assert.match(origin, /^mongodb:\/\/127\.0\.0\.1:\d+$/);
  const password = () => randomBytes(24).toString("hex");
  const rootPassword = password();
  const bootstrap = new MongoClient(origin);
  try {
    await bootstrap.db("admin").command({ createUser: "scope_bootstrap", pwd: rootPassword, roles: [{ role: "root", db: "admin" }] });
  } finally {
    await bootstrap.close();
  }
  const admin = new MongoClient(origin, { authSource: "admin", auth: { username: "scope_bootstrap", password: rootPassword } });
  t.after(() => admin.close());
  const db = admin.db("qa_support_public_scope");
  const at = Date.parse("2030-01-01T00:05:00.000Z");
  const future = new Date(at + 86400000);
  const cases = db.collection("support_cases");
  const grants = db.collection("support_grants");
  const audit = db.collection("support_audit");
  await cases.createIndex({ reference: 1 }, { unique: true });
  const oldRef = "a".repeat(32);
  const pilotRef = "b".repeat(32);
  await cases.insertMany([
    { _id: "historical-pilot", uid: "synthetic", reference: oldRef, status: "closed", version: 3 },
    { _id: "new-pilot", uid: "synthetic", reference: pilotRef, status: "open", version: 0, supportScope: "pilot" },
  ]);
  await grants.insertMany([
    { _id: "owner", role: "owner", supportScope: "public", expiresAt: future, revokedAt: null },
    { _id: "delegate", role: "delegate", supportScope: "public", expiresAt: future, revokedAt: null },
    { _id: "pilot-owner", role: "owner", expiresAt: future, revokedAt: null },
    { _id: "unverified", role: "owner", supportScope: "public", expiresAt: future, revokedAt: null },
    { _id: "expired", role: "owner", supportScope: "public", expiresAt: new Date(at), revokedAt: null },
    { _id: "revoked", role: "delegate", supportScope: "public", expiresAt: future, revokedAt: new Date(at - 1) },
  ]);
  async function scoped(name, permissions) {
    const pwd = password();
    await db.command({ createRole: name, roles: [], privileges: permissions.map(([collection, actions]) => ({ resource: { db: db.databaseName, collection }, actions })) });
    await db.command({ createUser: name, pwd, roles: [name] });
    const client = new MongoClient(origin, { authSource: db.databaseName, auth: { username: name, password: pwd } });
    t.after(() => client.close());
    return client.db(db.databaseName);
  }
  const receiver = await scoped("receiver", [["support_cases", ["find", "insert", "update"]]]);
  const reviewer = await scoped("reviewer", [["support_cases", ["find", "update"]], ["support_grants", ["find"]], ["support_audit", ["insert"]]]);
  const env = {
    NODE_ENV: "production", ACCOUNT_DELETION_API_ENABLED: "false",
    ASSISTANT_SUPPORT_PHASE: "public", ASSISTANT_SUPPORT_INTAKE: "true", ASSISTANT_SUPPORT_INBOX: "true",
    ASSISTANT_SUPPORT_PILOT_UIDS: "pilot-owner", ASSISTANT_SUPPORT_PILOT_STARTS_AT: "2030-01-01T00:00:00.000Z",
    ASSISTANT_SUPPORT_PILOT_EXPIRES_AT: "2030-01-01T00:30:00.000Z",
  };
  const app = express(); app.use(express.json());
  app.use("/cases", createAssistantSupportRouter({ env, production: true, now: () => at,
    auth: { app: { options: { projectId: project } }, async verifyIdToken(token, revoked) {
      assert.equal(revoked, true);
      return { uid: token, aud: project, email_verified: token !== "unverified" };
    } }, intake: receiver.collection("support_cases"), inbox: reviewer.collection("support_cases"),
    grants: reviewer.collection("support_grants"), audit: reviewer.collection("support_audit"),
  }));
  const server = await new Promise(resolve => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  function call(token, method, path, body) {
    return fetch(`http://127.0.0.1:${server.address().port}/cases${path}`, { method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  const body = { category: "privacy_request" };
  const first = await call("client", "POST", "", body);
  assert.equal(first.status, 202);
  const reference = (await first.json()).reference;
  const repeat = await call("client", "POST", "", body);
  assert.equal(repeat.status, 202);
  assert.equal((await repeat.json()).reference, reference);
  assert.equal(await cases.countDocuments({ supportScope: "public" }), 1);
  assert.equal((await call("unverified", "GET", "/inbox")).status, 403);
  assert.equal((await call("pilot-owner", "GET", "/inbox")).status, 403);
  assert.equal((await call("expired", "GET", "/inbox")).status, 403);
  assert.equal((await call("revoked", "GET", "/inbox")).status, 403);
  const owner = await call("owner", "GET", "/inbox");
  assert.equal(owner.status, 200);
  const ownerCases = (await owner.json()).cases;
  assert.deepEqual(ownerCases.map(row => row.reference), [reference]);
  assert.equal(Object.hasOwn(ownerCases[0], "uid"), false);
  assert.equal(Object.hasOwn(ownerCases[0], "supportScope"), false);
  const action = { action: "assign", assignedTo: "delegate" };
  assert.equal((await call("owner", "PATCH", "/inbox/" + oldRef, action)).status, 404);
  assert.equal((await call("owner", "PATCH", "/inbox/" + pilotRef, action)).status, 404);
  assert.equal((await call("owner", "PATCH", "/inbox/" + reference, action)).status, 200);
  const delegate = await call("delegate", "GET", "/inbox");
  assert.equal(delegate.status, 200);
  assert.deepEqual((await delegate.json()).cases.map(row => row.reference), [reference]);
  env.ASSISTANT_SUPPORT_PHASE = "pilot";
  const pilot = await call("pilot-owner", "GET", "/inbox");
  assert.equal(pilot.status, 200);
  assert.deepEqual((await pilot.json()).cases.map(row => row.reference), [oldRef, pilotRef]);
  assert.equal((await call("pilot-owner", "PATCH", "/inbox/" + reference, { action: "acknowledge", reason: "received" })).status, 404);
  assert.equal((await cases.findOne({ reference: oldRef })).version, 3);
  assert.equal((await cases.findOne({ reference: pilotRef })).version, 0);
  assert.equal(await audit.countDocuments({ supportScope: "public" }), 2);
  assert.equal(await audit.countDocuments({ supportScope: "pilot" }), 1);
  await assert.rejects(receiver.collection("support_grants").findOne(), { code: 13 });
  await assert.rejects(reviewer.collection("support_grants").updateOne({}, { $set: { role: "owner" } }), { code: 13 });
  await assert.rejects(reviewer.collection("support_audit").findOne(), { code: 13 });
});
