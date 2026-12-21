"use strict";

const express = require("express");
const { createHash, randomUUID } = require("node:crypto");

const categories = new Set(["privacy_request", "deletion_review", "payment_dispute", "persistent_failure"]);
const actions = new Map([
  ["acknowledge", { from: ["open"], to: "acknowledged", reasons: ["received"] }],
  ["follow_up", { from: ["acknowledged"], to: "acknowledged", reasons: ["waiting_for_customer", "routed_to_specialist"] }],
  ["close", { from: ["acknowledged"], to: "closed", reasons: ["resolved", "routed_to_specialist"] }],
]);
const referencePattern = /^[a-f0-9]{32}$/;
const pageSize = 25;
const dayMs = 86400000;
const maxPilotDurationMs = 30 * 60 * 1000;

function supportDeletionCoexistenceAllowed(env) {
  return env.ACCOUNT_DELETION_API_ENABLED === "false" ||
    (env.ACCOUNT_DELETION_API_ENABLED === "true" &&
      env.ASSISTANT_SUPPORT_ALLOW_WITH_ACCOUNT_DELETION === "true" &&
      env.ACCOUNT_DELETION_ORDER_WRITERS_COORDINATED === "true" &&
      env.ALAIA_FINANCIAL_OPERATIONS_ENABLED === "false");
}

function pilotWindowOpen(env, at) {
  const start = Date.parse(env.ASSISTANT_SUPPORT_PILOT_STARTS_AT ?? "");
  const end = Date.parse(env.ASSISTANT_SUPPORT_PILOT_EXPIRES_AT ?? "");
  return Number.isFinite(start) && Number.isFinite(end) &&
    new Date(start).toISOString() === env.ASSISTANT_SUPPORT_PILOT_STARTS_AT &&
    new Date(end).toISOString() === env.ASSISTANT_SUPPORT_PILOT_EXPIRES_AT &&
    end > start && end - start <= maxPilotDurationMs && at >= start && at < end;
}

function createAssistantSupportRouter({ env = process.env, auth, intake, inbox, grants, audit, now = Date.now, production = false }) {
  const router = express.Router();
  const unavailable = res => res.status(503).json({ ok: false, code: "HANDOFF_UNAVAILABLE" });
  const publicPhase = () => production && env.ASSISTANT_SUPPORT_PHASE === "public";
  const pilotClosed = () => production && env.ASSISTANT_SUPPORT_PHASE === "pilot" && !pilotWindowOpen(env, now());
  const recordScope = () => production ? { supportScope: publicPhase() ? "public" : { $ne: "public" } } : {};
  const invalid = res => res.status(400).json({ ok: false, code: "HANDOFF_INPUT_INVALID" });
  const forbidden = res => res.status(403).json({ ok: false, code: "HANDOFF_FORBIDDEN" });
  const ownsFields = (body, fields) => body && !Array.isArray(body) &&
    Object.keys(body).length === fields.length && fields.every(key => Object.hasOwn(body, key));

  router.use(async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const flag = req.method === "POST" && req.path === "/" ? "INTAKE" : "INBOX";
    const project = production ? "shiboapp-7ec65" : env.GCLOUD_PROJECT;
    const enabled = production
      ? env.NODE_ENV === "production" && env["ASSISTANT_SUPPORT_" + flag] === "true" &&
        supportDeletionCoexistenceAllowed(env) &&
        !env.FIREBASE_AUTH_EMULATOR_HOST && !env.FIRESTORE_EMULATOR_HOST &&
        (env.ASSISTANT_SUPPORT_PHASE === "public" ||
          (env.ASSISTANT_SUPPORT_PHASE === "pilot" && pilotWindowOpen(env, now())))
      : env.NODE_ENV === "test" && env["ASSISTANT_SUPPORT_QA_" + flag] === "true" &&
        /^demo-5a-[a-z0-9-]+$/.test(project ?? "") &&
        /^127\.0\.0\.1:\d+$/.test(env.FIREBASE_AUTH_EMULATOR_HOST ?? "");
    if (!enabled || auth?.app.options.projectId !== project) return unavailable(res);
    try {
      const token = /^Bearer ([^\s]+)$/.exec(req.headers.authorization ?? "");
      const identity = token && await auth.verifyIdToken(token[1], true);
      if (identity?.aud === project && identity.uid) {
        if (production && env.ASSISTANT_SUPPORT_PHASE === "pilot") {
          if (pilotClosed()) return unavailable(res);
          const pilotUids = (env.ASSISTANT_SUPPORT_PILOT_UIDS ?? "").split(",").map(uid => uid.trim()).filter(Boolean);
          if (!pilotUids.includes(identity.uid)) return forbidden(res);
        }
        if (publicPhase() && flag === "INBOX" && identity.email_verified !== true) return forbidden(res);
        res.locals.uid = identity.uid;
        return next();
      }
    } catch {
      // Authentication errors do not disclose whether an identity exists.
    }
    return res.status(401).json({ ok: false, code: "AUTH_REQUIRED" });
  });

  router.post("/", async (req, res) => {
    if (!ownsFields(req.body, ["category"]) || !categories.has(req.body.category)) return invalid(res);
    const { uid } = res.locals;
    const { category } = req.body;
    const createdAt = new Date(now());
    const keyParts = [uid, category, createdAt.toISOString().slice(0, 10)];
    if (publicPhase()) keyParts.push("public");
    const key = createHash("sha256").update(JSON.stringify(keyParts)).digest("hex");
    try {
      const scope = { _id: key, ...recordScope() };
      if (pilotClosed()) return unavailable(res);
      await intake.updateOne(scope, { $setOnInsert: {
        ...(production ? { supportScope: publicPhase() ? "public" : "pilot" } : {}),
        uid, category, createdAt, reference: randomUUID().replaceAll("-", ""),
        status: "open", updatedAt: createdAt, version: 0,
      } }, { upsert: true }).catch(error => {
        if (error.code !== 11000) throw error;
      });
      const saved = await intake.findOne(scope, { projection: { reference: 1 } });
      if (!saved) return unavailable(res);
      return res.status(202).json({ ok: true, reference: saved.reference });
    } catch {
      return unavailable(res);
    }
  });

  async function reviewer(uid, at) {
    return grants.findOne({ _id: uid, ...recordScope(), role: { $in: ["owner", "delegate"] }, revokedAt: null, expiresAt: { $gt: at } });
  }

  router.get("/inbox", async (req, res) => {
    const after = req.query.after;
    if (after !== undefined && (typeof after !== "string" || !referencePattern.test(after))) return invalid(res);
    const { uid } = res.locals;
    const at = new Date(now());
    try {
      const grant = await reviewer(uid, at);
      if (!grant) return forbidden(res);
      const scope = { ...recordScope(), ...(grant.role === "owner" ? {} : { assignedTo: uid }) };
      const records = await inbox.find({ ...scope, ...(after ? { reference: { $gt: after } } : {}) }, {
        projection: { _id: 0, reference: 1, category: 1, status: 1, createdAt: 1, updatedAt: 1, assignedTo: 1 },
      }).sort({ reference: 1 }).limit(pageSize + 1).toArray();
      const cases = records.slice(0, pageSize);
      if (pilotClosed()) return unavailable(res);
      await audit.insertOne({ ...(production ? { supportScope: publicPhase() ? "public" : "pilot" } : {}), actor: uid, action: "list", references: cases.map(row => row.reference), at, result: "allowed", expiresAt: new Date(+at + 30 * dayMs) });
      return res.json({ ok: true, cases, next: records.length > pageSize ? cases.at(-1).reference : null,
        canAssign: grant.role === "owner" });
    } catch {
      return unavailable(res);
    }
  });

  router.patch("/inbox/:reference", async (req, res) => {
    const { reference } = req.params;
    const { uid } = res.locals;
    const at = new Date(now());
    const command = req.body ?? {};
    const action = actions.get(command.action);
    const assignment = command.action === "assign";
    if (!referencePattern.test(reference) || (assignment
      ? !ownsFields(command, ["action", "assignedTo"]) || typeof command.assignedTo !== "string" || !command.assignedTo || command.assignedTo.length > 128
      : !ownsFields(command, ["action", "reason"]) || !action?.reasons.includes(command.reason))) return invalid(res);
    try {
      const grant = await reviewer(uid, at);
      if (!grant || (assignment && grant.role !== "owner")) return forbidden(res);
      if (assignment && (await reviewer(command.assignedTo, at))?.role !== "delegate") return invalid(res);
      const scope = { reference, ...recordScope(), ...(grant.role === "delegate" ? { assignedTo: uid } : {}) };
      const current = await inbox.findOne(scope, { projection: { status: 1, version: 1 } });
      if (!current) return res.status(404).json({ ok: false, code: "CASE_UNAVAILABLE" });
      if (current.status === "closed" || (!assignment && !action.from.includes(current.status))) {
        return res.status(409).json({ ok: false, code: "CASE_TRANSITION_INVALID" });
      }
      const change = assignment ? { assignedTo: command.assignedTo } : { status: action.to };
      if (action?.to === "closed") change.expiresAt = new Date(+at + 90 * dayMs);
      // Bind the state change and its audit record to the same atomic write.
      if (pilotClosed()) return unavailable(res);
      const result = await inbox.updateOne({ ...scope, version: current.version }, {
        $set: { ...change, updatedAt: at },
        $inc: { version: 1 },
        $push: { history: { actor: uid, action: command.action, reason: assignment ? "delegated" : command.reason, at, result: "applied", ...(assignment ? { assignedTo: command.assignedTo } : {}) } },
      });
      if (!result.modifiedCount) return res.status(409).json({ ok: false, code: "CASE_CHANGED" });
      return res.json({ ok: true, reference, status: change.status ?? current.status });
    } catch {
      return unavailable(res);
    }
  });

  return router;
}

module.exports = { createAssistantSupportRouter, pilotWindowOpen, supportDeletionCoexistenceAllowed };
