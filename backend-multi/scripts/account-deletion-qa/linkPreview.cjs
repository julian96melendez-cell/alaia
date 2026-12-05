"use strict";

const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const { rateLimit } = require("express-rate-limit");
const Usuario = require("../../src/models/Usuario");
const { generarTokens } = require("../../src/services/authService");
const { createExpressFirebaseLinkReviewRouter } = require("../../src/routes/expressFirebaseLinkReviewRoutes");

const origin = process.env.CORS_ALLOWED_ORIGINS || "";
const email = "qa-order-reject-admin@example.invalid";

async function mountLinkPreview(app) {
  if (process.env.EXPRESS_FIREBASE_LINK_REVIEW_ENABLED !== "true") return;
  const password = process.env.QA_LINK_ADMIN_PASSWORD;
  if (process.env.EXPRESS_FIREBASE_LINK_PROJECT_ID !== "qa-5a-deletion-261204" ||
      !/^https:\/\/alaia-[a-z0-9]+-julian96melendez-1821s-projects\.vercel\.app$/.test(origin) ||
      process.env.ACCOUNT_DELETION_API_ENABLED !== "false" ||
      process.env.EXPRESS_FIREBASE_LINK_ADMIN_REVIEW_ENABLED !== "true" ||
      typeof password !== "string" || password.length < 24 ||
      !process.env.JWT_SECRET || !process.env.JWT_REFRESH_SECRET) throw Error("Unexpected link-preview environment");

  let user = await Usuario.findOne({ email }).select("+password");
  if (!user) user = await Usuario.create({ nombre: "Administrador de prueba", email, password, rol: "admin" });
  if (user.rol !== "admin" || !await user.compararPassword(password)) throw Error("Synthetic Express fixture mismatch");
  const privateApi = express.Router();
  privateApi.use((req, res, next) => req.get("Origin") === origin ? next() : res.sendStatus(403));
  privateApi.use(cors({ origin, credentials: true, methods: ["GET", "POST"], allowedHeaders: ["Content-Type"] }));
  privateApi.use(rateLimit({ windowMs: 60000, limit: 20, validate: { trustProxy: false } }));
  privateApi.use(cookieParser(), express.json({ limit: "12kb" }));
  privateApi.post("/auth/login", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      if (req.body?.email !== email || typeof req.body?.password !== "string" ||
          Buffer.byteLength(req.body.password) > 72 || !await user.compararPassword(req.body.password)) {
        return res.status(401).json({ ok: false });
      }
      const { accessToken } = generarTokens(user);
      res.cookie("alaia_access_token", accessToken, {
        httpOnly: true, secure: true, sameSite: "none", path: "/", maxAge: 15 * 60 * 1000,
      });
      return res.json({ ok: true, data: { usuario: { id: String(user._id), nombre: user.nombre, email, rol: user.rol } } });
    } catch { return res.status(503).json({ ok: false }); }
  });
  privateApi.use("/express-firebase-link-review", createExpressFirebaseLinkReviewRouter({
    orderReviewEnabled: () => process.env.EXPRESS_FIREBASE_ORDER_REVIEW_ENABLED === "true",
  }));
  app.use("/api", privateApi);
}

module.exports = { mountLinkPreview };
