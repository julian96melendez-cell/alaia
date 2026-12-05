"use strict";
const express = require("express");
const { validReceipt } = require("../services/accountDeletionService");
const { ReceiptLimitError } = require("../services/accountDeletionStore");
function accountDeletionApiEnabled(env = process.env) {
  return env.ACCOUNT_DELETION_API_ENABLED === "true";
}
function accountDeletionAccess(env = process.env, now = Date.now) {
  const mode = env.ACCOUNT_DELETION_API_MODE;
  if (mode === undefined) return { allowed: () => true, restricted: false };
  if (mode !== "synthetic") return null;

  const expiresAt = Date.parse(env.ACCOUNT_DELETION_TEST_EXPIRES_AT || "");
  const uidList = (env.ACCOUNT_DELETION_TEST_UIDS || "").split(",").map(uid => uid.trim());
  if (!Number.isFinite(expiresAt) || expiresAt <= now() || uidList.length > 10 ||
      uidList.some(uid => !/^qa-5a-launch-[A-Za-z0-9_-]{8,100}$/.test(uid))) return null;

  const uids = new Set(uidList);
  return { allowed: uid => now() < expiresAt && uids.has(uid), restricted: true };
}
function createAccountDeletionRouter({
  getAuth = () => require("../config/firebaseAdmin").admin.auth(),
  getService = () => require("../services/accountDeletionService").getAccountDeletionService(),
  now = Date.now,
  isEnabled = accountDeletionApiEnabled,
  getAccess = () => accountDeletionAccess(process.env, now),
} = {}) {
  const router = express.Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store");next(); });
  const unavailable = res => res.status(503).json({ ok: false, code: "DELETION_UNAVAILABLE" });
  const requireEnabled = (_req, res, next) => {
    try {
      if (isEnabled() === true) {
        res.locals.accountDeletionAccess = getAccess();
        if (res.locals.accountDeletionAccess) return next();
      }
    } catch { /* Fail closed without exposing configuration errors. */ }
    return res.status(503).json({ ok: false, code: "ACCOUNT_DELETION_API_DISABLED" });
  };
  router.post("/deletion", requireEnabled, async (req, res) => {
    const token = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || "");
    if (!token) return res.status(401).json({ ok: false, code: "AUTH_REQUIRED" });
    let decoded;
    try { decoded = await getAuth().verifyIdToken(token[1], true); }
    catch { return res.status(401).json({ ok: false, code: "AUTH_REQUIRED" }); }
    if (!decoded || typeof decoded.uid !== "string" || !decoded.uid) return res.status(401).json({ ok: false, code: "AUTH_REQUIRED" });
    const age = now() / 1000 - decoded.auth_time;
    // Refreshing a token alone does not refresh auth_time.
    if (!Number.isSafeInteger(decoded.auth_time) || decoded.auth_time <= 0 || !Number.isFinite(age) || age < -30 || age > 300) return res.status(401).json({ ok: false, code: "RECENT_AUTH_REQUIRED" });
    const body = req.body || {};
    if (Object.keys(body).sort().join(",") !== "confirmation,receipt" || body.confirmation !== true || !validReceipt(body.receipt)) return res.status(400).json({ ok: false, code: "CONFIRMATION_REQUIRED" });
    try {
      if (!res.locals.accountDeletionAccess.allowed(decoded.uid)) {
        return res.status(403).json({ ok: false, code: "ACCOUNT_DELETION_TEST_RESTRICTED" });
      }
      const result = await getService().request(decoded.uid, body.receipt);
      return res.status(result.status === "completed" ? 200 : 202).json({ ok: true, ...result });
    } catch (error) {
      if (error instanceof ReceiptLimitError) return res.status(409).json({ ok: false, code: "DELETION_RECEIPT_LIMIT" });
      return unavailable(res);
    }
  });
  // This narrow capability only resumes the exact deletion already confirmed.
  // It never accepts a UID and never exposes profile or financial data.
  router.post("/deletion/resume", requireEnabled, async (req, res) => {
    const body = req.body || {};
    if (Object.keys(body).join(",") !== "receipt" || !validReceipt(body.receipt)) return res.status(400).json({ ok: false, code: "INVALID_RECEIPT" });
    try {
      const access = res.locals.accountDeletionAccess;
      const service = getService();
      const result = access.restricted
        ? await service.resume(body.receipt, access.allowed)
        : await service.resume(body.receipt);
      if (!result) return res.status(404).json({ ok: false, code: "DELETION_NOT_FOUND" });
      return res.status(result.status === "completed" ? 200 : 202).json({ ok: true, ...result });
    } catch { return unavailable(res); }
  });
  return router;
}
module.exports = { createAccountDeletionRouter, accountDeletionApiEnabled, accountDeletionAccess };
