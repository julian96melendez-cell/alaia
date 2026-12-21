"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
const { createProductionAssistantSupportRouter } = require("../src/routes/assistantSupportProduction");

const startsAt = "2030-01-01T00:00:00.000Z";
const expiresAt = "2030-01-01T00:30:00.000Z";
const env = {
  NODE_ENV: "production", ACCOUNT_DELETION_API_ENABLED: "false",
  ASSISTANT_SUPPORT_INTAKE: "true", ASSISTANT_SUPPORT_INBOX: "true",
  ASSISTANT_SUPPORT_PHASE: "pilot", ASSISTANT_SUPPORT_PILOT_UIDS: "synthetic",
  ASSISTANT_SUPPORT_PILOT_STARTS_AT: startsAt, ASSISTANT_SUPPORT_PILOT_EXPIRES_AT: expiresAt,
  ASSISTANT_SUPPORT_ATLAS_HOST: "cluster.example.invalid",
  ASSISTANT_SUPPORT_RECEIVER_URI: "mongodb+srv://receiver:fake@cluster.example.invalid/5a_support_cases",
  ASSISTANT_SUPPORT_REVIEWER_URI: "mongodb+srv://reviewer:fake@cluster.example.invalid/5a_support_cases",
  ASSISTANT_SUPPORT_FIREBASE_CREDENTIAL_JSON: '{"project_id":"shiboapp-7ec65"}',
};

async function setup(t, config, {
  now = () => Date.parse(startsAt), onVerify = () => {}, grant = null,
  onList = () => {}, onCaseLookup = () => {}, seed = [], verified = () => true,
} = {}) {
  const app = express();
  app.use(express.json());
  const rows = new Map(seed.map(row => [row._id, { ...row }]));
  const matches = (row, query) => Object.entries(query).every(([key, condition]) => {
    if (condition && typeof condition === "object") {
      if (Object.hasOwn(condition, "$ne")) return row[key] !== condition.$ne;
      if (Object.hasOwn(condition, "$gt")) return row[key] > condition.$gt;
      if (Object.hasOwn(condition, "$in")) return condition.$in.includes(row[key]);
    }
    return condition === null ? row[key] == null : row[key] === condition;
  });
  let clients = 0;
  let authCreated = 0;
  let auditWrites = 0;
  let reviewWrites = 0;
  const intake = {
    async updateOne(query, change) {
      if (query._id) {
        if (!rows.has(query._id)) rows.set(query._id, { _id: query._id, ...change.$setOnInsert });
        return;
      }
      const row = [...rows.values()].find(entry => matches(entry, query));
      if (!row) return { modifiedCount: 0 };
      reviewWrites++;
      Object.assign(row, change.$set);
      row.version += change.$inc.version;
      (row.history ??= []).push(change.$push.history);
      return { modifiedCount: 1 };
    },
    async findOne(query) {
      if (query.reference) onCaseLookup();
      return [...rows.values()].find(row => matches(row, query));
    },
    find(query) {
      return { sort: () => ({ limit: () => ({ toArray: async () => {
        onList();
        return [...rows.values()].filter(row => matches(row, query)).map(({ reference, category, status, assignedTo }) => ({ reference, category, status, assignedTo }));
      } }) }) };
    },
  };
  app.use("/support-cases", createProductionAssistantSupportRouter({
    env: config, now,
    createAuth() {
      authCreated++;
      return {
        app: { options: { projectId: "shiboapp-7ec65" } },
        verifyIdToken: async (token, revoke) => {
          assert.equal(revoke, true);
          onVerify();
          return { uid: token, aud: token === "other-project" ? "other-project" : "shiboapp-7ec65", email_verified: verified(token) };
        },
      };
    },
    createClient() {
      clients++;
      return { db(name) {
        assert.equal(name, "5a_support_cases");
        return { collection(name) {
          if (name === "support_cases") return intake;
          if (name === "support_grants") return { findOne: async query => {
            const records = Array.isArray(grant) ? grant : grant ? [grant] : [];
            return records.find(row => matches(row, query));
          } };
          return { insertOne: async () => { auditWrites++; } };
        } };
      } };
    },
  }));
  const server = await new Promise(resolve => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = (token, body) => fetch(`http://127.0.0.1:${server.address().port}/support-cases${body ? "" : "/inbox"}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const patch = (token, reference, body) => fetch(`http://127.0.0.1:${server.address().port}/support-cases/inbox/${reference}`, {
    method: "PATCH", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { call, patch, rows, initialization: () => [clients, authCreated], writes: () => [auditWrites, reviewWrites] };
}

test("production defaults off without constructing credentials or connections", async t => {
  const s = await setup(t, { NODE_ENV: "production" });
  assert.equal((await s.call("synthetic", { category: "privacy_request" })).status, 503);
  assert.equal((await s.call("synthetic")).status, 503);
  assert.deepEqual(s.initialization(), [0, 0]);
});

test("production pilot limits creation, binds Firebase project, separates credentials and pauses independently", async t => {
  const config = { ...env };
  const s = await setup(t, config);
  assert.equal((await s.call("other-project", { category: "privacy_request" })).status, 401);
  assert.equal((await s.call("outsider", { category: "privacy_request" })).status, 403);
  assert.equal((await s.call("synthetic", { category: "privacy_request", chat: "private" })).status, 400);
  const [first, repeat] = await Promise.all([s.call("synthetic", { category: "privacy_request" }), s.call("synthetic", { category: "privacy_request" })]);
  assert.equal(first.status, 202);
  assert.equal(repeat.status, 202);
  assert.equal((await first.json()).reference, (await repeat.json()).reference);
  assert.equal(s.rows.size, 1);
  assert.equal((await s.call("synthetic")).status, 403);
  assert.deepEqual(s.initialization(), [2, 1]);
  config.ASSISTANT_SUPPORT_INTAKE = "false";
  assert.equal((await s.call("synthetic", { category: "privacy_request" })).status, 503);
  assert.equal((await s.call("synthetic")).status, 403);
  config.ASSISTANT_SUPPORT_INBOX = "false";
  assert.equal((await s.call("synthetic")).status, 503);
  assert.equal(s.rows.size, 1);
});

test("production refuses QA auth, deletion concurrency, wrong stores and shared users", async t => {
  for (const overrides of [
    { FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:58399" },
    { ACCOUNT_DELETION_API_ENABLED: "true" },
    { ASSISTANT_SUPPORT_REVIEWER_URI: env.ASSISTANT_SUPPORT_RECEIVER_URI },
    { ASSISTANT_SUPPORT_RECEIVER_URI: env.ASSISTANT_SUPPORT_RECEIVER_URI.replace("5a_support_cases", "backendmulti") },
    { ASSISTANT_SUPPORT_FIREBASE_CREDENTIAL_JSON: '{"project_id":"demo-5a-support"}' },
  ]) {
    const s = await setup(t, { ...env, ...overrides });
    assert.equal((await s.call("synthetic", { category: "deletion_review" })).status, 503);
    assert.deepEqual(s.initialization(), [0, 0]);
  }
});


test("pilot closes both routes before initialization for missing, invalid and expired windows", async t => {
  for (const overrides of [
    { ASSISTANT_SUPPORT_PILOT_STARTS_AT: undefined },
    { ASSISTANT_SUPPORT_PILOT_EXPIRES_AT: undefined },
    { ASSISTANT_SUPPORT_PILOT_EXPIRES_AT: "invalid" },
    { ASSISTANT_SUPPORT_PILOT_EXPIRES_AT: "2030-01-01T00:30:00Z" },
    { ASSISTANT_SUPPORT_PILOT_EXPIRES_AT: "2030-01-01T00:30:00.001Z" },
    { ASSISTANT_SUPPORT_PILOT_STARTS_AT: expiresAt },
  ]) {
    const s = await setup(t, { ...env, ...overrides });
    assert.equal((await s.call("synthetic", { category: "privacy_request" })).status, 503);
    assert.equal((await s.call("synthetic")).status, 503);
    assert.deepEqual(s.initialization(), [0, 0]);
  }
  for (const at of [Date.parse(startsAt) - 1, Date.parse(expiresAt)]) {
    const s = await setup(t, { ...env }, { now: () => at });
    assert.equal((await s.call("synthetic", { category: "privacy_request" })).status, 503);
    assert.equal((await s.call("synthetic")).status, 503);
    assert.deepEqual(s.initialization(), [0, 0]);
  }
});

test("pilot restricts both routes and expires even after clients initialize", async t => {
  let at = Date.parse(startsAt);
  const s = await setup(t, { ...env }, { now: () => at });
  assert.equal((await s.call("outsider")).status, 403);
  assert.equal((await s.call("synthetic", { category: "privacy_request" })).status, 202);
  at = Date.parse(expiresAt) - 1;
  assert.equal((await s.call("synthetic", { category: "privacy_request" })).status, 202);
  at++;
  assert.equal((await s.call("synthetic", { category: "privacy_request" })).status, 503);
  assert.equal((await s.call("synthetic")).status, 503);
  assert.equal(s.rows.size, 1);
});

test("pilot rechecks expiry after token verification", async t => {
  let at = Date.parse(expiresAt) - 1;
  const s = await setup(t, { ...env }, { now: () => at, onVerify: () => { at++; } });
  assert.equal((await s.call("synthetic", { category: "privacy_request" })).status, 503);
  assert.equal(s.rows.size, 0);
});


test("pilot does not initiate audit or review writes when a read crosses expiry", async t => {
  let at = Date.parse(expiresAt) - 1;
  const grant = { _id: "synthetic", role: "owner", expiresAt: new Date(expiresAt), revokedAt: null };
  const s = await setup(t, { ...env }, {
    now: () => at, grant, seed: [{ _id: "test-case", reference: "a".repeat(32), status: "open", version: 0 }],
    onList: () => { at++; }, onCaseLookup: () => { at++; },
  });
  assert.equal((await s.call("synthetic")).status, 503);
  assert.deepEqual(s.writes(), [0, 0]);
  at--;
  assert.equal((await s.patch("synthetic", "a".repeat(32), { action: "acknowledge", reason: "received" })).status, 503);
  assert.deepEqual(s.writes(), [0, 0]);
});

test("public behavior remains independent of pilot expiry and allowlist", async t => {
  const s = await setup(t, { ...env, ASSISTANT_SUPPORT_PHASE: "public" }, { now: () => Date.parse(expiresAt) + 1 });
  assert.equal((await s.call("outsider", { category: "privacy_request" })).status, 202);
  assert.equal(s.rows.size, 1);
});


test("public inbox and mutations exclude all pilot evidence, including legacy documents", async t => {
  const future = new Date(Date.parse(expiresAt) + 86400000);
  const grants = [
    { _id: "owner", role: "owner", supportScope: "public", expiresAt: future, revokedAt: null },
    { _id: "delegate", role: "delegate", supportScope: "public", expiresAt: future, revokedAt: null },
    { _id: "test-owner", role: "owner", expiresAt: future, revokedAt: null },
  ];
  const legacy = { _id: "old", reference: "a".repeat(32), status: "closed", version: 3 };
  const pilot = { _id: "test", reference: "b".repeat(32), status: "open", version: 0, supportScope: "pilot" };
  const real = { _id: "real", reference: "c".repeat(32), status: "open", version: 0, supportScope: "public" };
  const s = await setup(t, { ...env, ASSISTANT_SUPPORT_PHASE: "public" }, { grant: grants, seed: [legacy,pilot,real] });
  const list = await s.call("owner");
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).cases.map(row => row.reference), [real.reference]);
  assert.equal((await s.call("test-owner")).status, 403);
  assert.equal((await s.patch("owner", legacy.reference, { action: "acknowledge", reason: "received" })).status, 404);
  assert.equal((await s.patch("owner", pilot.reference, { action: "assign", assignedTo: "delegate" })).status, 404);
  assert.equal((await s.patch("owner", real.reference, { action: "assign", assignedTo: "delegate" })).status, 200);
  const assigned = await s.call("delegate");
  assert.equal(assigned.status, 200);
  assert.deepEqual((await assigned.json()).cases.map(row => row.reference), [real.reference]);
  assert.equal(s.rows.get("old").version, 3);
  assert.equal(s.rows.get("test").version, 0);
});

test("public private inbox requires verified email, but reception remains available to unverified users", async t => {
  const grant = { _id: "unverified", role: "owner", supportScope: "public", expiresAt: new Date(expiresAt), revokedAt: null };
  const s = await setup(t, { ...env, ASSISTANT_SUPPORT_PHASE: "public" }, { grant, verified: () => false });
  assert.equal((await s.call("unverified", { category: "privacy_request" })).status, 202);
  assert.equal((await s.call("unverified")).status, 403);
  assert.equal((await s.patch("unverified", "a".repeat(32), { action: "acknowledge", reason: "received" })).status, 403);
  assert.deepEqual(s.writes(), [0,0]);
});

test("pilot and public deduplication are separate and pilot cannot read public cases or grants", async t => {
  const config = { ...env };
  const grant = { _id: "synthetic", role: "owner", supportScope: "public", expiresAt: new Date(expiresAt), revokedAt: null };
  const s = await setup(t, config, { grant });
  const body = { category: "privacy_request" };
  const pilot = await s.call("synthetic", body);
  assert.equal(pilot.status, 202);
  assert.equal((await s.call("synthetic")).status, 403);
  config.ASSISTANT_SUPPORT_PHASE = "public";
  const first = await s.call("synthetic", body);
  const repeat = await s.call("synthetic", body);
  assert.equal(first.status, 202);
  assert.equal(repeat.status, 202);
  const reference = (await first.json()).reference;
  assert.notEqual((await pilot.json()).reference, reference);
  assert.equal((await repeat.json()).reference, reference);
  const list = await s.call("synthetic");
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).cases.map(row => row.reference), [reference]);
  assert.equal(s.rows.size, 2);
});

test("coexistence requires explicit opt-in, writer coordination and disabled financial operations", async t => {
  const config = { ...env, ACCOUNT_DELETION_API_ENABLED: "true",
    ASSISTANT_SUPPORT_ALLOW_WITH_ACCOUNT_DELETION: "true",
    ACCOUNT_DELETION_ORDER_WRITERS_COORDINATED: "true", ALAIA_FINANCIAL_OPERATIONS_ENABLED: "false",
    ASSISTANT_SUPPORT_PHASE: "public" };
  const s = await setup(t, config, { grant: { _id: "owner", role: "owner", supportScope: "public",
    expiresAt: new Date(expiresAt), revokedAt: null } });
  for (const [key, invalid] of [
    ["ASSISTANT_SUPPORT_ALLOW_WITH_ACCOUNT_DELETION", "false"],
    ["ACCOUNT_DELETION_ORDER_WRITERS_COORDINATED", undefined],
    ["ALAIA_FINANCIAL_OPERATIONS_ENABLED", "true"],
    ["ACCOUNT_DELETION_API_ENABLED", "invalid"],
  ]) {
    const previous = config[key];
    config[key] = invalid;
    assert.equal((await s.call("synthetic", { category: "deletion_review" })).status, 503);
    assert.equal((await s.call("owner")).status, 503);
    assert.deepEqual(s.initialization(), [0, 0]);
    config[key] = previous;
  }
  const first = await s.call("synthetic", { category: "deletion_review" });
  assert.equal(first.status, 202);
  const retry = await s.call("synthetic", { category: "deletion_review" });
  assert.equal((await retry.json()).reference, (await first.json()).reference);
  assert.equal((await s.call("synthetic")).status, 403);
  assert.equal((await s.call("owner")).status, 200);
  config.ASSISTANT_SUPPORT_ALLOW_WITH_ACCOUNT_DELETION = "false";
  assert.equal((await s.call("owner")).status, 503);
  config.ACCOUNT_DELETION_API_ENABLED = "false";
  assert.equal((await s.call("owner")).status, 200);
  assert.equal(s.rows.size, 1);
});
