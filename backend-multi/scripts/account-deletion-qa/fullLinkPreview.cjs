"use strict";

const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");

const qaProject = "qa-5a-deletion-261204";

async function start() {
  const env = process.env;
  assert.equal(env.EXPRESS_FIREBASE_LINK_PROJECT_ID, qaProject);
  assert.equal(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON || "{}").project_id, qaProject);
  assert.equal(env.ACCOUNT_DELETION_API_ENABLED, "false");
  assert.equal(env.EXPRESS_FIREBASE_LINK_REVIEW_ENABLED, "true");
  assert.equal(env.EXPRESS_FIREBASE_LINK_ADMIN_REVIEW_ENABLED, "true");
  assert.equal(env.EXPRESS_FIREBASE_ORDER_REVIEW_ENABLED, "false");
  assert.ok(!env.FIRESTORE_EMULATOR_HOST && !env.FIREBASE_AUTH_EMULATOR_HOST);

  const database = new URL(env.MONGO_URI);
  assert.equal(database.toString(), "mongodb://127.0.0.1:27021/5a_account_deletion_qa");
  const { firestore } = require("../../src/config/firebaseAdmin");
  assert.equal(firestore.projectId, qaProject);
  await mongoose.connect(database.toString(), { serverSelectionTimeoutMS: 10000 });

  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.get("/healthz", (_req, res) => res.json({ ok: true, environment: "5a-full-link-qa" }));
  app.post(["/api/mobile/account/deletion", "/api/mobile/account/deletion/resume"], (_req, res) => {
    res.status(503).json({ code: "ACCOUNT_DELETION_API_DISABLED" });
  });
  await require("./linkPreview.cjs").mountLinkPreview(app);
  app.listen(Number(env.PORT || 10000), "0.0.0.0");
}

start().catch(error => {
  console.error("5A full-link QA startup failed", error.name);
  process.exitCode = 1;
  void mongoose.disconnect();
});
