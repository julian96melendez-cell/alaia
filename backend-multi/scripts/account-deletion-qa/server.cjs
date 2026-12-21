"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createConnection } = require("node:net");
const express = require("express");

const mongoUrl = "mongodb://127.0.0.1:27021";
const archive = "mongodb-linux-x86_64-debian12-8.0.12.tgz";
const checksum = "6afc35ae5623b302deeaeace63981f685d775d8b1bcd2dbe8d4077f9f21267c8";

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  assert.equal(result.status, 0, command + " failed");
}

function waitForMongo() {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    function probe() {
      const socket = createConnection({ host: "127.0.0.1", port: 27021 });
      socket.once("connect", () => { socket.destroy(); resolve(); });
      socket.once("error", () => {
        if (++attempts < 40) setTimeout(probe, 250);
        else reject(Error("Temporary MongoDB failed to start"));
      });
    }
    probe();
  });
}

async function main() {
  assert.equal(process.platform + "/" + process.arch, "linux/x64");
  assert.equal(process.env.RENDER_SERVICE_ID, "srv-dc9pu0uk1f9s73fo8m60");
  assert.equal(process.env.ACCOUNT_DELETION_API_ENABLED, "false");
  assert.equal(process.env.QA_FIREBASE_PROJECT, "qa-5a-deletion-261204");
  assert.equal(process.env.ALAIA_FINANCIAL_OPERATIONS_ENABLED, "false");
  assert.ok(process.env.QA_FIREBASE_WEB_API_KEY);
  assert.ok(!process.env.FIREBASE_AUTH_EMULATOR_HOST && !process.env.FIRESTORE_EMULATOR_HOST);
  assert.equal(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON).project_id, "qa-5a-deletion-261204");
  const scratch = mkdtempSync(join(tmpdir(), "5a-mongo-"));
  const dbpath = join(scratch, "data");
  mkdirSync(dbpath);
  const cleanup = () => rmSync(scratch, { recursive: true, force: true });
  run("curl", ["-fsS", "--max-time", "90", "-o", archive, "https://fastdl.mongodb.org/linux/" + archive], scratch);
  const hash = spawnSync("sha256sum", [archive], { cwd: scratch, encoding: "utf8" });
  assert.equal(hash.status, 0);
  assert.equal(hash.stdout.split(/\s/)[0], checksum);
  run("tar", ["-xzf", archive, "--strip-components=2", archive.slice(0, -4) + "/bin/mongod"], scratch);
  const mongo = spawn(join(scratch, "mongod"), [
    "--bind_ip", "127.0.0.1", "--port", "27021", "--dbpath", dbpath,
    "--auth", "--wiredTigerCacheSizeGB", "0.25", "--logpath", join(scratch, "mongod.log"),
  ]);
  let app;
  function stop() {
    if (app) app.kill();
    mongo.kill();
  }
  mongo.once("exit", () => { if (app) app.kill(); cleanup(); });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await waitForMongo();
    app = spawn(process.execPath, ["--test", require.resolve("./coexistence.integration.cjs")], {
      stdio: "inherit", env: { ...process.env, FIVEA_SUPPORT_COEXISTENCE_QA: "true",
        SUPPORT_COEXISTENCE_MONGO_URI: mongoUrl },
    });
    const code = await new Promise(resolve => app.once("exit", resolve));
    app = null;
    mongo.kill();
    assert.equal(code, 0);
    const status = express();
    status.disable("x-powered-by");
    // Only the result is available externally; the live integration endpoints use loopback.
    status.get("/healthz", (_req, res) => res.json({
      ok: true, environment: "5a-support-coexistence-qa", candidate: "362fb2373df4deec44c8fae82d8eab27c67ea1ad",
      integration: "passed", deletion: "off", support: "off",
    }));
    status.listen(Number(process.env.PORT || 10000), "0.0.0.0");
  } catch (error) {
    stop();
    throw error;
  }
}

main().catch(error => {
  console.error("Temporary MongoDB for 5A QA failed", error.name);
  process.exitCode = 1;
});
