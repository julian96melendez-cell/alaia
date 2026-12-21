"use strict";

const express = require("express");
const { MongoClient } = require("mongodb");
const { createAssistantSupportRouter, pilotWindowOpen, supportDeletionCoexistenceAllowed } = require("./assistantSupportRoutes");

const database = "5a_support_cases";
const project = "shiboapp-7ec65";

function parseStore(uri, expectedHost) {
  const input = new URL(uri);
  if (input.protocol !== "mongodb+srv:" || input.hostname !== expectedHost ||
      input.pathname !== "/" + database || !input.username || !input.password ||
      input.hash || [...input.searchParams.keys()].some(key => !["authSource", "retryWrites", "w"].includes(key))) {
    throw Error("Scoped support database required");
  }
  return input;
}

function createProductionAssistantSupportRouter({
  env = process.env,
  now = Date.now,
  createClient = uri => new MongoClient(uri, { tls: true, serverSelectionTimeoutMS: 4000, readConcern: { level: "majority" }, writeConcern: { w: "majority" } }),
  createAuth = credential => {
    const { initializeApp, cert } = require("firebase-admin/app");
    const { getAuth } = require("firebase-admin/auth");
    return getAuth(initializeApp({ projectId: project, credential: cert(credential) }, "assistant-support"));
  },
} = {}) {
  const app = express.Router();
  let initialization;
  const unavailable = res => res.status(503).json({ ok: false, code: "HANDOFF_UNAVAILABLE" });

  app.use(async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const flag = req.method === "POST" && req.path === "/" ? "INTAKE" : "INBOX";
    if (env.NODE_ENV !== "production" || env["ASSISTANT_SUPPORT_" + flag] !== "true" ||
        !supportDeletionCoexistenceAllowed(env) ||
        env.FIREBASE_AUTH_EMULATOR_HOST || env.FIRESTORE_EMULATOR_HOST ||
        !(env.ASSISTANT_SUPPORT_PHASE === "public" ||
          (env.ASSISTANT_SUPPORT_PHASE === "pilot" && pilotWindowOpen(env, now())))) return unavailable(res);
    if (!initialization) {
      initialization = (async () => {
        const receiver = parseStore(env.ASSISTANT_SUPPORT_RECEIVER_URI, env.ASSISTANT_SUPPORT_ATLAS_HOST);
        const reviewer = parseStore(env.ASSISTANT_SUPPORT_REVIEWER_URI, env.ASSISTANT_SUPPORT_ATLAS_HOST);
        if (decodeURIComponent(receiver.username) === decodeURIComponent(reviewer.username)) throw Error("Distinct service users required");
        const credential = JSON.parse(env.ASSISTANT_SUPPORT_FIREBASE_CREDENTIAL_JSON);
        if (credential.project_id !== project) throw Error("Support Firebase project mismatch");
        const auth = createAuth(credential);
        const reception = createClient(receiver.href);
        const review = createClient(reviewer.href);
        // MongoClient connects on first operation. Separate capabilities remain scoped.
        const intakeDb = reception.db(database);
        const inboxDb = review.db(database);
        return createAssistantSupportRouter({
          env, now, production: true, auth,
          intake: intakeDb.collection("support_cases"),
          inbox: inboxDb.collection("support_cases"),
          grants: inboxDb.collection("support_grants"),
          audit: inboxDb.collection("support_audit"),
        });
      })().catch(() => {
        initialization = undefined;
        return null;
      });
    }
    const router = await initialization;
    if (!router) return unavailable(res);
    return router(req, res, next);
  });

  return app;
}

module.exports = { createProductionAssistantSupportRouter };
