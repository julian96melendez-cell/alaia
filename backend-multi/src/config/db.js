"use strict";
const mongoose = require("mongoose");

async function logCoordinatorDestination(db) {
  const collections = ["orderWriteCoordination", "orderWriteCoordinationReviews"];
  try {
    const visible = await db.listCollections(
      { name: { $in: collections } },
      { nameOnly: true, maxTimeMS: 2000 },
    ).toArray();
    const names = new Set(visible.map(({ name }) => name));
    const database = /^[A-Za-z0-9_-]{1,63}$/.test(db.databaseName) ? db.databaseName : "unrecognized";
    console.log("5A_COORDINATOR_DB_DIAGNOSTIC", JSON.stringify({
      database,
      orderWriteCoordinationVisible: names.has(collections[0]),
      orderWriteCoordinationReviewsVisible: names.has(collections[1]),
    }));
  } catch {
    console.warn("5A_COORDINATOR_DB_DIAGNOSTIC unavailable");
  }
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
