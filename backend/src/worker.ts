import { pool, migrate } from "./db";
import { deliverFakeGatewayEvents, expireHolds, processOutbox } from "./domain";

let stopping = false;

async function runWorker() {
  await migrate();
  console.log("Ticketing background worker started.");

  while (!stopping) {
    try {
      const outbox = await processOutbox();
      const delayedPayments = await deliverFakeGatewayEvents();
      const expiredHolds = await expireHolds();
      if (outbox.tickets || outbox.refunds || delayedPayments || expiredHolds) {
        console.log(
          `Processed tickets=${outbox.tickets}, refunds=${outbox.refunds}, delayed_payments=${delayedPayments}, expired_holds=${expiredHolds}.`,
        );
      }
    } catch (error) {
      console.error("Background work failed; retrying on the next cycle.", error);
    }

    await new Promise<void>((resolve) => setTimeout(resolve, 3_000));
  }
}

function shutdown() {
  stopping = true;
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

runWorker()
  .catch((error) => {
    console.error("Background worker could not start.", error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
