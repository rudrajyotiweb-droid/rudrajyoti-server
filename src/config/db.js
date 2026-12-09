import mongoose from "mongoose";
import { env } from "./env.js";
import { logger } from "../utils/logger.js";

mongoose.set("strictQuery", true);

let listenersAttached = false;

export async function connectDB({ retries = 5 } = {}) {
  if (!listenersAttached) {
    listenersAttached = true;
    mongoose.connection.on("disconnected", () => logger.warn("MongoDB disconnected"));
    mongoose.connection.on("reconnected", () => logger.info("MongoDB reconnected"));
    mongoose.connection.on("error", (err) => logger.error({ err }, "MongoDB connection error"));
  }

  for (let attempt = 1; ; attempt++) {
    try {
      await mongoose.connect(env.MONGODB_URI, {
        serverSelectionTimeoutMS: 15_000,
        maxPoolSize: 20,
        autoIndex: true,
      });
      logger.info({ db: mongoose.connection.name }, "MongoDB connected");
      await detectTransactions();
      return mongoose.connection;
    } catch (err) {
      logger.error({ err: err.message, attempt }, "MongoDB connection failed");
      if (attempt >= retries) throw err;
      await new Promise((r) => setTimeout(r, Math.min(2000 * attempt, 10_000)));
    }
  }
}

export async function disconnectDB() {
  try {
    await mongoose.disconnect();
  } catch (err) {
    logger.error({ err }, "Error while disconnecting MongoDB");
  }
}

export const dbReady = () => mongoose.connection.readyState === 1;

/**
 * Wallet money moves (consultation add-on) use multi-document transactions, which need a replica set
 * (every MongoDB Atlas cluster is one). On a standalone server the wallet refuses to move money
 * instead of risking a half-applied change; the rest of the API is unaffected.
 */
let txSupported = false;
async function detectTransactions() {
  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    txSupported = !!(hello.setName || hello.msg === "isdbgrid");
  } catch {
    txSupported = false;
  }
  if (!txSupported) logger.error("MongoDB is not a replica set — wallet and consultation billing are disabled (use Atlas or a replica set).");
}
export const transactionsSupported = () => txSupported;
