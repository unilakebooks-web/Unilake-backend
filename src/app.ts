import express from "express";
import helmet from "helmet";
import cors from "cors";
import compression from "compression";
import { pinoHttp } from "pino-http";
import { logger } from "./lib/logger.js";
import { errorHandler } from "./middlewares/errorHandler.js";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./lib/auth.js";
import { requireStaff } from "./middlewares/requireStaff.js";
import { staffActivityLog } from "./middlewares/staffActivityLog.js";
import adminRoutes from "./routes/admin.js";
import { clearPublicCacheAfterWrite } from "./middlewares/clearPublicCache.js";
import publicRouter from "./routes/public.js";
import userRouter from "./routes/user.js";
import { requireLoggedIn } from "./middlewares/requireLoggedIn.js";
import webhookRouter from "./routes/webhooks.js";
import internalRouter from "./routes/internal.js";
import { isAllowedOrigin, isCrossSiteRequest, isForeignWrite } from "./utils/corsOrigin.js";
import { config } from "./config/env.js";
import { TRUSTED_PROXY_HOPS } from "./utils/clientAddress.js";
import { authClientAddress } from "./middlewares/authClientAddress.js";
import { limitUsage } from "./middlewares/limitUsage.js";
import { deepHealthHandler } from "./controllers/health.controller.js";

(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};

const app = express();
app.set("trust proxy", TRUSTED_PROXY_HOPS);

// app.use(
//   pinoHttp({
//     logger: logger,
//   })
// );
app.use((req, res, next) => {
  if (isForeignWrite(req.headers.origin, req.method, config.nodeEnv)) {
    res.status(403).json({
      success: false,
      error: { code: "ORIGIN_NOT_ALLOWED", message: "This website address is not allowed." },
    });
    return;
  }
  if (isCrossSiteRequest(req.headers["sec-fetch-site"] as string | undefined, req.method, req.path)) {
    res.status(403).json({
      success: false,
      error: { code: "CROSS_SITE_REQUEST", message: "This request came from another website." },
    });
    return;
  }
  next();
});
app.use(
  cors({
    origin(origin, callback) {
      // No Origin header = same-origin navigation, curl, or Render's health check.
      if (!origin) return callback(null, true);
      if (isAllowedOrigin(origin, config.nodeEnv)) return callback(null, true);

      // Unknown address: answer without CORS headers so the browser refuses to
      // share the reply. Not an error, so it is not logged as one.
      return callback(null, false);
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
    // Without this the browser hides Retry-After from the site's own code on 429 and 503 answers.
    exposedHeaders: ["Retry-After"],
  })
);
// Text answers (the comic list, the session poll) shrink to about a third. Only bodies of 1 KB or more are
// compressed, and the default filter leaves images, PDFs and other already compressed types alone. The ETag is
// made before this runs, so a repeat visit still gets its 304, and Vary: Accept-Encoding keeps a shared cache
// from handing a compressed copy to a caller that did not ask for one. WebSocket upgrades never pass through
// here (the http server answers them), and the webhook routes only have their reply compressed, never their request.
app.use(compression({ threshold: 1024 }));
app.use(helmet());
app.all("/api/auth/*splat", authClientAddress, toNodeHandler(auth));

// Webhooks must be mounted BEFORE express.json() so signature verification
// can read the exact raw bytes as sent by the provider. Same pattern as Better Auth.
app.use("/api/webhooks", express.raw({ type: "application/json" }), webhookRouter);

app.use(express.json());

app.get("/health", (req, res) => {
  res.send("Server is wroking perfectly fine!");
});
// Checks the database and Redis too. /health stays as it is: the start-up probes use it and must not depend on them.
app.get("/health/deep", limitUsage("healthDeep"), deepHealthHandler);
app.use("/api/admin", requireStaff, staffActivityLog, clearPublicCacheAfterWrite, adminRoutes);
app.use("/api/user", requireLoggedIn, userRouter);
app.use("/api/public", publicRouter);
app.use("/api/internal", internalRouter);

app.use(errorHandler);

export default app;
