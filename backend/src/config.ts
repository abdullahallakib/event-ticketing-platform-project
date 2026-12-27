import "dotenv/config";

export const config = {
  port: Number(process.env.PORT ?? 8000),
  databaseUrl:
    process.env.DATABASE_URL ??
    `postgresql://${encodeURIComponent(process.env.POSTGRES_USER ?? "ticketing")}:${encodeURIComponent(process.env.POSTGRES_PASSWORD ?? "ticketing-dev-only")}@${process.env.POSTGRES_HOST ?? "localhost"}:${process.env.POSTGRES_PORT ?? "5432"}/${process.env.POSTGRES_DB ?? "ticketing"}`,
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379/0",
  sessionSecret:
    process.env.SESSION_SECRET ??
    "local-development-key-change-before-deploy",
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_fullstack_test",
  organizerEmail: process.env.SEED_ORGANIZER_EMAIL ?? "organizer@example.test",
  organizerPassword: process.env.SEED_ORGANIZER_PASSWORD ?? "organizer-demo-pass",
  customerEmail: process.env.SEED_CUSTOMER_EMAIL ?? "customer@example.test",
  customerPassword: process.env.SEED_CUSTOMER_PASSWORD ?? "customer-demo-pass",
  fakePaymentDelaySeconds: Number(process.env.FAKE_PAYMENT_DELAY_SECONDS ?? 540),
  secureCookies: process.env.COOKIE_SECURE === "1",
};
