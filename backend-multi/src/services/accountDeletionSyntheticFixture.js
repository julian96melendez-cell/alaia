"use strict";

const { accountDeletionApiEnabled, accountDeletionAccess } = require("../config/accountDeletionAccess");

function createSyntheticFixtureVerifier(auth, env = process.env, now = Date.now) {
  return async (uid, { identityPending = false } = {}) => {
    const creationMillis = env.ACCOUNT_DELETION_TEST_FIXTURE_CREATED_AT_MS;
    const access = accountDeletionAccess(env, now);
    if (!accountDeletionApiEnabled(env) || !access?.restricted || !access.allowed(uid) ||
        uid !== env.ACCOUNT_DELETION_TEST_FIXTURE_UID ||
        !/^qa-5a-launch-eligible-[0-9a-f]{12}$/.test(uid) ||
        !/^\d{13}$/.test(creationMillis || "")) return false;

    let identity;
    try {
      identity = await auth.getUser(uid);
    } catch (error) {
      // The identity checkpoint is written after personal data cleanup. This
      // permits recovery if Auth deletion succeeded but its acknowledgement did not.
      return identityPending && error.code === "auth/user-not-found" && access.allowed(uid);
    }
    return access.allowed(uid) && identity.uid === uid && identity.email === uid + "@example.invalid" &&
      identity.emailVerified === true && Date.parse(identity.metadata?.creationTime) === Math.floor(Number(creationMillis) / 1000) * 1000;
  };
}
module.exports = { createSyntheticFixtureVerifier };
