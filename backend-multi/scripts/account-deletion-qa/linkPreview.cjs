"use strict";

const express = require("express");
const { createHash } = require("node:crypto");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const cookieParser = require("cookie-parser");
const { rateLimit } = require("express-rate-limit");
const Usuario = require("../../src/models/Usuario");
const { generarTokens } = require("../../src/services/authService");
const { createExpressFirebaseLinkReviewRouter, invitedParticipant } = require("../../src/routes/expressFirebaseLinkReviewRoutes");

const origin = process.env.CORS_ALLOWED_ORIGINS || "";
const groups = ["b", "d", "outside"];
const fixtureEmails = groups.map(group => `qa-scoped-full-${group}@example.invalid`);

async function mountLinkPreview(app) {
  if (process.env.EXPRESS_FIREBASE_LINK_REVIEW_ENABLED !== "true") return;
  const reviewerId = process.env.EXPRESS_FIREBASE_LINK_REVIEWER_ID;
  const passwords = JSON.parse(process.env.QA_LINK_PARTICIPANT_PASSWORD || "{}");
  if (process.env.EXPRESS_FIREBASE_LINK_PROJECT_ID !== "qa-5a-deletion-261204" ||
      !/^https:\/\/(?:alaia|5a-cuenta)-[a-z0-9]+-julian96melendez-1821s-projects\.vercel\.app$/.test(origin) ||
      process.env.ACCOUNT_DELETION_API_ENABLED !== "false" ||
      process.env.EXPRESS_FIREBASE_LINK_ADMIN_REVIEW_ENABLED !== "true" ||
      process.env.EXPRESS_FIREBASE_ORDER_REVIEW_ENABLED !== "false" ||
      !/^[a-f0-9]{24}$/.test(reviewerId || "") ||
      groups.some(group => typeof passwords[group] !== "string" || passwords[group].length < 24) ||
      new Set(groups.map(group => passwords[group])).size !== groups.length ||
      !process.env.JWT_SECRET || !process.env.JWT_REFRESH_SECRET) throw Error("Unexpected link-preview environment");

  const users = new Map();
  for (const [index, email] of fixtureEmails.entries()) {
    const group = groups[index];
    const password = passwords[group];
    // Instance-local MongoDB starts empty on every deploy. Key fixtures by test
    // run and role so a restart keeps the Express ID used in Firestore.
    const id = createHash("sha256").update(`5a-qa-link:${reviewerId}:${group}`).digest("hex").slice(0, 24);
    let user = await Usuario.findById(id).select("+password");
    if (!user) user = await Usuario.create({ _id: id, nombre: "Cuenta web de prueba", email, password, rol: "admin" });
    if (user.email !== email || user.rol !== "admin" || !await user.compararPassword(password)) {
      throw Error("Synthetic Express fixture mismatch");
    }
    users.set(email, user);
  }
  const invitedIds = fixtureEmails.slice(0, 2).map(email => String(users.get(email)._id)).join(",");
  const reviewerPassword = process.env.QA_LINK_REVIEWER_PASSWORD;
  if (invitedParticipant(reviewerId, invitedIds) ||
      typeof reviewerPassword !== "string" || reviewerPassword.length < 24 ||
      Object.values(passwords).includes(reviewerPassword) || await Usuario.exists({ _id: reviewerId })) {
    throw Error("Expected a separate reviewer with no general Express account");
  }
  const reviewer = require("../../src/config/firebaseAdmin").firestore.collection("expressFirebaseLinkReviewers").doc(reviewerId);
  const existing = await reviewer.get();
  if (!existing.exists) {
    await reviewer.create({
      email: "qa-scoped-reviewer@example.invalid", emailVerified: true, active: true,
      passwordHash: await bcrypt.hash(reviewerPassword, 10), version: 1, assignedUntil: Date.now() + 60 * 60_000,
    });
  }
  const privateApi = express.Router();
  privateApi.use((req, res, next) => req.get("Origin") === origin ? next() : res.sendStatus(403));
  privateApi.use(cors({ origin, credentials: true, methods: ["GET", "POST"], allowedHeaders: ["Content-Type"] }));
  privateApi.use(rateLimit({ windowMs: 60000, limit: 20, validate: { trustProxy: false } }));
  privateApi.use(cookieParser(), express.json({ limit: "12kb" }));
  privateApi.post("/auth/login", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const user = users.get(req.body?.email);
      if (!user || typeof req.body?.password !== "string" ||
          Buffer.byteLength(req.body.password) > 72 || !await user.compararPassword(req.body.password)) {
        return res.status(401).json({ ok: false });
      }
      const { accessToken } = generarTokens(user);
      res.cookie("alaia_access_token", accessToken, {
        httpOnly: true, secure: true, sameSite: "none", path: "/", maxAge: 15 * 60 * 1000,
      });
      return res.json({ ok: true, data: { usuario: { id: String(user._id), nombre: user.nombre, email: user.email, rol: user.rol } } });
    } catch { return res.status(503).json({ ok: false }); }
  });
  privateApi.use("/express-firebase-link-review", createExpressFirebaseLinkReviewRouter({
    canParticipate: id => invitedParticipant(id, invitedIds),

  }));
  app.use("/api", privateApi);
}

module.exports = { mountLinkPreview };
