import dotenv from "dotenv";
import { normalizeSweepSecret } from "../utils/sweepAuth.js";
import { MIN_SECRET_LENGTH, shortSecrets } from "./secretStrength.js";
import { DEFAULT_DAILY_PREVIEW_JOB_CAP, positiveIntegerOr, positiveNumberOr } from "./usageLimits.js";
import { DEFAULT_PAYMENT_MESSAGE_RETENTION_DAYS } from "./paymentMessages.js";
import { isGenerationDrainOnly } from "./generation.js";

dotenv.config();

const requriedVariables = [
  "PORT",
  "DATABASE_URL",
  "DIRECT_URL",
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_PRIVATE_BUCKET_NAME",
  "R2_PUBLIC_BUCKET_NAME",
  "R2_ENDPOINT",
  "R2_PUBLIC_URL_BASE",
  "REDIS_URL",
  "FACEBOOK_CLIENT_ID",
  "FACEBOOK_CLIENT_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "BETTER_AUTH_URL",
  "BETTER_AUTH_SECRET",
  "RUNPOD_ENDPOINT_ID",
  "RUNPOD_API_KEY",
  "RAZORPAY_KEY_ID",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
  "SHIPROCKET_EMAIL",
  "SHIPROCKET_PASSWORD",
  "SHIPROCKET_PICKUP_LOCATION_NAME",
  "SHIPROCKET_WEBHOOK_TOKEN",
  "RESEND_API_KEY",
  "EMAIL_FROM_ADDRESS",
  "EMAIL_FROM_NAME",
  "FRONTEND_URL",
] as const;

for (const envVar of requriedVariables) {
  if (!process.env[envVar]) {
    console.error(
      `🚨 FATAL ERROR: Missing required environment variable: ${envVar}`
    );
    process.exit(1);
  }
}

export const config = {
  port: parseInt(process.env.PORT as string, 10),
  nodeEnv: process.env.NODE_ENV || "development",
  DATABASE_URL: process.env.DATABASE_URL,
  DIRECT_URL: process.env.DIRECT_URL,
  googleId: process.env.GOOGLE_CLIENT_ID as string,
  googleSecret: process.env.GOOGLE_CLIENT_SECRET as string,
  betterAuthUrl: process.env.BETTER_AUTH_URL as string,
  facebookId: process.env.FACEBOOK_CLIENT_ID as string,
  facebookSecret: process.env.FACEBOOK_CLIENT_SECRET as string,
  // Public origin of the Next.js frontend, used to build links in customer
  // emails. Trailing slashes are stripped so `${frontendUrl}/path` never
  // doubles them. Local: http://localhost:3000. Production:
  // https://www.unilakekids.com - never the *.vercel.app domain, where login
  // does not work.
  frontendUrl: (process.env.FRONTEND_URL as string).replace(/\/+$/, ""),
  r2: {
    accountId: process.env.R2_ACCOUNT_ID as string,
    accessKeyId: process.env.R2_ACCESS_KEY_ID as string,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY as string,
    privateBucket: process.env.R2_PRIVATE_BUCKET_NAME as string,
    publicBucket: process.env.R2_PUBLIC_BUCKET_NAME as string,
    endpoint: process.env.R2_ENDPOINT as string,
    publicUrlBase: process.env.R2_PUBLIC_URL_BASE as string,
  },
  redis: {
    url: process.env.REDIS_URL as string,
  },
  runpod: {
    endpointId: process.env.RUNPOD_ENDPOINT_ID as string,
    apiKey: process.env.RUNPOD_API_KEY as string,
    // Optional. Seconds RunPod lets one job RUN (queue waiting does not count) before it ends the job as failed.
    // Sent with every job, so it does not depend on the endpoint's console setting (120 s there is close to a slow
    // first page: models load inside the first job, 49 to 77 s measured). RunPod allows 5 to 604800.
    // A missing, zero or invalid value means 300.
    executionTimeoutMs:
      Math.min(
        Math.max(positiveIntegerOr(process.env.RUNPOD_EXECUTION_TIMEOUT_SECONDS, 300), 5),
        604800
      ) * 1000,
    // Optional. The prepaid balance in US dollars below which the team is told, once a day, to top up (services/runpodBalance.service.ts).
    // A missing, zero or invalid value means 10.
    lowBalanceUsd: positiveNumberOr(process.env.RUNPOD_LOW_BALANCE_USD, 10),
    // Optional. The endpoint's max workers the team expects; once a day a lower value is mailed to the team
    // (services/runpodKeepAwake.service.ts). A missing, zero or invalid value means 7.
    expectedMaxWorkers: positiveIntegerOr(process.env.RUNPOD_EXPECTED_MAX_WORKERS, 7),
  },
  razorpay: {
    razorpayKeyId: process.env.RAZORPAY_KEY_ID!,
    razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET!,
    razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET!,
  },
  shiprocket: {
    email: process.env.SHIPROCKET_EMAIL!,
    password: process.env.SHIPROCKET_PASSWORD!,
    pickupLocationName: process.env.SHIPROCKET_PICKUP_LOCATION_NAME!,
    webhookToken: process.env.SHIPROCKET_WEBHOOK_TOKEN!,
  },
  // Shared secret for POST /api/internal/sweeps (Cloud Scheduler). Optional: when empty or shorter than 16 characters the endpoint answers 404.
  scheduledSweepSecret: normalizeSweepSecret(process.env.SWEEP_SECRET),
  email: {
    resendApiKey: process.env.RESEND_API_KEY!,
    fromAddress: process.env.EMAIL_FROM_ADDRESS!,
    fromName: process.env.EMAIL_FROM_NAME!,
  },
  // Optional. The signing secret of the email provider's webhook (Svix, starts with "whsec_"). Empty: POST /api/webhooks/resend
  // answers 404 and bounces and complaints are not recorded.
  resendWebhookSecret: process.env.RESEND_WEBHOOK_SECRET?.trim() || undefined,
  // Optional. "on" also counts failed coupon attempts per IP address (utils/attemptLimiter.ts). Leave it off until
  // the address the server reads from the proxy has been checked to be the visitor's own; otherwise every visitor
  // would share one counter. Anything else means off.
  couponIpLimitEnabled: process.env.COUPON_IP_LIMIT === "on",
  // Optional. "on" limits how often one visitor address can start, upload for and generate books (middlewares/limitUsage.ts).
  // Leave it off until the address the server reads from the proxy has been checked to be the visitor's own; otherwise every
  // visitor would share one counter. Anything else means off.
  usageLimitIpEnabled: process.env.USAGE_LIMIT_IP === "on",
  // Optional. "on" counts, per book page and day, how many times a reader looked at it (services/readerStats.service.ts). Nothing
  // about the reader is stored. Anything else means off: the route answers and counts nothing.
  readerStatsEnabled: process.env.READER_STATS_ON === "on",
  // Optional. "on" limits how often one visitor address can open the live progress connection (websocket/wsServer.ts).
  // Leave it off until the address the server reads from the proxy has been checked to be the visitor's own; otherwise every
  // visitor would share one counter. Anything else means off.
  wsLimitIpEnabled: process.env.WS_LIMIT_IP === "on",
  // Optional. "on" makes the sign-in attempt limit count the address this server trusts instead of the first X-Forwarded-For
  // entry, which the caller can make up (middlewares/authClientAddress.ts). Leave it off until that address has been checked
  // behind the live proxy. Anything else means off.
  authLimitIpEnabled: process.env.AUTH_LIMIT_IP === "on",
  // Optional. The most free preview page jobs accepted per UTC day over all visitors. A missing, zero or invalid value means the default.
  dailyPreviewJobCap: positiveIntegerOr(process.env.DAILY_PREVIEW_JOB_CAP, DEFAULT_DAILY_PREVIEW_JOB_CAP),
  // Optional. "on" lets the hourly purge sweep delete staff activity log rows older than the retention period (config/staffActivityLog.ts).
  // Anything else means report only: the sweep counts and logs the rows that are due and deletes none.
  staffLogPurgeEnabled: process.env.STAFF_LOG_PURGE === "on",
  // Optional. Days after which the payer's personal details are removed from a stored payment message. A missing, zero or invalid value means the default.
  paymentMessageRetentionDays: positiveIntegerOr(process.env.PAYMENT_MESSAGE_RETENTION_DAYS, DEFAULT_PAYMENT_MESSAGE_RETENTION_DAYS),
  // Optional. "on" lets the daily sweep remove them (services/paymentMessagePurge.service.ts). Anything else means report only.
  paymentMessagePurgeEnabled: process.env.PAYMENT_MESSAGE_PURGE === "on",
  // Optional. "on" lets the scheduled sweep run customers' erasure requests once their waiting period has ended.
  // Anything else means they run only when an admin runs them.
  dataErasureAutoRunEnabled: process.env.DATA_ERASURE_AUTO_RUN === "on",
  // Optional, comma separated: where the team's own alerts go (new paid order, new contact enquiry, daily summary).
  // Empty means none of them is sent. Entries without an "@" are ignored.
  teamAlertEmails: [
    ...new Set(
      (process.env.TEAM_ALERT_EMAILS ?? "")
        .split(",")
        .map((address) => address.trim().toLowerCase())
        .filter((address) => address.includes("@"))
    ),
  ],
  // Optional. How many page generation jobs run at once in this process. A missing, zero or invalid value means 16.
  generationConcurrency: positiveIntegerOr(process.env.GENERATION_CONCURRENCY, 16),
  // Optional. How many of those jobs may be in the CPU heavy picture work (text stamping, JPEG conversion, the browser copy) at
  // the same moment; the others wait their turn. A missing, zero or invalid value means 1.
  generationHeavyStageLimit: positiveIntegerOr(process.env.GENERATION_HEAVY_STAGE_LIMIT, 1),
  // Optional. "on": page jobs run only inside POST /api/internal/generation/drain requests, which this server sends to itself
  // when it queues pages; "off": the always running worker takes them. Empty means ON in production when SWEEP_SECRET is set,
  // on purpose: production gets drain mode with no settings change. Elsewhere empty means off. To go back in production,
  // revert the change (or set GENERATION_DRAIN=off, which needs a Cloud Run settings change).
  generationDrainOnly: isGenerationDrainOnly(
    process.env.GENERATION_DRAIN,
    process.env.NODE_ENV || "development",
    normalizeSweepSecret(process.env.SWEEP_SECRET)
  ),
  // Development only (optional, comma separated): the only addresses that may receive mail when NODE_ENV is not "production".
  // Empty means no real mail leaves a development or test run. Ignored in production (lib/email.ts).
  devEmailAllowlist: (process.env.DEV_EMAIL_ALLOWLIST ?? "")
    .split(",")
    .map((address) => address.trim().toLowerCase())
    .filter(Boolean),
};

// A short secret is warned about (name and length, never the value) and, in production, stops the server at start-up like a missing
// variable. A release that cannot start never takes traffic, so the running version keeps serving until the secret is fixed.
for (const { name, length } of shortSecrets({
  RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
  SHIPROCKET_WEBHOOK_TOKEN: process.env.SHIPROCKET_WEBHOOK_TOKEN,
  BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
})) {
  console.warn(
    `WARNING: ${name} is only ${length} characters long; use at least ${MIN_SECRET_LENGTH} random characters.`
  );
  if (process.env.NODE_ENV === "production") {
    console.error(
      `🚨 FATAL ERROR: ${name} is shorter than ${MIN_SECRET_LENGTH} characters`
    );
    process.exit(1);
  }
}
