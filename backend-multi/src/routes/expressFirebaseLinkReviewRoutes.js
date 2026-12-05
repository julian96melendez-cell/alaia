"use strict";

const express = require("express");
const { createHash } = require("node:crypto");
const { allowCookieWrite } = require("../middleware/cookieWriteOrigin");
const { createExpressFirebaseLinkReview } = require("../services/expressFirebaseLinkReview");
const { createExpressFirebaseLinkAuth } = require("../services/expressFirebaseLinkAuth");
const { createExpressFirebaseLinkStore } = require("../services/expressFirebaseLinkStore");
const hash = value => createHash("sha256").update(value).digest("hex");
const isEnabled = () => process.env.EXPRESS_FIREBASE_LINK_REVIEW_ENABLED === "true" &&
  Boolean(process.env.EXPRESS_FIREBASE_LINK_PROJECT_ID);
const keys = body => Object.keys(body || {}).sort().join(",");

function createExpressFirebaseLinkReviewRouter({
  enabled = isEnabled,
  protect = require("../middleware/auth").proteger,
  allowOrigin = (req, res) => allowCookieWrite(req, res, true),
  getStore = () => createExpressFirebaseLinkStore(require("../config/firebaseAdmin").firestore),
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
  router.use(protect);
  router.get("/", (req, res) => res.json({
    ok: true,
    expressEmail: typeof req.usuario?.email === "string" ? req.usuario.email : null,
  }));
  router.use((req, res, next) => {
    if (allowOrigin(req, res)) next();
  });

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

  router.post("/start", handle(async ({ req, res, flow, browserBinding }) => {
    if (keys(req.body)) throw Error("INVALID_LINK_REQUEST");
    const challenge = await flow.start({ browserBinding, expressUserId: req.usuarioId });
    res.status(201).json({ ok: true, challenge });
  }));

  router.post("/submit", handle(async ({ req, res, flow, store, browserBinding }) => {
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

module.exports = { createExpressFirebaseLinkReviewRouter };
