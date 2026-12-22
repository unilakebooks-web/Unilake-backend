import http from 'http'
import app from './app.js';
import { config } from './config/env.js';
import { logger } from './lib/logger.js';
import { setupWebSocket } from './websocket/wsServer.js';
import { initJobs } from './jobs/workers/index.js';
import { closeWebSocketClients, drainHttpServer, runGracefulShutdown } from './lib/gracefulShutdown.js';
import { prisma } from './lib/prisma.js';
import { redisClient } from './lib/redis.js';
import "./lib/razorpay.js";


const server = http.createServer(app) 
const wss = setupWebSocket(server)
const closeJobs = initJobs();

server.listen(config.port, () => {
  logger.info(`Server is running in on port ${config.port}`);
  // Opens the first database connection now, so the first visitor after a cold start does not wait for it.
  // Not awaited and never fatal: a failure here is only a warning, the next real query tries again.
  prisma.$queryRaw`SELECT 1`.catch((err) => logger.warn({ err }, "Database warm-up failed"));
});

// Cloud Run stops the container 10 seconds after SIGTERM, so everything has to be over by about 8 seconds.
const SHUTDOWN_HARD_LIMIT_MS = 8000;
let shuttingDown = false;

const shutDown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  // The workers stop taking new jobs at once and finish the running ones while the requests drain, so the two
  // waits overlap. The step below only waits for the result; a failure is reported there, not as an unhandled one.
  const jobsClosed = Promise.resolve().then(closeJobs);
  jobsClosed.catch(() => {});
  void runGracefulShutdown(
    signal,
    [
      {
        // No new visitors; requests being answered finish, WebSocket visitors are told to leave and idle
        // connections are closed, all before Redis and the database go away. Anything still busy is cut by the limit.
        name: "http server",
        limitMs: 2500,
        run: () => drainHttpServer(server, () => closeWebSocketClients(wss)),
      },
      // Running page jobs get the time that is left (they have been finishing since the signal arrived, so up to
      // about 6 seconds in all). One that is not done by then keeps its place in the queue until its lock lapses and
      // is then picked up again, waiting for the image job it already paid for.
      { name: "workers", limitMs: 3500, run: () => jobsClosed },
      { name: "redis", limitMs: 700, run: () => redisClient.quit() },
      { name: "database", limitMs: 500, run: () => prisma.$disconnect() },
    ],
    SHUTDOWN_HARD_LIMIT_MS
  );
};

process.on("SIGTERM", () => shutDown("SIGTERM"));
process.on("SIGINT", () => shutDown("SIGINT"));
