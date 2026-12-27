"use strict";
// An explicit allowlist, not recursiveDelete: unknown data and ALL financial
// records require review. No Mongo, Stripe, payment or inventory mutations.
const PROFILE_FIELDS = new Set(["uid", "displayName", "email", "photoURL", "role", "createdAt", "updatedAt", "onboarded"]);
const { isDeepStrictEqual } = require("node:util");
const { recognizedCartProtocolRecord, recognizedDamagedTransferPair, recognizedRevisionedAbsentPair, recognizedRevisionedAbsentChain } = require("./cartProtocolInventory");
const PERSONAL_COLLECTIONS = { users: new Set(["cart", "wishlist"]), carts: new Set(["items", "meta"]) };
const CART_PROTOCOL_COLLECTIONS = new Set(["revisions", "resolutions", "guestTransfers", "guestConflictDecisions", "revisionedAbsentDecisions", "revisionedAbsentFollowups", "cancelledGuestDecisions", "guestConflictCancellations", "couponState", "couponClearReceipts", "legacyImports", "legacyDecisionCancellations", "cleanupConfirmations", "absenceDecisions", "autoCleanupAuthorizations", "damagedTransferResolutions", "clearFinishes"]);
// A photo reference can use a custom domain or provider URL. Its presence does
// not prove ownership, but losing it before review could hide an object.
const hasPhotoReference = value => value != null && (typeof value !== "string" || value.trim() !== "");
function createDeletionData({ db, auth, hasMongoOrders, mongoOrderInventoryVerified = async () => false }) {
  async function inventory(uid, phase) {
    try {
      if (await mongoOrderInventoryVerified(uid, phase) !== true) return { review: "DATA_INVENTORY_REVIEW" };
    } catch { return { review: "DATA_INVENTORY_REVIEW" }; }
    if (await hasMongoOrders(uid)) return { review: "LEGAL_REVIEW_REQUIRED" };
    for (const field of ["userId", "firebaseUserId", "usuarioFirebaseId"]) {
      const orders = await db.collection("orders").where(field, "==", uid).limit(1).get();
      if (!orders.empty) return { review: "LEGAL_REVIEW_REQUIRED" };
    }
    let identity;
    try { identity = await auth.getUser(uid); }
    catch (e) { if (e.code !== "auth/user-not-found") throw e; }
    if (identity && Object.keys(identity.customClaims || {}).length) return { review: "PRIVILEGED_ACCOUNT_REVIEW" };
    if (identity && (hasPhotoReference(identity.photoURL) ||
      (identity.providerData != null && (!Array.isArray(identity.providerData) ||
        identity.providerData.some(provider => !provider || hasPhotoReference(provider.photoURL)))))) {
      return { review: "LEGACY_STORAGE_REVIEW" };
    }
    const profile = await db.collection("users").doc(uid).get();
    if (profile.exists) {
      const data = profile.data();
      if (Object.keys(data).some(key => !PROFILE_FIELDS.has(key)) || (data.role && !["user", "customer"].includes(data.role))) return { review: "DATA_INVENTORY_REVIEW" };
      if (hasPhotoReference(data.photoURL)) return { review: "LEGACY_STORAGE_REVIEW" };
    }
    const cartParent = await db.collection("carts").doc(uid).get();
    if (cartParent.exists && Object.keys(cartParent.data()).length) return { review: "DATA_INVENTORY_REVIEW" };
    const docs = [], cartSnapshots = new Map(), pairs = new Map(), groups = new Map(), absentFollowups = new Map(), clearPairValues = new Map(), clearPairFinishes = new Map();
    let protocolMarkerData;
    // Keep terminal markers until every nested clear record has been removed.
    const cartCollections = await db.collection("carts").doc(uid).listCollections();
    // Inventory the whole deterministic successor chain before selecting any
    // record. A gap, orphan or ambiguous record stops deletion for review.
    const followups = new Map(), followCollection=cartCollections.find(collection=>collection.id==='revisionedAbsentFollowups');
    if(followCollection){
      const refs=await followCollection.listDocuments();if(refs.length>101)return {review:'DATA_INVENTORY_REVIEW'};
      for(const ref of refs){
        if(!/^[a-f0-9]{32}r{0,32}$/.test(ref.id)||(await ref.listCollections()).length)return {review:'DATA_INVENTORY_REVIEW'};
        const snap=await ref.get();if(!snap.exists||!recognizedCartProtocolRecord('revisionedAbsentFollowups',ref.id,snap.data()))return {review:'DATA_INVENTORY_REVIEW'};
        const transfer=ref.id.slice(0,32),entries=followups.get(transfer)||[];entries.push({id:ref.id,ref,data:snap.data()});followups.set(transfer,entries);
      }
      for(const entries of followups.values())entries.sort((a,b)=>a.id.length-b.id.length);
    }
    const clearCollection = cartCollections.find(collection => collection.id === "clearOperations");
    const clearOperations = clearCollection ? await clearCollection.listDocuments() : [];
    if (clearOperations.length > 101) return { review: "DATA_INVENTORY_REVIEW" };
    const protectedClearFinishes = new Set();
    for (const operation of clearOperations) if ((await operation.listCollections()).length) protectedClearFinishes.add(operation.id);
    for (const parent of ["users", "carts"]) {
      const target = db.collection(parent).doc(uid);
      const collections = parent === "carts" ? cartCollections : await target.listCollections();
      for (const collection of collections) {
        if (collection.id === "orders") return { review: "LEGAL_REVIEW_REQUIRED" };
        // Receipt parents are normally absent documents with nested collections.
        // Inspect every descendant before deleting any of this account's data.
        if (parent === "carts" && collection.id === "clearOperations") {
          const operations = await collection.listDocuments();
          if (operations.length > 101) return { review: "DATA_INVENTORY_REVIEW" };
          for (const operation of operations) {
            if (!/^[a-f0-9]{32}$/.test(operation.id) || (await operation.get()).exists) return { review: "DATA_INVENTORY_REVIEW" };
            const records = new Map(), nestedCollections = await operation.listCollections();
            const finish = await db.collection('carts').doc(uid).collection('clearFinishes').doc(operation.id).get();
            for (const nested of nestedCollections) {
              const kinds = { items: 'clearItemReceipt', coupon: 'clearCouponReceipt', restorations: 'clearItemResolution', couponResolution: 'clearCouponResolution', abandonedDecisions: 'clearAbandonedDecision' };
              if (!Object.hasOwn(kinds,nested.id)) return { review: "DATA_INVENTORY_REVIEW" };
              const refs = await nested.listDocuments();
              if (refs.length > (['coupon','couponResolution'].includes(nested.id) ? 1 : 500)) return { review: "DATA_INVENTORY_REVIEW" };
              for (const ref of refs) {
                const snap = await ref.get();
                if (!snap.exists || (await ref.listCollections()).length || !recognizedCartProtocolRecord(kinds[nested.id],ref.id,snap.data())) return { review: "DATA_INVENTORY_REVIEW" };
                if (['restorations','couponResolution','abandonedDecisions'].includes(nested.id) && (!finish.exists || !recognizedCartProtocolRecord('clearFinishes',operation.id,finish.data()) || finish.data().status !== 'partial' || snap.data().intentHash !== finish.data().intentHash)) return { review: "DATA_INVENTORY_REVIEW" };
                records.set(`${nested.id}/${ref.id}`,ref);docs.push(ref);cartSnapshots.set(ref.path,snap.data());
              }
            }
            for (const [key,ref] of records) {
              const [kind,id] = key.split('/');
              if (!['restorations','couponResolution'].includes(kind)) continue;
              const source = records.get(`${kind === 'restorations' ? 'items' : 'coupon'}/${id}`);
              if (!source) return { review: "DATA_INVENTORY_REVIEW" };
              pairs.set(source.path,ref.path);pairs.set(ref.path,source.path);
              const sourceSnapshot = await source.get(), resolutionSnapshot = await ref.get();
              if (!sourceSnapshot.exists || !resolutionSnapshot.exists || !recognizedCartProtocolRecord(kind === 'restorations' ? 'clearItemReceipt' : 'clearCouponReceipt',id,sourceSnapshot.data()) || !recognizedCartProtocolRecord(kind === 'restorations' ? 'clearItemResolution' : 'clearCouponResolution',id,resolutionSnapshot.data()) || resolutionSnapshot.data().intentHash !== finish.data().intentHash) return { review: "DATA_INVENTORY_REVIEW" };
              clearPairValues.set(source.path,sourceSnapshot.data());clearPairValues.set(ref.path,resolutionSnapshot.data());
              clearPairFinishes.set(source.path,{ref:finish.ref,data:finish.data()});
            }
          }
          continue;
        }
        const protocolCollection = parent === "carts" && CART_PROTOCOL_COLLECTIONS.has(collection.id);
        if (!PERSONAL_COLLECTIONS[parent].has(collection.id) && !protocolCollection) return { review: "DATA_INVENTORY_REVIEW" };
        // Queries omit missing parent documents even when they have descendants.
        // listDocuments includes those references: never declare cleanup complete
        // while an orphan subcollection remains. Bound inspection conservatively.
        const references = await collection.listDocuments();
        if (references.length > 101) return { review: "DATA_INVENTORY_REVIEW" };
        for (const reference of references) {
          if ((await reference.listCollections()).length) return { review: "DATA_INVENTORY_REVIEW" };
        }
        const snap = await collection.limit(101).get();
        for (const item of snap.docs) {
          if (parent === "carts" && collection.id === "clearFinishes" && protectedClearFinishes.has(item.id)) {
            if (!recognizedCartProtocolRecord(collection.id,item.id,item.data())) return { review: "DATA_INVENTORY_REVIEW" };
            continue;
          }
          if (parent === "carts" && collection.id === "meta" && item.id !== "coupon" && !(["absenceFence", "clearFence", "revisionProtocol", "couponMutation"].includes(item.id) && recognizedCartProtocolRecord(item.id, item.id, item.data()))) return { review: "DATA_INVENTORY_REVIEW" };
          if (parent === "carts" && collection.id === "meta" && item.id === "revisionProtocol") protocolMarkerData = item.data();
          if (protocolCollection && collection.id === 'revisionedAbsentDecisions') {
            const sourceRef=db.collection(`carts/${uid}/guestTransfers`).doc(item.id),decisionRef=item.ref;
            const chain=followups.get(item.id)||[],followRef=db.collection(`carts/${uid}/revisionedAbsentFollowups`).doc(item.id+'r'.repeat(chain.length));
            const [source,decision]=await Promise.all([sourceRef.get(),decisionRef.get()]);
            if(!source.exists||!decision.exists||!recognizedRevisionedAbsentPair(item.id,source.data(),decision.data())||pairs.has(sourceRef.path))return {review:'DATA_INVENTORY_REVIEW'};
            if(!recognizedRevisionedAbsentChain(item.id,source.data(),decision.data(),chain))return {review:'DATA_INVENTORY_REVIEW'};
            pairs.set(sourceRef.path,decisionRef.path);pairs.set(decisionRef.path,sourceRef.path);
            clearPairValues.set(sourceRef.path,source.data());clearPairValues.set(decisionRef.path,decision.data());
            if(chain.length){const paths=[sourceRef.path,decisionRef.path,...chain.map(entry=>entry.ref.path)];for(const path of paths)groups.set(path,paths);for(const entry of chain)clearPairValues.set(entry.ref.path,entry.data);}
            absentFollowups.set(sourceRef.path,followRef);
          } else if (protocolCollection && collection.id === 'revisionedAbsentFollowups') {
            const root=item.id.slice(0,32),sourceRef=db.collection(`carts/${uid}/guestTransfers`).doc(root),decisionRef=db.collection(`carts/${uid}/revisionedAbsentDecisions`).doc(root);
            const [source,decision]=await Promise.all([sourceRef.get(),decisionRef.get()]);
            const chain=followups.get(root)||[],record=chain.find(entry=>entry.id===item.id);
            if(!source.exists||!decision.exists||!record||!isDeepStrictEqual(record.data,item.data())||!recognizedRevisionedAbsentChain(root,source.data(),decision.data(),chain))return {review:'DATA_INVENTORY_REVIEW'};
          } else if (protocolCollection && (collection.id === 'damagedTransferResolutions' || (collection.id === 'guestTransfers' && !recognizedCartProtocolRecord(collection.id, item.id, item.data())))) {
            const sourceRef = db.collection(`carts/${uid}/guestTransfers`).doc(item.id);
            const resolutionRef = db.collection(`carts/${uid}/damagedTransferResolutions`).doc(item.id);
            const [source, resolution] = await Promise.all([sourceRef.get(), resolutionRef.get()]);
            if (!source.exists || !resolution.exists || !recognizedDamagedTransferPair(item.id, source.data(), resolution.data())) return { review: "DATA_INVENTORY_REVIEW" };
            pairs.set(sourceRef.path, resolutionRef.path); pairs.set(resolutionRef.path, sourceRef.path);
          } else if (protocolCollection && !recognizedCartProtocolRecord(collection.id, item.id, item.data())) return { review: "DATA_INVENTORY_REVIEW" };
          if ((await item.ref.listCollections()).length) return { review: "DATA_INVENTORY_REVIEW" };
          docs.push(item.ref);
          if (parent === "carts" || collection.id === "cart") cartSnapshots.set(item.ref.path, item.data());
        }
      }
    }
    return { docs, cartSnapshots, pairs, groups, absentFollowups, clearPairValues, clearPairFinishes, protocolMarkerData, parentsExist: profile.exists || cartParent.exists };
  }
  return {
    async purge(uid, lease) {
      const check = await inventory(uid);
      if (check.review) return check;
      const protocolRef = db.collection("carts").doc(uid).collection("meta").doc("revisionProtocol");
      const verifyProtocol = marker => {
        const expected = check.protocolMarkerData;
        if (marker.exists !== (expected !== undefined) ||
          (marker.exists && (!recognizedCartProtocolRecord("revisionProtocol", marker.id, marker.data()) || !isDeepStrictEqual(marker.data(), expected)))) {
          throw Object.assign(new Error("Cart protocol marker changed"), { code: "cart/pair-needs-review" });
        }
      };
      const readLease = async tx => {
        if (!lease) return; // Direct inventory tools do not run the account executor.
        const snap = await tx.get(db.collection('accountDeletions').doc(uid));
        return snap.exists ? snap.data() : null;
      };
      const checkLease = job => {
        if (!lease) return;
        const time = lease.now();
        if (!job || typeof lease.owner !== 'string' || !lease.owner || !Number.isSafeInteger(time) || job.leaseOwner !== lease.owner || !Number.isSafeInteger(job.leaseUntil) || job.leaseUntil <= time) throw Error('Deletion lease lost');
      };
      const docs = [], selected = new Set(), available = new Map(check.docs.map(ref => [ref.path, ref]));
      for (const ref of check.docs) {
        if (selected.has(ref.path)) continue;
        // Keep the protocol fence until every other inventoried record has
        // been removed, including across multiple deletion batches.
        if (ref.path === `carts/${uid}/meta/revisionProtocol` && check.docs.length > 1) continue;
        const partnerPath = check.pairs.get(ref.path);
        const paths = check.groups.get(ref.path) || (partnerPath ? [ref.path, partnerPath] : [ref.path]);
        if (paths.some(path => !available.has(path))) return { review: "DATA_INVENTORY_REVIEW" };
        const group = paths.map(path => available.get(path));
        if (docs.length + group.length > 100) continue;
        group.forEach(entry => { docs.push(entry); selected.add(entry.path); });
      }
      if (docs.length) {
        const pairRefs = docs.filter(ref => check.pairs.has(ref.path) || check.groups.has(ref.path));
        const cartRefs = docs.filter(ref => check.cartSnapshots.has(ref.path));
        // Re-read both halves inside the same transaction that deletes them.
        // A changed or malformed pair must not be partially erased.
        try {
          await db.runTransaction(async tx => {
            const currentLease = await readLease(tx);
            checkLease(currentLease);
            const marker = await tx.get(protocolRef);
            verifyProtocol(marker);
            const snapshots = await Promise.all(cartRefs.map(ref => tx.get(ref)));
            for (const snap of snapshots) {
              if (!snap.exists || !isDeepStrictEqual(snap.data(), check.cartSnapshots.get(snap.ref.path))) {
                throw Object.assign(new Error("Cart inventory changed"), { code: "cart/pair-needs-review" });
              }
            }
            const unexpectedFollowups = await Promise.all(pairRefs.filter(ref => check.absentFollowups.has(ref.path)).map(ref => tx.get(check.absentFollowups.get(ref.path))));
            if(unexpectedFollowups.some(snap=>snap.exists))throw Object.assign(new Error('Cart followup appeared'),{code:'cart/pair-needs-review'});
            const clearFinishes = await Promise.all(pairRefs.filter(ref => check.clearPairFinishes.has(ref.path)).map(async ref => ({ expected:check.clearPairFinishes.get(ref.path), snapshot:await tx.get(check.clearPairFinishes.get(ref.path).ref) })));
            const indexed = new Map(snapshots.map(snap => [snap.ref.path, snap]));
            for (const ref of pairRefs) {
              if (!check.clearPairValues.has(ref.path)) continue;
              const snap=indexed.get(ref.path);
              if (!snap?.exists || !isDeepStrictEqual(snap.data(),check.clearPairValues.get(ref.path))) throw Object.assign(new Error('Clear cart pair changed'), { code: 'cart/pair-needs-review' });
            }
            for (const {expected,snapshot} of clearFinishes) {
              if (!snapshot.exists || !isDeepStrictEqual(snapshot.data(),expected.data)) throw Object.assign(new Error('Clear cart finish changed'), { code: 'cart/pair-needs-review' });
            }
            for (const ref of pairRefs) {
              if (!ref.path.includes('/guestTransfers/')) continue;
              const source = indexed.get(ref.path), resolution = indexed.get(check.pairs.get(ref.path));
              const valid=resolution?.ref.path.includes('/revisionedAbsentDecisions/')?recognizedRevisionedAbsentPair:recognizedDamagedTransferPair;
              if (!source?.exists || !resolution?.exists || !valid(ref.id, source.data(), resolution.data())) {
                throw Object.assign(new Error('Damaged cart pair changed'), { code: 'cart/pair-needs-review' });
              }
              if(check.groups.has(ref.path)) {
                const chain=check.groups.get(ref.path).filter(path=>path.includes('/revisionedAbsentFollowups/')).map(path=>indexed.get(path)).map(snap=>snap?.exists?{id:snap.id,data:snap.data()}:null);
                if(!recognizedRevisionedAbsentChain(ref.id,source.data(),resolution.data(),chain))throw Object.assign(new Error('Cart followup group changed'),{code:'cart/pair-needs-review'});
              }
            }
            checkLease(currentLease);
            docs.forEach(ref => tx.delete(ref));
          });
        } catch (error) {
          if (error?.code === 'cart/pair-needs-review') return { review: 'DATA_INVENTORY_REVIEW' };
          throw error;
        }
        return { done: false };
      }
      // No associated personal subcollection remains. Parent documents last.
      const parents = [db.collection("users").doc(uid), db.collection("carts").doc(uid)];
      try {
        await db.runTransaction(async tx => {
          const currentLease = await readLease(tx);
          verifyProtocol(await tx.get(protocolRef));
          checkLease(currentLease);
          parents.forEach(ref => tx.delete(ref));
        });
      } catch (error) {
        if (error?.code === "cart/pair-needs-review") return { review: "DATA_INVENTORY_REVIEW" };
        throw error;
      }
      return { done: true };
    },
    async reviewInventory(uid, phase) {
      return (await inventory(uid, phase)).review || null;
    },
    async review(uid, phase) {
      const result = await inventory(uid, phase);
      return result.review || (result.docs.length || result.parentsExist ? "DATA_RECREATED_REVIEW" : null);
    },
  };
}
module.exports = { createDeletionData };
