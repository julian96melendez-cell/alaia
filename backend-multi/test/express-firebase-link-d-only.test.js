"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomBytes } = require("node:crypto");
const express = require("express");
const cookieParser = require("cookie-parser");
const mongoose = require("mongoose");
const admin = require("firebase-admin");
const bcrypt = require("bcryptjs");
const { createExpressFirebaseLinkReviewRouter, configuredParticipantId } = require("../src/routes/expressFirebaseLinkReviewRoutes");
const { createExpressFirebaseReviewerSession } = require("../src/services/expressFirebaseReviewerSession");
const { createExpressFirebaseLinkAuth } = require("../src/services/expressFirebaseLinkAuth");
const { createExpressFirebaseLinkStore } = require("../src/services/expressFirebaseLinkStore");
const { createAccountDeletionRouter } = require("../src/routes/accountDeletionRoutes");
const Usuario = require("../src/models/Usuario");

test("a D-only pilot enforces the assignment scope and leaves B and deletion closed",
  { skip: !process.env.FIVEA_D_ONLY_QA }, async t => {
    const project = "demo-5a-d-only";
    const origin = "http://127.0.0.1:3000";
    assert.equal(process.env.GCLOUD_PROJECT, project);
    assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, "127.0.0.1:52760");
    assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:52761");
    assert.equal(process.env.ACCOUNT_DELETION_API_ENABLED, "false");
    assert.equal(process.env.EXPRESS_FIREBASE_LINK_REVIEW_ENABLED, "false");
    const firebase = admin.initializeApp({ projectId: project }, "d-only-qa");
    t.after(() => firebase.delete());
    await mongoose.connect("mongodb://127.0.0.1:52762/qa_d_only", { serverSelectionTimeoutMS: 5000 });
    t.after(() => mongoose.disconnect());
    const db = firebase.firestore();
    const password = randomBytes(24).toString("base64url");
    const identities = {};
    for (const group of ["b", "d", "outside"]) {
      identities[group] = await Usuario.create({
        nombre: "Synthetic " + group, email: group + "@example.invalid", password, rol: "admin",
      });
    }
    const b = String(identities.b._id), d = String(identities.d._id), outside = String(identities.outside._id);
    const reviewer = "f".repeat(24);
    let scope = d;
    let clock = Date.now();
    const getParticipantId = () => configuredParticipantId(scope);
    assert.equal(configuredParticipantId(d + "," + b), null);
    assert.equal(configuredParticipantId(d + "," + d), null);
    assert.equal(configuredParticipantId(""), null);
    const reviewerDoc = db.collection("expressFirebaseLinkReviewers").doc(reviewer);
    const expires = clock + 14 * 86400000;
    await reviewerDoc.create({
      active: true, emailVerified: true, version: 1, assignedUntil: expires,
      email: "reviewer@example.invalid", passwordHash: await bcrypt.hash(password, 4), allowedExpressIds: [b, d],
    });
    const reviewerSession = createExpressFirebaseReviewerSession({
      getParticipantId, getReviewerId: () => reviewer, getSecret: () => "synthetic-reviewer-secret",
      getAssignment: async () => (await reviewerDoc.get()).data(), now: () => clock,
    });
    const app = express();
    app.use(express.json(), cookieParser());
    app.use("/live-off", createExpressFirebaseLinkReviewRouter({
      getParticipantId, getStore: () => assert.fail("Disabled route touched Firestore"),
    }));
    app.use("/qa", createExpressFirebaseLinkReviewRouter({
      enabled: () => true, adminEnabled: () => true, getParticipantId, reviewerSession,
      getStore: () => createExpressFirebaseLinkStore(db), getProofs: session => createExpressFirebaseLinkAuth({
        expressSession: session,
        findUser: id => Usuario.findById(id).select("+password +tokenVersion +lockedUntil"),
        getFirebaseAuth: () => firebase.auth(), firebaseProjectId: project,
      }),
    }));
    app.use("/account", createAccountDeletionRouter({ getAuth: () => assert.fail("Deletion enabled") }));
    const server = await new Promise(resolve => { const running = app.listen(0, "127.0.0.1", () => resolve(running)); });
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    const base = "http://127.0.0.1:" + server.address().port;
    const request = (route, body, cookie) => fetch(base + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const credentials = group => ({ email: group + "@example.invalid", password });
    const sign = () => request("/qa/admin/session", credentials("reviewer"));
    assert.equal((await request("/live-off/session", credentials("d"))).status, 503);
    for (const suffix of ["deletion", "deletion/resume"]) {
      const r = await request("/account/" + suffix, {});
      assert.equal(r.status, 503);
      assert.equal((await r.json()).code, "ACCOUNT_DELETION_API_DISABLED");
    }
    for (const group of ["b", "outside"]) {
      const r = await request("/qa/session", credentials(group));
      assert.equal(r.status, 401);
      assert.deepEqual(r.headers.getSetCookie(), []);
      const { accessToken } = require("../src/services/authService").generarTokens(identities[group]);
      const own = "alaia_access_token=" + accessToken;
      for (const suffix of ["", "/start", "/submit"]) {
        const r = await request("/qa" + suffix, suffix ? {} : undefined, own);
        assert.equal(r.status, 403);
      }
    }
    const participant = await request("/qa/session", credentials("d"));
    assert.equal(participant.status, 200);
    const cookie = participant.headers.getSetCookie()[0].split(";")[0];
    const user = await firebase.auth().createUser({ email: "synthetic-firebase-d@example.invalid", password });
    const cases = db.collection("expressFirebaseLinkCases");
    for (const id of [b, outside]) await cases.doc(id).create({
      expressUserId: id, firebaseUid: "outside-" + id, checkedAt: clock, status: "pending_review",
    });
    let first;
    for (let attempt = 0; attempt < 2; attempt++) {
      const issued = await request("/qa/start", {}, cookie);
      assert.equal(issued.status, 201);
      await new Promise(resolve => setTimeout(resolve, 1100));
      const signed = await fetch("http://127.0.0.1:52760/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=emulator-only", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: user.email, password, returnSecureToken: true }),
      });
      assert.equal(signed.status, 200);
      const proof = { challenge: (await issued.json()).challenge, expressPassword: password, firebaseToken: (await signed.json()).idToken };
      assert.equal((await request("/qa/submit", proof, cookie)).status, 202);
      assert.equal((await request("/qa/submit", proof, cookie)).status, 400);
      const record = (await cases.doc(d).get()).data();
      assert.equal(record.firebaseUid, user.uid);
      if (first) assert.deepEqual(record, first);
      first = record;
    }
    assert.equal((await cases.where("firebaseUid", "==", user.uid).get()).size, 1);
    assert.equal((await sign()).status, 401); // Existing two-party assignment must fail closed.
    await reviewerDoc.update({ allowedExpressIds: [d] });
    const session = await sign();
    assert.equal(session.status, 200);
    const reviewerCookie = session.headers.getSetCookie()[0].split(";")[0];
    assert.deepEqual((await (await request("/qa/admin/cases", undefined, reviewerCookie)).json()).cases.map(x => x.expressUserId), [d]);
    for (const id of [b, outside]) {
      assert.equal((await request("/qa/admin/cases/" + id + "/decision", {}, reviewerCookie)).status, 404);
    }
    const accepted = await request("/qa/admin/cases/" + d + "/decision", {
      checkedAt: first.checkedAt, firebaseUid: user.uid, decision: "approved", reason: "Synthetic D audit decision",
    }, reviewerCookie);
    assert.equal(accepted.status, 200);
    const outcome = (await cases.doc(d).get()).data();
    assert.equal(outcome.decision.reviewerId, reviewer);
    assert.equal(outcome.decision.reason, "Synthetic D audit decision");
    assert.ok(outcome.decision.decidedAt >= first.checkedAt);
    assert.equal((await cases.doc(b).get()).data().status, "pending_review");
    await reviewerDoc.update({ allowedExpressIds: [b] });
    assert.equal((await request("/qa/admin/cases", undefined, reviewerCookie)).status, 403);
    await reviewerDoc.update({ allowedExpressIds: [d] });
    clock = expires;
    assert.equal((await request("/qa/admin/cases", undefined, reviewerCookie)).status, 403);
    clock--;
    await reviewerDoc.update({ active: false, version: 2 });
    assert.equal((await request("/qa/admin/cases", undefined, reviewerCookie)).status, 403);
    scope = d + "," + b;
    assert.equal((await request("/qa/session", credentials("d"))).status, 503);
  });
