// src/lib/logger.ts
import pino from "pino";
import { config } from "../config/env.js";
import { LOG_CENSOR } from "./logCensor.js";

const isDev = config.nodeEnv === "development";

// Personal and secret fields are replaced, not removed, so a log line still
// shows that the field was present. Each name is covered at the top level and
// one and two levels down (for example order.session.email). A request body is
// hidden only under req, so other fields called body (such as the text of a
// RunPod error reply) stay readable.
const REDACTED_FIELDS = [
  "email",
  "Email",
  "EMAIL",
  "notificationEmail",
  "createdByEmail",
  "changedByEmail",
  "syncedByEmail",
  "modeChangedByEmail",
  "adminEmail",
  "phone",
  "Phone",
  "PHONE",
  "whatsappPhone",
  "shippingName",
  "shippingLine1",
  "shippingLine2",
  "shippingCity",
  "shippingState",
  "shippingZip",
  "shippingPhone",
  "addressLine1",
  "addressLine2",
  "childName",
  "customerName",
  "token",
];

export const logRedaction = {
  paths: [
    ...REDACTED_FIELDS.flatMap((f) => [f, `*.${f}`, `*.*.${f}`]),
    "req.body",
    "*.req.body",
    // A body-parser error carries the raw request text in its body property.
    // Covered depths: err.body and error.body at the top level, and one level
    // down (x.err.body, x.error.body). Deeper than that is not covered.
    "err.body",
    "*.err.body",
    "error.body",
    "*.error.body",
    "req.headers.cookie",
    "req.headers.authorization",
    "*.headers.cookie",
    "*.headers.authorization",
  ],
  censor: LOG_CENSOR,
};

// Google Cloud Logging sets a log line's severity only from a field called "severity" (pino writes a number
// called "level", which it ignores), so without this every line is shown as the default severity and an
// alert cannot tell an error from a routine line. The numeric level stays as well. The text of the line stays
// in "msg". Not used in development: the pretty printer reads the numeric level.
const GOOGLE_SEVERITY: Record<string, string> = {
  trace: "DEBUG",
  debug: "DEBUG",
  info: "INFO",
  warn: "WARNING",
  error: "ERROR",
  fatal: "CRITICAL",
};

export const severityFormatter = {
  level: (label: string, number: number) => ({
    severity: GOOGLE_SEVERITY[label] ?? "DEFAULT",
    level: number,
  }),
};

export const logger = pino({
  level: isDev ? "debug" : "info",
  redact: logRedaction,
  ...(!isDev && { formatters: severityFormatter }),
  ...(isDev && {
    transport: {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "SYS:standard",
        ignore: "pid,hostname",
      },
    },
  }),
});