import http from "node:http";
import { createClient } from "redis";
import { config } from "./config";
import { createApp } from "./app";
import { migrate, pool } from "./db";
import { attachSeatWebSockets } from "./websocket";

async function main() {
  await migrate();
  const { app, redis, sessionStore } = createApp();
  if (!redis.isOpen) await redis.connect();
  const server = http.createServer(app);
  const subscribers = createClient({ url: config.redisUrl });
  await subscribers.connect();
  const websocketServer = attachSeatWebSockets(server, subscribers, sessionStore, pool);

  server.listen(config.port, "0.0.0.0", () => {
    console.log(`Ticketing API listening on :${config.port}`);
  });
  const shutdown = () => {
    websocketServer.close();
    server.close(() => {
      void Promise.allSettled([subscribers.quit(), redis.quit(), pool.end()]).finally(() => process.exit(0));
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
