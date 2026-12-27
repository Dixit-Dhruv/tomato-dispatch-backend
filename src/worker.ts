import "dotenv/config";
import { pool } from "./db.ts";
import { redis } from "./redis.ts";
import { startDispatchWorkers } from "./dispatch.ts";
import { dispatchQueue, offerExpiryQueue } from "./queues.ts";

const workers = startDispatchWorkers();
console.log("Dispatch workers started");

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down: ${signal}`);
  await workers.close();
  await Promise.all([dispatchQueue.close(), offerExpiryQueue.close()]);
  await redis.quit();
  await pool.end();
};

process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));
