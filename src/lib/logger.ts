// src/lib/logger.ts
import pino from "pino";
import { config } from "../config/env.js";

const isDev = config.nodeEnv === "development";

// Personal and secret fields are replaced, not removed, so a log line still
// shows that the field was present. Each name is covered at the top level and
// one and two levels down (for example req.body.email or order.session.email).
const REDACTED_FIELDS = [
  "email",
  "notificationEmail",
  "phone",
  "shippingName",
  "shippingLine1",
  "shippingLine2",
  "shippingPhone",
  "token",
  "body",
];

export const logRedaction = {
  paths: [
    ...REDACTED_FIELDS.flatMap((f) => [f, `*.${f}`, `*.*.${f}`]),
    "req.headers.cookie",
    "req.headers.authorization",
    "*.headers.cookie",
    "*.headers.authorization",
  ],
  censor: "[Redacted]",
};

export const logger = pino({
  level: isDev ? "debug" : "info",
  redact: logRedaction,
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