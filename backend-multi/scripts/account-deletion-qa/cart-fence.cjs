'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const local = createRequire(path.resolve(__dirname, '../../package.json'));
const { initializeApp, deleteApp } = local('firebase-admin/app');
const { getFirestore, Timestamp } = local('firebase-admin/firestore');
const deployed = require('./control').createDeletionData;
const corrected = local('./src/services/accountDeletionData').createDeletionData;
const host = process.env.FIRESTORE_EMULATOR_HOST;
assert.equal(host,'127.0.0.1:18191');
(async()=>{
  const app=initializeApp({projectId:'demo-5a-deployed-audit'});const db=getFirestore(app);
  try {
    const result={};
    for(const [name,factory] of [['deployed',deployed],['corrected',corrected]]){
      const uid='synthetic-'+name+'-'+require('node:crypto').randomUUID(), prefix=`carts/${uid}`, id='a'.repeat(32), selection={id:'shoe',name:'QA',quantity:2,price:10,currency:'USD',color:null}, stamp=Timestamp.fromMillis(1000);
      const item=db.doc(`${prefix}/items/shoe`), receipt=db.doc(`${prefix}/guestTransfers/${id}`), marker=db.doc(`${prefix}/meta/revisionProtocol`), revision=db.doc(`${prefix}/revisions/shoe`);
      const batch=db.batch();batch.set(item,{...selection,revision:1,transferId:id});batch.set(receipt,{itemId:'shoe',quantity:2,revision:1,selection,createdAt:stamp});batch.set(marker,{version:1,activatedAt:stamp});batch.set(revision,{seq:1,present:true,resolution:'',transfer:id});batch.set(db.doc(`accountDeletions/${uid}`),{status:'cleaning',leaseOwner:'qa-worker',leaseUntil:10000});await batch.commit();
      const run=db.runTransaction.bind(db);let pending=true;db.runTransaction=async(...args)=>{if(pending){pending=false;await marker.set({version:1,activatedAt:Timestamp.fromMillis(2000)});}return run(...args);};
      let status;try{status=await factory({db,auth:{getUser:async()=>({customClaims:{}})},hasMongoOrders:async()=>false,mongoOrderInventoryVerified:async()=>true}).purge(uid,{owner:'qa-worker',now:()=>1000});}finally{db.runTransaction=run;}
      const snapshots=await db.getAll(item,receipt,revision,marker);result[name]={status,units:snapshots[0].data()?.quantity??0,receipts:snapshots[1].exists?1:0,revisionPresent:snapshots[2].exists,activation:snapshots[3].data().activatedAt.toMillis()};
    }
    assert.deepEqual(result.deployed,{status:{done:false},units:0,receipts:0,revisionPresent:false,activation:2000});
    assert.deepEqual(result.corrected,{status:{review:'DATA_INVENTORY_REVIEW'},units:2,receipts:1,revisionPresent:true,activation:2000});
    console.log(JSON.stringify(result,null,2));
  }finally{await db.terminate();await deleteApp(app);}
})().catch(e=>{console.error(e.name);process.exitCode=1;});
