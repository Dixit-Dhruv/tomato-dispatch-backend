import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { config } from "./config.ts";

function queueConnection(): Redis {
  return new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true
  });
}

export const dispatchQueue = new Queue<{ orderId: string }>("dispatch", {
  connection: queueConnection(),
  defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 5000 }
});

export const offerExpiryQueue = new Queue<{ offerId: string }>("offer-expiry", {
  connection: queueConnection(),
  defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 5000 }
});

export async function enqueueDispatch(orderId: string): Promise<void> {
  await dispatchQueue.add("dispatch-order", { orderId });
}
