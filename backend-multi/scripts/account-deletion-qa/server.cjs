"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createConnection } = require("node:net");

const mongoUrl = "mongodb://127.0.0.1:27021/5a_account_deletion_qa";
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
  assert.equal(process.env.EXPRESS_FIREBASE_LINK_PROJECT_ID, "qa-5a-deletion-261204");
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
    "--wiredTigerCacheSizeGB", "0.25", "--logpath", join(scratch, "mongod.log"),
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
    app = spawn(process.execPath, [require.resolve("./fullLinkPreview.cjs")], {
      stdio: "inherit", env: { ...process.env, MONGO_URI: mongoUrl },
    });
    app.once("exit", code => { process.exitCode = code || 0; mongo.kill(); });
  } catch (error) {
    stop();
    throw error;
  }
}

main().catch(error => {
  console.error("Temporary MongoDB for 5A QA failed", error.name);
  process.exitCode = 1;
});
