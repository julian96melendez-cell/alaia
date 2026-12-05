"use strict";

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
module.exports = { accountDeletionApiEnabled, accountDeletionAccess };
