"use strict";
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { mkdtempSync, mkdirSync, readFileSync, rmSync } = require("node:fs");
const { once } = require("node:events");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const express = require("express");
const { MongoClient, ObjectId, BSON } = require("mongodb");
const { createAccountDeletionRouter } = require("../../src/routes/accountDeletionRoutes");
const { createMongoOrderInventoryGuard } = require("../../src/services/accountDeletionMongoGuard");
const { createLegacyAccountReviewReader, unattributedOrderFilter } = require("../../src/services/accountDeletionLegacyOrderGuard");
const { createDeletionData } = require("../../src/services/accountDeletionData");

const project = "qa-5a-deletion-261204";
const database = "qa_render_account_review_only";
const mongoPort = 27021;
const archive = "mongodb-linux-x86_64-debian12-8.0.12.tgz";
const checksum = "6afc35ae5623b302deeaeace63981f685d775d8b1bcd2dbe8d4077f9f21267c8";
const hex = bytes => createHash("sha256").update(bytes).digest("hex");
const accounts = [];
let stage = "isolation";

async function identity(method, payload) {
  const url = new URL("https://identitytoolkit.googleapis.com/v1/accounts:" + method);
  url.searchParams.set("key", process.env.QA_FIREBASE_WEB_API_KEY);
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(12000) });
  if (!response.ok) {
    const error = (await response.json().catch(() => null))?.error?.message;
    const reason = typeof error === "string" && /^[A-Z_]{1,60}$/.test(error) ? error : String(response.status);
    throw Error(method + "_" + reason);
  }
  return response.json();
}

async function createAccount() {
  const result = await identity("signUp", { email: "render-inventory-" + randomUUID() + "@example.invalid",
    password: "Qa!" + randomUUID(), returnSecureToken: true });
  const claims = JSON.parse(Buffer.from(result.idToken.split(".")[1], "base64url"));
  assert.equal(claims.aud, project);
  assert.equal(claims.iss, "https://securetoken.google.com/" + project);
  assert.equal(claims.sub, result.localId);
  accounts.push({ uid: result.localId, token: result.idToken });
  return result.localId;
}

async function stopMongo(mongo) {
  if (!mongo || mongo.exitCode !== null || mongo.signalCode !== null) return;
  const stopped = once(mongo, "exit");
  mongo.kill("SIGTERM");
  await Promise.race([stopped, delay(4000, null, { ref: false })]);
  if (mongo.exitCode === null && mongo.signalCode === null) { mongo.kill("SIGKILL"); await stopped; }
}

async function runQa() {
  if (process.env.RENDER_SERVICE_ID !== "srv-dcb4nibrjlhs73c12nd0") throw Error("RENDER_SERVICE_MISMATCH");
  if (process.env.QA_FIREBASE_PROJECT !== project) throw Error("FIREBASE_PROJECT_MISMATCH");
  if (process.env.ACCOUNT_DELETION_API_ENABLED !== "false") throw Error("DELETION_API_MUST_BE_OFF");
  if (!process.env.QA_FIREBASE_WEB_API_KEY) throw Error("FIREBASE_WEB_CONFIG_MISSING");
  const scratch = mkdtempSync(join(tmpdir(), "5a-per-account-qa-"));
  let mongo, client;
  try {
    stage = "mongo-start";
    const dataPath = join(scratch, "data");
    mkdirSync(dataPath);
    execFileSync("curl", ["-fsS", "--max-time", "90", "-o", archive, "https://fastdl.mongodb.org/linux/" + archive], { cwd: scratch });
    assert.equal(hex(readFileSync(join(scratch, archive))), checksum);
    execFileSync("tar", ["-xzf", archive, "--strip-components=2", archive.slice(0, -4) + "/bin/mongod"], { cwd: scratch });
    mongo = spawn(join(scratch, "mongod"), ["--bind_ip", "127.0.0.1", "--port", String(mongoPort), "--dbpath", dataPath,
      "--wiredTigerCacheSizeGB", "0.25", "--logpath", join(scratch, "mongod.log")], { stdio: "ignore" });
    client = new MongoClient("mongodb://127.0.0.1:" + mongoPort, { directConnection: true, serverSelectionTimeoutMS: 10000 });
    await client.connect();
    const db = client.db(database);
    const collection = db.collection("ordens");
    const orderId = new ObjectId();
    await collection.insertMany([{ _id: orderId, usuario: "synthetic-express-a" }, { usuario: "synthetic-express-b" }]);
    const before = await collection.find().toArray();
    const raw = await collection.find(unattributedOrderFilter(), { raw: true }).toArray();
    const exclusions = raw.map(bytes => ({
      orderId: BSON.deserialize(bytes)._id.toHexString(), snapshotSha256: hex(bytes), evidenceSha256: hex("synthetic fixture"),
    }));
    stage = "firebase-accounts";
    const eligible = await createAccount();
    const uncertain = await createAccount();
    const unreviewed = await createAccount();
    const auth = { async getUser(uid) {
      const entry = accounts.find(account => account.uid === uid);
      assert.ok(entry);
      const result = await identity("lookup", { idToken: entry.token });
      const user = result.users?.find(item => item.localId === uid);
      assert.ok(user?.createdAt);
      return { uid, metadata: { creationTime: new Date(Number(user.createdAt)).toISOString() } };
    } };
    stage = "account-guard";
    const manifest = { version: 1, firebaseProject: project, mongoDatabase: database, accounts: {
      [eligible]: { createdAt: (await auth.getUser(eligible)).metadata.creationTime, excludedOrders: exclusions },
      [uncertain]: { createdAt: (await auth.getUser(uncertain)).metadata.creationTime, excludedOrders: exclusions.slice(0, 1) },
    } };
    await auth.getUser(unreviewed);
    const getAccountReview = createLegacyAccountReviewReader({ manifestJson: JSON.stringify(manifest), projectId: project, auth });
    const connection = { readyState: 1, db };
    const model = { db: connection, collection: { name: "ordens" },
      exists: filter => ({ maxTimeMS: maxTimeMS => collection.findOne(filter, { maxTimeMS }) }),
    };
    const guard = createMongoOrderInventoryGuard({ getConnection: () => connection, getOrderModel: () => model, getAccountReview });
    const deletion = createDeletionData({ auth, mongoOrderInventoryVerified: guard,
      db: { collection: () => assert.fail("review must stop before Firestore") },
      hasMongoOrders: () => assert.fail("review must stop before cleanup"),
    });
    assert.equal(await guard(eligible, "review"), true);
    assert.deepEqual(await deletion.purge(uncertain), { review: "DATA_INVENTORY_REVIEW" });
    assert.equal(await deletion.review(uncertain), "DATA_INVENTORY_REVIEW");
    assert.equal(await deletion.review(unreviewed), "DATA_INVENTORY_REVIEW");
    assert.deepEqual(await collection.find().toArray(), before);
    await collection.updateOne({ _id: orderId }, { $set: { usuario: "synthetic-changed" } });
    assert.equal(await deletion.review(eligible), "DATA_INVENTORY_REVIEW");
    return { firebaseProject: project, syntheticAccounts: accounts.length, eligible: "inventory_verified",
      uncertain: "DATA_INVENTORY_REVIEW", unreviewed: "DATA_INVENTORY_REVIEW",
      changedOrder: "DATA_INVENTORY_REVIEW", apiEnabled: false };
  } finally {
    const deleted = await Promise.allSettled(accounts.map(entry => identity("delete", { idToken: entry.token })));
    console.log("QA synthetic identity cleanup:", deleted.filter(item => item.status === "fulfilled").length + "/" + accounts.length);
    if (client) await client.close();
    await stopMongo(mongo);
    rmSync(scratch, { recursive: true, force: true });
    assert.ok(deleted.every(item => item.status === "fulfilled"), "Synthetic identity cleanup incomplete");
  }
}

(async () => {
  let result;
  try {
    result = { status: "pass", ...await runQa(), syntheticAccountsRemoved: accounts.length };
  } catch (error) {
    const reason = /^(?:(?:signUp|lookup|delete)_)?[A-Z_0-9]{1,60}$/.test(error.message) ? error.message : error.name;
    result = { status: "failed", stage, reason };
  }
  console.log("5A Render QA", JSON.stringify(result));
  const app = express();
  app.get("/health", (_request, response) => response.json(result));
  app.use("/api/account", createAccountDeletionRouter({
    getAuth: () => assert.fail("Disabled route reached Firebase"),
    getService: () => assert.fail("Disabled route reached the deletion service"),
  }));
  app.listen(process.env.PORT, "0.0.0.0");
})();
