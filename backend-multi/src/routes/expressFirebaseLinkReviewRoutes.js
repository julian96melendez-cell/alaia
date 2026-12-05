"use strict";

const express = require("express");
const { createHash } = require("node:crypto");
const { allowCookieWrite } = require("../middleware/cookieWriteOrigin");
const { createExpressFirebaseLinkReview } = require("../services/expressFirebaseLinkReview");
const { createExpressFirebaseLinkAuth } = require("../services/expressFirebaseLinkAuth");
const { createExpressFirebaseLinkStore } = require("../services/expressFirebaseLinkStore");
const { createOrderLinkReviewStore } = require("../services/orderLinkReviewStore");
const { createExpressFirebaseReviewerSession } = require("../services/expressFirebaseReviewerSession");
const { rateLimit } = require("express-rate-limit");
const hash = value => createHash("sha256").update(value).digest("hex");
const isEnabled = () => process.env.EXPRESS_FIREBASE_LINK_REVIEW_ENABLED === "true" &&
  Boolean(process.env.EXPRESS_FIREBASE_LINK_PROJECT_ID);
const keys = body => Object.keys(body || {}).sort().join(",");
const expressId = /^[a-f0-9]{24}$/;

function invitedParticipant(id, configuration = process.env.EXPRESS_FIREBASE_LINK_INVITED_IDS) {
  if (typeof id !== "string" || !expressId.test(id) || typeof configuration !== "string") return false;
  const ids = configuration.split(",").map(value => value.trim());
  return ids.length === 2 && new Set(ids).size === 2 && ids.every(value => expressId.test(value)) &&
    ids.includes(id);
}

function createExpressFirebaseLinkReviewRouter({
  enabled = isEnabled,
  protect = require("../middleware/auth").proteger,
  canParticipate = invitedParticipant,
  reviewerSession = createExpressFirebaseReviewerSession({ canParticipate }),
  adminEnabled = () => process.env.EXPRESS_FIREBASE_LINK_ADMIN_REVIEW_ENABLED === "true",
  allowOrigin = (req, res) => allowCookieWrite(req, res, true),
  getStore = () => createExpressFirebaseLinkStore(require("../config/firebaseAdmin").firestore),
  orderReviewEnabled = () => process.env.EXPRESS_FIREBASE_ORDER_REVIEW_ENABLED === "true",
  getOrderStore = () => createOrderLinkReviewStore(require("../config/firebaseAdmin").firestore),
  getProofs = expressSession => createExpressFirebaseLinkAuth({
    expressSession,
    findUser: id => require("../models/Usuario").findById(id).select("+password +tokenVersion +lockedUntil"),
    getFirebaseAuth: () => require("../config/firebaseAdmin").admin.auth(),
    firebaseProjectId: process.env.EXPRESS_FIREBASE_LINK_PROJECT_ID,
  }),
  now = Date.now,
} = {}) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (enabled() !== true) return res.status(503).json({ ok: false, code: "LINK_REVIEW_UNAVAILABLE" });
    next();
  });
  function participantOnly(req, res, next) {
    if (canParticipate(req.usuarioId) !== true) {
      return res.status(403).json({ ok: false, code: "LINK_REVIEW_INVITATION_REQUIRED" });
    }
    next();
  }
  router.get("/", protect, participantOnly, (req, res) => res.json({
    ok: true,
    expressEmail: typeof req.usuario?.email === "string" ? req.usuario.email : null,
  }));
  router.use((req, res, next) => {
    if (allowOrigin(req, res)) next();
  });

  const reviewer = express.Router();
  reviewer.use((_req, res, next) => {
    if (adminEnabled() !== true) return res.status(503).json({ ok: false, code: "LINK_REVIEW_UNAVAILABLE" });
    next();
  });
  reviewer.post("/session", rateLimit({ windowMs: 60_000, limit: 5 }), reviewerSession.login);
  reviewer.use(reviewerSession.protect);
  reviewer.get("/cases", async (_req, res) => {
    try {
      const cases = await getStore().listPending();
      res.json({ ok: true, cases: cases.filter(item => canParticipate(item.expressUserId)) });
    }
    catch { res.status(503).json({ ok: false, code: "LINK_REVIEW_UNAVAILABLE" }); }
  });
  reviewer.post("/cases/:id/decision", async (req, res) => {
    if (canParticipate(req.params.id) !== true) {
      return res.status(404).json({ ok: false, code: "LINK_REVIEW_NOT_FOUND" });
    }
    if (keys(req.body) !== "checkedAt,decision,firebaseUid,reason") {
      return res.status(400).json({ ok: false, code: "INVALID_REVIEW_DECISION" });
    }
    const { checkedAt, decision, firebaseUid, reason } = req.body;
    try {
      const result = await getStore().decide({
        expressUserId: req.params.id, reviewerId: req.linkReviewerId, checkedAt, decision, firebaseUid, reason,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      const status = error?.message === "INVALID_REVIEW_DECISION" ? 400
        : error?.message === "LINK_REVIEW_NOT_FOUND" ? 404
        : error?.message === "LINK_REVIEW_CONFLICT" ? 409 : 503;
      res.status(status).json({ ok: false, code: status === 503 ? "LINK_REVIEW_UNAVAILABLE" : error.message });
    }
  });
  const orderReviewer = express.Router();
  orderReviewer.use((_req, res, next) => {
    if (!adminEnabled() || !orderReviewEnabled()) return res.status(503).json({ ok: false, code: "ORDER_REVIEW_UNAVAILABLE" });
    if (req.usuarioId !== process.env.EXPRESS_FIREBASE_LINK_REVIEWER_ID || canParticipate(req.usuarioId)) {
      return res.status(403).json({ ok: false, code: "LINK_REVIEW_INDEPENDENT_REVIEWER_REQUIRED" });
    }
    next();
  });
  orderReviewer.get("/", async (_req, res) => {
    try { res.json({ ok: true, proposals: await getOrderStore().list() }); }
    catch { res.status(503).json({ ok: false, code: "ORDER_REVIEW_UNAVAILABLE" }); }
  });
  orderReviewer.post("/:id/decision", async (req, res) => {
    if (keys(req.body) !== "decision,reason,version") {
      return res.status(400).json({ ok: false, code: "INVALID_ORDER_REVIEW" });
    }
    const { decision, reason, version } = req.body;
    try {
      const proposal = await getOrderStore().decide({ id: req.params.id, reviewerId: req.usuarioId, decision, reason, version });
      res.json({ ok: true, proposal });
    } catch (error) {
      const status = error?.message === "INVALID_ORDER_REVIEW" ? 400
        : error?.message === "ORDER_REVIEW_NOT_FOUND" ? 404
        : error?.message === "ORDER_REVIEW_CONFLICT" ? 409 : 503;
      res.status(status).json({ ok: false, code: status === 503 ? "ORDER_REVIEW_UNAVAILABLE" : error.message });
    }
  });
  router.use("/admin/orders", protect, require("../middleware/auth").soloAdmin, orderReviewer);
  router.use("/admin", reviewer);

  function handle(action) {
    return async (req, res) => {
      try {
        const token = req.auth?.token;
        if (typeof token !== "string" || !token || !req.usuarioId) throw Error("INVALID_LINK_REQUEST");
        const browserBinding = hash(token);
        const store = getStore();
        const flow = createExpressFirebaseLinkReview({
          store, now, ...getProofs({ userId: req.usuarioId, tokenVersion: req.auth.decoded?.tokenVersion }),
        });
        await action({ req, res, flow, store, browserBinding });
      } catch (fault) {
        const conflict = fault?.message === "LINK_REVIEW_CONFLICT";
        res.status(conflict ? 409 : 400).json({
          ok: false, code: conflict ? "LINK_REVIEW_CONFLICT" : "INVALID_LINK_REQUEST",
        });
      }
    };
  }

  router.post("/start", protect, participantOnly, handle(async ({ req, res, flow, browserBinding }) => {
    if (keys(req.body)) throw Error("INVALID_LINK_REQUEST");
    const challenge = await flow.start({ browserBinding, expressUserId: req.usuarioId });
    res.status(201).json({ ok: true, challenge });
  }));

  router.post("/submit", protect, participantOnly, handle(async ({ req, res, flow, store, browserBinding }) => {
    const { challenge, expressPassword, firebaseToken } = req.body || {};
    if (keys(req.body) !== "challenge,expressPassword,firebaseToken" ||
        typeof challenge !== "string" || !/^[a-f0-9]{64}$/.test(challenge) ||
        typeof expressPassword !== "string" || !expressPassword.length || Buffer.byteLength(expressPassword) > 72 ||
        typeof firebaseToken !== "string" || !firebaseToken.length || firebaseToken.length > 8192) {
      throw Error("INVALID_LINK_REQUEST");
    }
    await store.reserveAttempt(hash(challenge), browserBinding, req.usuarioId);
    const result = await flow.submit({ challenge, browserBinding, expressProof: expressPassword, firebaseProof: firebaseToken });
    res.status(202).json({ ok: true, ...result });
  }));
  return router;
}

module.exports = { createExpressFirebaseLinkReviewRouter, invitedParticipant };
