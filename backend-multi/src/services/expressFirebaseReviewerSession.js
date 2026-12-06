"use strict";

const { createHmac } = require("node:crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const COOKIE = "fivea_link_reviewer_session";
const PATH = "/api/express-firebase-link-review/admin";
const AUDIENCE = "5a-express-firebase-link-review";
const ID = /^[a-f0-9]{24}$/;
const MAX_AGE = 15 * 60 * 1000;

function createExpressFirebaseReviewerSession({
  getAssignment = async id => (await require("../config/firebaseAdmin").firestore
    .collection("expressFirebaseLinkReviewers").doc(id).get()).data(),
  getReviewerId = () => process.env.EXPRESS_FIREBASE_LINK_REVIEWER_ID,
  getSecret = () => process.env.JWT_SECRET,
  getParticipantId,
  now = Date.now,
} = {}) {
  function key() {
    const secret = getSecret();
    if (!secret) throw Error("Missing reviewer session key");
    return createHmac("sha256", secret).update(AUDIENCE).digest();
  }

  async function assignment(id) {
    const participantId = getParticipantId();
    if (typeof id !== "string" || !ID.test(id) || id !== getReviewerId() ||
        typeof participantId !== "string" || !ID.test(participantId) || id === participantId) return null;
    const record = await getAssignment(id);
    return record?.active === true && record.emailVerified === true &&
      Array.isArray(record.allowedExpressIds) && record.allowedExpressIds.length === 1 &&
      record.allowedExpressIds[0] === participantId &&
      typeof record.email === "string" && typeof record.passwordHash === "string" &&
      Number.isSafeInteger(record.version) && Number.isSafeInteger(record.assignedUntil) &&
      record.assignedUntil > now() ? record : null;
  }

  return {
    async login(req, res) {
      const { email, password } = req.body || {};
      if (typeof email !== "string" || email.length > 254 || typeof password !== "string" ||
          !password || Buffer.byteLength(password) > 72) return res.sendStatus(401);
      try {
        const id = getReviewerId();
        const record = await assignment(id);
        if (!record || email.trim().toLowerCase() !== record.email || !await bcrypt.compare(password, record.passwordHash)) {
          return res.sendStatus(401);
        }
        const ttl = Math.min(MAX_AGE, record.assignedUntil - now());
        if (ttl < 1000) return res.sendStatus(401);
        const token = jwt.sign({ version: record.version }, key(), {
          subject: id, audience: AUDIENCE, algorithm: "HS256", expiresIn: Math.floor(ttl / 1000),
        });
        res.cookie(COOKIE, token, { httpOnly: true, secure: true, sameSite: "none", path: PATH, maxAge: ttl });
        return res.json({ ok: true });
      } catch { return res.sendStatus(503); }
    },

    async protect(req, res, next) {
      const token = req.cookies?.[COOKIE];
      if (typeof token !== "string" || !token) return res.sendStatus(401);
      try {
        const claims = jwt.verify(token, key(), { algorithms: ["HS256"], audience: AUDIENCE });
        const record = await assignment(claims.sub);
        if (!record || record.version !== claims.version) return res.sendStatus(403);
        req.linkReviewerId = claims.sub;
      } catch { return res.sendStatus(401); }
      return next();
    },
  };
}

module.exports = { createExpressFirebaseReviewerSession };
