"use strict";
const COLLECTION = "accountDeletions";
const AUTOMATIC_STAGES = new Set(["requested", "cleaning", "identity_pending"]);
const AUTOMATIC_CODES = new Set(["DELETION_PENDING", "DELETION_RETRY_REQUIRED"]);
const MAX_AUTOMATIC_ATTEMPTS = 5;
// Receipts are bearer capabilities; bound retention and never evict one silently.
const MAX_RECEIPTS = 8;
class ReceiptLimitError extends Error {
  constructor() { super('Receipt limit reached'); this.name = 'ReceiptLimitError'; }
}
const validHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function receiptHashes(job) {
  if (!validHash(job?.receiptHash)) throw Error("Invalid stored receipt");
  if (job.receiptHashes === undefined) return [job.receiptHash];
  if (!Array.isArray(job.receiptHashes) || !job.receiptHashes.length || job.receiptHashes.length > MAX_RECEIPTS ||
      job.receiptHashes.some(value => !validHash(value)) || new Set(job.receiptHashes).size !== job.receiptHashes.length ||
      !job.receiptHashes.includes(job.receiptHash)) throw Error("Invalid stored receipts");
  return job.receiptHashes;
}
const PUBLIC_CODES = new Set(["DELETION_PENDING", "DELETION_COMPLETED", "DELETION_RETRY_REQUIRED", "DELETION_RETRY_LIMIT_REVIEW", "LEGAL_REVIEW_REQUIRED", "PRIVILEGED_ACCOUNT_REVIEW", "DATA_INVENTORY_REVIEW", "LEGACY_STORAGE_REVIEW", "DATA_RECREATED_REVIEW", "FINANCIAL_COORDINATION_REVIEW"]);
const publicState = job => {
  const complete = job?.status === "completed" && job?.code === "DELETION_COMPLETED";
  // A contradictory/corrupt checkpoint must never announce completion.
  const contradictory = (job?.status === "completed") !== (job?.code === "DELETION_COMPLETED");
  return { status: complete ? "completed" : "pending",
    code: contradictory ? "DATA_INVENTORY_REVIEW" :
      PUBLIC_CODES.has(job?.code) ? job.code : "DELETION_PENDING" };
};
function createDeletionStore(db) {
  const ref = uid => db.collection(COLLECTION).doc(uid);
  return {
    async request(uid, receiptHash, now) {
      if (!validHash(receiptHash)) throw Error("Invalid receipt hash");
      return db.runTransaction(async tx => {
        const target = ref(uid), snap = await tx.get(target);
        if (snap.exists) {
          const job = snap.data();
          const hashes = receiptHashes(job);
          if (!hashes.includes(receiptHash) && hashes.length >= MAX_RECEIPTS) throw new ReceiptLimitError();
          const next = hashes.includes(receiptHash) ? hashes : [...hashes, receiptHash];
          tx.update(target, { receiptHashes: next, updatedAt: now });
          return { ...job, receiptHashes: next };
        }
        const job = { status: "requested", code: "DELETION_PENDING", receiptHash, receiptHashes: [receiptHash], createdAt: now, updatedAt: now };
        tx.set(target, job);
        return job;
      });
    },
    async blocked(uid) { return (await ref(uid).get()).exists; },
    async findReceipt(receiptHash) {
      if (!validHash(receiptHash)) return null;
      const collection = db.collection(COLLECTION);
      const [legacy, current] = await Promise.all([
        collection.where("receiptHash", "==", receiptHash).limit(2).get(),
        collection.where("receiptHashes", "array-contains", receiptHash).limit(2).get(),
      ]);
      const matches = new Map([...legacy.docs, ...current.docs].map(doc => [doc.id, doc]));
      if (matches.size > 1) throw Error("Ambiguous receipt");
      if (!matches.size) return null;
      const doc = matches.values().next().value, job = doc.data();
      if (!receiptHashes(job).includes(receiptHash)) throw Error("Invalid stored receipts");
      // The document path is authoritative; stored data must never redirect a receipt.
      return { ...job, uid: doc.id };
    },
    async claim(uid, owner, now, { automatic = false } = {}) {
      return db.runTransaction(async tx => {
        const target = ref(uid), snap = await tx.get(target);
        if (!snap.exists) throw Error("Missing request");
        const job = snap.data();
        if (job.status === "completed" || (job.leaseUntil > now && job.leaseOwner)) return null;
        const attempt = Number.isSafeInteger(job.automaticAttempts) && job.automaticAttempts >= 0 ? job.automaticAttempts : 0;
        if (automatic) {
          if (!AUTOMATIC_STAGES.has(job.status) || !AUTOMATIC_CODES.has(job.code)) return null;
          if (attempt >= MAX_AUTOMATIC_ATTEMPTS) {
            tx.update(target, { status: "review_required", code: "DELETION_RETRY_LIMIT_REVIEW", updatedAt: now });
            return null;
          }
          if (job.automaticNextAttemptAt > now) return null;
        }
        tx.update(target, { leaseOwner: owner, leaseUntil: now + 60000, updatedAt: now,
          ...(automatic ? { automaticAttempts: attempt + 1, automaticNextAttemptAt: now + Math.min(3600000, 60000 * 2 ** attempt) } : {}),
        });
        return job;
      });
    },
    async renewIdentityLease(uid, owner, now) {
      return db.runTransaction(async tx => {
        const target = ref(uid), snap = await tx.get(target), job = snap.data();
        if (!snap.exists || job.status !== "identity_pending" || job.leaseOwner !== owner || job.leaseUntil <= now) throw Error("Lease lost");
        tx.update(target, { leaseUntil: now + 60000, updatedAt: now });
      });
    },
    async checkpoint(uid, owner, status, code, now) {
      return db.runTransaction(async tx => {
        const target = ref(uid), snap = await tx.get(target), job = snap.data();
        if (!snap.exists || job.leaseOwner !== owner || job.leaseUntil <= now) throw Error("Lease lost");
        const exhausted = code === "DELETION_RETRY_REQUIRED" && job.automaticAttempts >= MAX_AUTOMATIC_ATTEMPTS;
        tx.update(target, { status: exhausted ? "review_required" : status,
          code: exhausted ? "DELETION_RETRY_LIMIT_REVIEW" : code, leaseOwner: null, leaseUntil: 0, updatedAt: now,
          ...(["DELETION_PENDING", "DELETION_COMPLETED"].includes(code) ? { automaticAttempts: 0, automaticNextAttemptAt: 0 } : {}),
        });
      });
    },
    async nextCandidates(stage, limit = 5) {
      if (!AUTOMATIC_STAGES.has(stage) || limit !== 5) throw Error("Invalid executor batch");
      // Per-stage durable cursor prevents backoff/review jobs starving later UIDs.
      // Only a single-field status index is used; no queue or Redis is required.
      const cursorRef = db.collection("accountDeletionExecutor").doc(stage);
      const cursor = await cursorRef.get();
      let query = db.collection(COLLECTION).where("status", "==", stage).orderBy("__name__");
      if (cursor.exists && typeof cursor.data().afterUid === "string") query = query.startAfter(ref(cursor.data().afterUid));
      const result = await query.limit(limit).get();
      await cursorRef.set({ afterUid: result.empty ? null : result.docs[result.docs.length - 1].id });
      return result.docs.map(doc => doc.id);
    },
    async get(uid) { const snap = await ref(uid).get();return snap.exists ? snap.data() : null; },
  };
}
module.exports = { COLLECTION, createDeletionStore, publicState, MAX_AUTOMATIC_ATTEMPTS, ReceiptLimitError };
