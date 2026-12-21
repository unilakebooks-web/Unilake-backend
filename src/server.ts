import http from 'http'
import app from './app.js';
import { config } from './config/env.js';
import { logger } from './lib/logger.js';
import { setupWebSocket } from './websocket/wsServer.js';
import { initJobs } from './jobs/workers/index.js';
import { runGracefulShutdown } from './lib/gracefulShutdown.js';
import { prisma } from './lib/prisma.js';
import { redisClient } from './lib/redis.js';
import "./lib/razorpay.js";


const server = http.createServer(app) 
setupWebSocket(server)
const closeJobs = initJobs();

server.listen(config.port, () => {
  logger.info(`Server is running in on port ${config.port}`);
});

// Cloud Run stops the container 10 seconds after SIGTERM, so everything has to be over by about 8 seconds.
const SHUTDOWN_HARD_LIMIT_MS = 8000;
let shuttingDown = false;

const shutDown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  void runGracefulShutdown(
    signal,
    [
      {
        // No new visitors. Requests already being answered finish before Redis and the database go away; idle
        // connections are closed so the wait does not hang on them. A request still busy after the limit is cut.
        name: "http server",
        limitMs: 3000,
        run: () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeIdleConnections();
          }),
      },
      // Running page jobs get the time that is left. One that is not done by then keeps its place in the queue until
      // its lock lapses and is then picked up again, waiting for the image job it already paid for.
      { name: "workers", limitMs: 3000, run: closeJobs },
      { name: "redis", limitMs: 1000, run: () => redisClient.quit() },
      { name: "database", limitMs: 1000, run: () => prisma.$disconnect() },
    ],
    SHUTDOWN_HARD_LIMIT_MS
  );
};

process.on("SIGTERM", () => shutDown("SIGTERM"));
process.on("SIGINT", () => shutDown("SIGINT"));
