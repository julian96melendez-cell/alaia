"use strict";
const mongoose = require("mongoose");

async function logCoordinatorDestination(db) {
  const collections = ["orderWriteCoordination", "orderWriteCoordinationReviews"];
  const databaseName = db?.databaseName;
  const database = typeof databaseName === "string" && /^[A-Za-z0-9_-]{1,63}$/.test(databaseName) ? databaseName : "unrecognized";
  const report = { database };
  try {
    const visible = await db.listCollections(
      { name: { $in: collections } },
      { nameOnly: true, authorizedCollections: true, maxTimeMS: 5000 },
    ).toArray();
    const names = new Set(visible.map(({ name }) => name));
    report.orderWriteCoordinationVisible = names.has(collections[0]);
    report.orderWriteCoordinationReviewsVisible = names.has(collections[1]);
  } catch (error) {
    report.collectionLookup = "unavailable";
    if (Number.isSafeInteger(error?.code)) report.code = error.code;
  }
  console.log("5A_COORDINATOR_DB_DIAGNOSTIC", JSON.stringify(report));
}

async function conectarDB() {
  if (!process.env.MONGO_URI) throw new Error("Falta MONGO_URI");
  console.log("Iniciando conexión a MongoDB");
  try {
    await mongoose.connect(process.env.MONGO_URI, {
      serverSelectionTimeoutMS: 10000,
      autoIndex: false,
      autoCreate: false,
    });
    console.log("MongoDB conectado correctamente");
    void logCoordinatorDestination(mongoose.connection.db);
  } catch {
    throw new Error("No se pudo conectar a MongoDB; revisa la configuración y disponibilidad");
  }
}
module.exports = conectarDB;
