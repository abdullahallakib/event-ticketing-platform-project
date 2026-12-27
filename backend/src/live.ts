import { createClient, RedisClientType } from "redis";
import { config } from "./config";

let publisher: RedisClientType | undefined;

export async function publishSeatChange(eventId: number, change: { revision: number; changes: Array<{ seat: string; state: string }> }): Promise<void> {
  if (process.env.DISABLE_REDIS_PUBLISH === "1") return;
  try {
    publisher ??= createClient({ url: config.redisUrl });
    if (!publisher.isOpen) await publisher.connect();
    await publisher.publish(`ticketing:event:${eventId}:seats`, JSON.stringify(change));
  } catch (error) {
    console.error("Could not publish seat update:", error);
  }
}
