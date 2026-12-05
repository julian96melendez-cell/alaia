"use strict";

const denied = () => Error("INVALID_LINK_REQUEST");

function createExpressFirebaseLinkAuth({ findUser, getFirebaseAuth, firebaseProjectId, expressSession, now = Date.now }) {
  return {
    async verifyExpress(password, binding) {
      const user = await findUser(expressSession.userId);
      if (!user || user.activo !== true || user.bloqueado === true ||
          user.estaBloqueadoTemporalmente() ||
          !Number.isInteger(expressSession.tokenVersion) || user.tokenVersion !== expressSession.tokenVersion ||
          !await user.compararPassword(password)) throw denied();
      return { ...binding, expressUserId: String(user._id), authenticatedAtMs: now() };
    },
    async verifyFirebase(token, binding) {
      const claims = await getFirebaseAuth().verifyIdToken(token, true);
      if (!firebaseProjectId || claims.aud !== firebaseProjectId ||
          claims.iss !== "https://securetoken.google.com/" + firebaseProjectId ||
          !Number.isSafeInteger(claims.auth_time) || claims.auth_time <= 0) throw denied();
      return { ...binding, firebaseUid: claims.uid, authenticatedAtMs: claims.auth_time * 1000 };
    },
  };
}

module.exports = { createExpressFirebaseLinkAuth };
