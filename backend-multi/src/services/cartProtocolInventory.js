"use strict";
const { isDeepStrictEqual } = require('node:util');
// Conservative recognition of the experimental cart protocol. A record that
// cannot be classified exactly remains untouched for manual inventory review.
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value, required, optional = []) => object(value) && required.every(k => Object.hasOwn(value, k)) && Object.keys(value).every(k => required.includes(k) || optional.includes(k));
const text = value => typeof value === "string" && value.length > 0;
const operation = value => value === "" || (typeof value === "string" && /^[a-f0-9]{32}$/.test(value));
const itemId = value => text(value) && value !== "." && value !== ".." && !value.includes("/") && !/^__[\s\S]*__$/.test(value) && Buffer.byteLength(value, "utf8") <= 1500 && Buffer.from(value, "utf8").toString("utf8") === value;
const revision = value => Number.isSafeInteger(value) && value > 0;
const finite = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
const timestamp = value => object(value) && typeof value.toMillis === "function" && Number.isFinite(value.toMillis());
const optional = (value, key, predicate) => !Object.hasOwn(value, key) || predicate(value[key]);
const optionalText = value => value === null || typeof value === "string";
const itemFields = ["name", "price", "currency", "image", "category", "color", "size", "maxQty", "stock", "gestionStock", "createdAt", "updatedAt", "transferId", "revision"];
function item(value, id) {
  return keys(value, ["id", "quantity"], itemFields) && value.id === id && text(id) && revision(value.quantity) && value.quantity <= 9999 &&
    ["name", "image", "category", "color", "size"].every(k => optional(value, k, optionalText)) &&
    optional(value, "price", finite) && optional(value, "currency", v => v === "USD") &&
    ["maxQty", "stock"].every(k => optional(value, k, finite)) && optional(value, "gestionStock", v => typeof v === "boolean") &&
    ["createdAt", "updatedAt"].every(k => optional(value, k, timestamp)) && optional(value, "revision", revision) &&
    optional(value, "transferId", v => operation(v) && v !== "");
}
function selection(value, id) {
  const optionalFields = ["image", "category", "size", "maxQty", "stock", "gestionStock"];
  return keys(value, ["id", "name", "price", "currency", "quantity", "color"], optionalFields) && item(value, id) &&
    itemId(id) && text(value.name) && value.name.length <= 200 && typeof value.price === "number" && value.price > 0 &&
    value.currency === "USD" && ["color", "size", "image", "category"].every(k => optional(value, k, v => v === null || (typeof v === "string" && v.length <= 2048)));
}
function coupon(value) {
  return keys(value, ["code", "type", "value"], ["minSubtotal", "appliesToCategory", "appliesToProductIds", "expiresAt", "singleUse", "updatedAt"]) &&
    text(value.code) && ["percent", "fixed"].includes(value.type) && finite(value.value) &&
    optional(value, "minSubtotal", finite) && optional(value, "appliesToCategory", optionalText) &&
    optional(value, "appliesToProductIds", v => Array.isArray(v) && v.length <= 100 && v.every(text)) &&
    optional(value, "expiresAt", finite) && optional(value, "singleUse", v => typeof v === "boolean") && optional(value, "updatedAt", timestamp);
}
// Only a narrowly understood damaged source and its exact resolution can be
// removed together. Unknown historical fields remain for manual review.
function recognizedDamagedTransferPair(id, source, resolution) {
  try {
    if (!operation(id) || id === '' || !keys(source, ['itemId', 'quantity'], ['createdAt']) || !itemId(source.itemId) || !revision(source.quantity) || source.quantity > 9999) return false;
    if (Object.hasOwn(source, 'createdAt')) {
      const value = source.createdAt;
      if (timestamp(value) || !(value === null || (typeof value === 'string' && value.length <= 2048) || (typeof value === 'number' && Number.isFinite(value)))) return false;
    }
    if (!keys(resolution, ['itemId', 'quantity', 'choice', 'before', 'after', 'original', 'createdAt']) || resolution.itemId !== source.itemId || resolution.quantity !== source.quantity || !['local', 'account'].includes(resolution.choice) || !timestamp(resolution.createdAt) || !isDeepStrictEqual(resolution.original, source)) return false;
    if ((resolution.before !== null && !item(resolution.before, source.itemId)) || (resolution.after !== null && !item(resolution.after, source.itemId))) return false;
    return resolution.choice !== 'account' || isDeepStrictEqual(resolution.before, resolution.after);
  } catch { return false; }
}
function recognizedStoredVersion(raw, id, isCoupon) {
  try {
    if (typeof raw !== 'string' || raw.length > 50000) return false;
    const value=JSON.parse(raw);if(!object(value))return false;
    const allowed=isCoupon?['code','type','value','minSubtotal','appliesToCategory','appliesToProductIds','expiresAt','singleUse','updatedAt']:['id','quantity',...itemFields];
    if(Object.keys(value).some(key=>!allowed.includes(key)))return false;
    if(!isCoupon&&value.id!==id)return false;
    for(const key of ['createdAt','updatedAt'])if(Object.hasOwn(value,key)){const t=value[key];if(!object(t)||Object.keys(t).some(k=>!['seconds','nanoseconds','type'].includes(k))||!Number.isSafeInteger(t.seconds)||!Number.isInteger(t.nanoseconds)||t.nanoseconds<0||t.nanoseconds>=1e9||(Object.hasOwn(t,'type')&&t.type!=='firestore/timestamp/1.0'))return false;}
    const clone={...value};delete clone.createdAt;delete clone.updatedAt;
    return isCoupon?coupon(clone):item(clone,id);
  } catch {return false;}
}
function recognizedCartProtocolRecord(collection, id, value) {
  try {
    if (collection === "clearItemResolution" || collection === "clearCouponResolution") return (collection === "clearItemResolution" ? itemId(id) : id === "snapshot") && keys(value,["choice","decisionId","expected","intentHash","createdAt"]) && ["restore","keep"].includes(value.choice) && operation(value.decisionId) && value.decisionId !== "" && /^[a-f0-9]{64}$/.test(value.intentHash) && timestamp(value.createdAt) && (value.expected === null || recognizedStoredVersion(value.expected,id,collection === "clearCouponResolution"));
    if (collection === "clearAbandonedDecision") return /^[a-f0-9]{64}$/.test(id) && keys(value,["intentHash","createdAt"]) && /^[a-f0-9]{64}$/.test(value.intentHash) && timestamp(value.createdAt);
    if (collection === "couponMutation") return id === "couponMutation" && keys(value, ["present", "appliedAt"]) && typeof value.present === "boolean" && timestamp(value.appliedAt);
    if (collection === "revisionProtocol") return id === "revisionProtocol" && keys(value, ["version", "activatedAt"]) && value.version === 1 && timestamp(value.activatedAt);
    if (collection === "clearFence") return id === "clearFence" && keys(value, ["operation", "intentHash", "state", "remaining", "couponPending", "lastKind", "lastId", "createdAt"]) && operation(value.operation) && value.operation !== "" && /^[a-f0-9]{64}$/.test(value.intentHash) && ["running", "cancelling"].includes(value.state) && Array.isArray(value.remaining) && value.remaining.length <= 500 && value.remaining.every(itemId) && new Set(value.remaining).size === value.remaining.length && typeof value.couponPending === "boolean" && ["", "item", "coupon"].includes(value.lastKind) && typeof value.lastId === "string" && timestamp(value.createdAt);
    if (collection === "clearFinishes") return operation(id) && id !== "" && keys(value, ["status", "intentHash", "createdAt"]) && ["complete", "cancelled", "partial"].includes(value.status) && /^[a-f0-9]{64}$/.test(value.intentHash) && timestamp(value.createdAt);
    if (collection === "clearItemReceipt") return itemId(id) && keys(value, ["before", "createdAt"]) && item(value.before, id) && timestamp(value.createdAt);
    if (collection === "clearCouponReceipt") return id === "snapshot" && keys(value, ["before", "createdAt"]) && coupon(value.before) && timestamp(value.createdAt);
    if (collection === "revisions") return text(id) && keys(value, ["seq", "present", "resolution", "transfer"]) && revision(value.seq) && typeof value.present === "boolean" && operation(value.resolution) && operation(value.transfer) && (value.resolution === "" || value.transfer === "");
    if (collection === "couponState") return id === "current" && keys(value, ["seq", "present", "clear"]) && revision(value.seq) && typeof value.present === "boolean" && operation(value.clear);
    if (collection === "legacyDecisionCancellations") return operation(id) && id !== "" && keys(value, ["itemId"]) && itemId(value.itemId);
    if (collection === "guestTransfers") return operation(id) && id !== "" && ((keys(value, ["itemId", "quantity", "revision", "selection", "createdAt"]) && itemId(value.itemId) && revision(value.quantity) && value.quantity <= 9999 && revision(value.revision) && selection(value.selection,value.itemId) && value.selection.quantity === value.quantity && timestamp(value.createdAt)) || (keys(value, ["cancelled", "createdAt"]) && value.cancelled === true && timestamp(value.createdAt)) || (keys(value, ["itemId", "quantity"], ["revision", "createdAt"]) && text(value.itemId) && revision(value.quantity) && value.quantity <= 9999 && optional(value, "revision", revision) && optional(value, "createdAt", timestamp) && (Object.hasOwn(value, "revision") || Object.hasOwn(value, "createdAt"))));
    if (collection === "revisionedAbsentDecisions") return operation(id) && id !== '' && keys(value,['itemId','transferId','quantity','choice','local','beforeSeq','afterSeq','createdAt']) && value.transferId===id && itemId(value.itemId) && revision(value.quantity) && value.quantity<=9999 && selection(value.local,value.itemId) && ['local','account'].includes(value.choice) && revision(value.beforeSeq) && value.beforeSeq<Number.MAX_SAFE_INTEGER && value.afterSeq===(value.choice==='local'?value.beforeSeq+1:value.beforeSeq) && timestamp(value.createdAt);
    if (collection === "revisionedAbsentFollowups") {
      if(typeof id!=='string'||!/^[a-f0-9]{32}r{0,32}$/.test(id)||!object(value)||value.transferId!==id.slice(0,32)||!itemId(value.itemId)||!timestamp(value.createdAt))return false;
      const successor=id.length>32;
      if(successor ? value.previous!==id.slice(0,-1) : Object.hasOwn(value,'previous'))return false;
      if(value.abandoned===true)return keys(value,['abandoned','itemId','transferId','createdAt'],successor?['previous']:[])&&(!successor||Object.hasOwn(value,'previous'));
      if (!keys(value,['itemId','transferId','resolutionId','choice','local','before','after','beforeSeq','afterSeq','createdAt'],successor?['previous']:[]) || (successor&&!Object.hasOwn(value,'previous')) || !operation(value.resolutionId) || value.resolutionId === '' || value.resolutionId === value.transferId || !['local','account'].includes(value.choice) || !(value.local === null || selection(value.local,value.itemId)) || !revision(value.beforeSeq) || value.beforeSeq >= Number.MAX_SAFE_INTEGER || !(value.before === null || (item(value.before,value.itemId) && value.before.revision === value.beforeSeq))) return false;
      const comparable=value.before===null?null:Object.fromEntries(Object.entries(value.before).filter(([key])=>!['revision','createdAt','updatedAt','transferId'].includes(key)));
      const changes=value.choice==='local' && !isDeepStrictEqual(comparable,value.local);
      if(value.afterSeq !== value.beforeSeq+(changes?1:0))return false;
      if(!changes)return isDeepStrictEqual(value.before,value.after);
      if(value.local===null)return value.after===null;
      if(!item(value.after,value.itemId)||value.after.revision!==value.afterSeq)return false;
      const {revision:_revision,createdAt:_createdAt,updatedAt:_updatedAt,...remaining}=value.after;
      return isDeepStrictEqual(remaining,value.local)&&isDeepStrictEqual(value.after.createdAt,value.before?.createdAt)&&isDeepStrictEqual(value.after.updatedAt,value.before?.updatedAt);
    }
    if (collection === "guestConflictCancellations") return operation(id) && id !== "" && keys(value,["transferId","itemId","createdAt"]) && operation(value.transferId) && value.transferId !== "" && itemId(value.itemId) && timestamp(value.createdAt);
    if (collection === "cancelledGuestDecisions") {
      if (keys(value,["abandoned","itemId","createdAt"],["transferId","previous"])) return operation(id) && id !== "" && value.abandoned === true && itemId(value.itemId) && timestamp(value.createdAt) && (Object.hasOwn(value,"transferId") === Object.hasOwn(value,"previous")) && (!Object.hasOwn(value,"transferId") || (operation(value.transferId) && value.transferId !== "" && operation(value.previous) && value.previous !== "" && id !== value.transferId && id !== value.previous));
      if (!operation(id) || id === "" || !keys(value,["itemId","choice","local","before","after","revision","createdAt"],["transferId","previous"]) || (Object.hasOwn(value,"transferId") !== Object.hasOwn(value,"previous")) || (Object.hasOwn(value,"transferId") && (!operation(value.transferId) || value.transferId === "" || !operation(value.previous) || value.previous === "" || id === value.transferId || id === value.previous)) || !itemId(value.itemId) || !["local","account"].includes(value.choice) || !(value.local === null || selection(value.local,value.itemId)) || !item(value.before,value.itemId) || !timestamp(value.createdAt)) return false;
      const oldRevision = Object.hasOwn(value.before,"revision") ? value.before.revision : 0;
      if (oldRevision !== 0 && !revision(oldRevision)) return false;
      if (value.choice === "account") return value.revision === oldRevision && isDeepStrictEqual(value.before,value.after);
      if (value.revision !== oldRevision + 1) return false;
      if (value.local === null) return value.after === null;
      if (!item(value.after,value.itemId) || value.after.revision !== value.revision) return false;
      const {revision: _revision, createdAt: _createdAt, updatedAt: _updatedAt, ...remaining} = value.after;
      return isDeepStrictEqual(remaining,value.local) && isDeepStrictEqual(value.after.createdAt,value.before.createdAt) && isDeepStrictEqual(value.after.updatedAt,value.before.updatedAt);
    }
    if (collection === "guestConflictDecisions") {
      if (!operation(id) || id === "" || !keys(value,["itemId","choice","local","before","after","revision","createdAt"],["transferId"]) || !optional(value,"transferId",v => operation(v) && v !== "") || !itemId(value.itemId) || !["local","account"].includes(value.choice) || !(value.local === null || selection(value.local,value.itemId)) || !item(value.before,value.itemId) || !revision(value.before.revision) || !revision(value.revision) || !timestamp(value.createdAt)) return false;
      if (value.choice === "account") return value.revision === value.before.revision && isDeepStrictEqual(value.before,value.after);
      if (value.revision !== value.before.revision + 1) return false;
      if (value.local === null) return value.after === null;
      if (!item(value.after,value.itemId) || value.after.revision !== value.revision) return false;
      const {revision: _revision, createdAt: _createdAt, updatedAt: _updatedAt, ...remaining} = value.after;
      return isDeepStrictEqual(remaining,value.local) && isDeepStrictEqual(value.after.createdAt,value.before.createdAt) && isDeepStrictEqual(value.after.updatedAt,value.before.updatedAt);
    }
    if (collection === "absenceFence") return id === "absenceFence" && keys(value, ["itemId", "transferId", "createdAt"], ["operationId"]) && itemId(value.itemId) && operation(value.transferId) && value.transferId !== "" && optional(value, "operationId", v => operation(v) && v !== "" && v !== value.transferId) && timestamp(value.createdAt);
    if (collection === "absenceDecisions") return operation(id) && id !== "" && keys(value, ["itemId", "choice", "selection", "createdAt"], ["transferId"]) && itemId(value.itemId) && timestamp(value.createdAt) && optional(value, "transferId", v => operation(v) && v !== "" && v !== id) && ((["account", "release"].includes(value.choice) && value.selection === null) || (value.choice === "local" && item(value.selection, value.itemId)));
    if (collection === "autoCleanupAuthorizations") return operation(id) && id !== "" && keys(value, ["itemId", "quantity", "before", "createdAt"]) && itemId(value.itemId) && revision(value.quantity) && value.quantity <= 9999 && item(value.before, value.itemId) && value.before.quantity >= value.quantity && timestamp(value.createdAt);
    if (collection === "cleanupConfirmations") {
      if (!operation(id) || id === "" || !keys(value, ["itemId", "quantity", "choice", "local", "before", "createdAt"]) ||
          !itemId(value.itemId) || !revision(value.quantity) || value.quantity > 9999 ||
          !["included", "additional", "review"].includes(value.choice) || typeof value.local !== "string" || value.local.length > 20000 || !timestamp(value.createdAt)) return false;
      const local = JSON.parse(value.local);
      return (local === null ? ["included", "review"].includes(value.choice) : value.choice !== "review" && item(local, value.itemId) && !Object.hasOwn(local, "revision") && !Object.hasOwn(local, "createdAt") && !Object.hasOwn(local, "updatedAt") && !Object.hasOwn(local, "transferId")) &&
        (value.before === null || item(value.before, value.itemId));
    }
    if (collection === "couponClearReceipts") return operation(id) && id !== "" && keys(value, ["revision", "code"], ["coupon"]) && revision(value.revision) && text(value.code) && optional(value, "coupon", v => coupon(v) && v.code === value.code);
    if (collection === "resolutions") return operation(id) && id !== "" && keys(value, ["itemId", "revision", "present", "quantity", "color"], ["size", "selection"]) && text(value.itemId) && revision(value.revision) && typeof value.present === "boolean" && (value.present ? revision(value.quantity) && value.quantity <= 9999 && optionalText(value.color) : value.quantity === null && value.color === null && !Object.hasOwn(value, "size") && !Object.hasOwn(value, "selection")) && optional(value, "size", optionalText) && optional(value, "selection", v => item(v, value.itemId) && v.quantity === value.quantity && v.color === value.color);
    if (collection === "legacyImports") {
      if (keys(value, ["source"])) return item(value.source, id) && !Object.hasOwn(value.source, "revision");
      if (keys(value, ["source", "before", "revision", "choice", "operation"]) && value.before === null) return itemId(id) && item(value.source, id) && !Object.hasOwn(value.source, "revision") && revision(value.revision) && ["account", "legacy"].includes(value.choice) && operation(value.operation) && value.operation !== "";
      return keys(value, ["source", "before", "revision", "choice"], ["operation"]) && item(value.source, id) && !Object.hasOwn(value.source, "revision") && item(value.before, id) && revision(value.revision) && value.before.revision === value.revision && ["account", "legacy"].includes(value.choice) && optional(value, "operation", v => operation(v) && v !== "");
    }
    return false;
  } catch { return false; }
}
function recognizedRevisionedAbsentPair(id,source,decision){
 try{return recognizedCartProtocolRecord('guestTransfers',id,source) && Object.hasOwn(source,'selection') && recognizedCartProtocolRecord('revisionedAbsentDecisions',id,decision) && source.itemId===decision.itemId && source.quantity===decision.quantity;}
 catch{return false;}
}
function recognizedRevisionedAbsentTriple(id,source,decision,followup){
 try{return recognizedRevisionedAbsentPair(id,source,decision)&&recognizedCartProtocolRecord('revisionedAbsentFollowups',id,followup)&&followup.itemId===source.itemId;}
 catch{return false;}
}
function recognizedRevisionedAbsentChain(id,source,decision,records){
 try{
  if(!recognizedRevisionedAbsentPair(id,source,decision)||!Array.isArray(records)||records.length>33)return false;
  let minimumRevision=decision.afterSeq;
  for(let i=0;i<records.length;i++){
   const record=records[i],expected=id+'r'.repeat(i);
   if(!record||record.id!==expected||!recognizedCartProtocolRecord('revisionedAbsentFollowups',expected,record.data)||record.data.itemId!==source.itemId)return false;
   if(record.data.abandoned!==true){if(record.data.beforeSeq<minimumRevision)return false;minimumRevision=record.data.afterSeq;}
  }
  return true;
 }catch{return false;}
}
module.exports = { recognizedCartProtocolRecord, recognizedDamagedTransferPair, recognizedRevisionedAbsentPair, recognizedRevisionedAbsentTriple, recognizedRevisionedAbsentChain };
