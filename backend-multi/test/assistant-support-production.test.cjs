"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
const { createProductionAssistantSupportRouter } = require("../src/routes/assistantSupportProduction");

const env = {
  NODE_ENV: "production", ACCOUNT_DELETION_API_ENABLED: "false",
  ASSISTANT_SUPPORT_INTAKE: "true", ASSISTANT_SUPPORT_INBOX: "true",
  ASSISTANT_SUPPORT_PHASE: "pilot", ASSISTANT_SUPPORT_PILOT_UIDS: "synthetic",
  ASSISTANT_SUPPORT_ATLAS_HOST: "cluster.example.invalid",
  ASSISTANT_SUPPORT_RECEIVER_URI: "mongodb+srv://receiver:fake@cluster.example.invalid/5a_support_cases",
  ASSISTANT_SUPPORT_REVIEWER_URI: "mongodb+srv://reviewer:fake@cluster.example.invalid/5a_support_cases",
  ASSISTANT_SUPPORT_FIREBASE_CREDENTIAL_JSON: '{"project_id":"shiboapp-7ec65"}',
};

async function setup(t, config) {
  const app = express();
  app.use(express.json());
  const rows = new Map();
  let clients = 0;
  let authCreated = 0;
  const intake = {
    async updateOne({ _id }, { $setOnInsert }) {
      if (!rows.has(_id)) rows.set(_id, { _id, ...$setOnInsert });
    },
    async findOne({ _id }) { return rows.get(_id); },
  };
  app.use("/support-cases", createProductionAssistantSupportRouter({
    env: config,
    createAuth() {
      authCreated++;
      return {
        app: { options: { projectId: "shiboapp-7ec65" } },
        verifyIdToken: async (token, revoke) => {
          assert.equal(revoke, true);
          return { uid: token, aud: token === "other-project" ? "other-project" : "shiboapp-7ec65" };
        },
      };
    },
    createClient() {
      clients++;
      return { db(name) {
        assert.equal(name, "5a_support_cases");
        return { collection(name) {
          if (name === "support_cases") return intake;
          if (name === "support_grants") return { findOne: async () => null };
          return {};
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
  return { call, rows, initialization: () => [clients, authCreated] };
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
