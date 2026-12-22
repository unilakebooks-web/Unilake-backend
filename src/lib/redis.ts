import {Redis} from "ioredis"
import { config } from "../config/env.js"
import { logger } from "./logger.js"
import { logRedisProblem } from "./redisLog.js"


declare global {
    var _redisClient: Redis | undefined
}

// Shared by the queues, and copied by every worker for its waiting connection.
// - retryStrategy: the real change. Keeps retrying for as long as the process lives (the queues are useless without
//   Redis, and a process that gave up would never recover), but never waits more than 5 s between tries.
// - connectTimeout: 10 s is the library default; written out so the value is visible and does not change with it.
//   A process short of CPU just after a deploy hit "connect ETIMEDOUT" with it.
// Left at their defaults on purpose: enableOfflineQueue stays on (the queue library sends commands before the
// connection is ready); callers that must not wait for Redis bound the wait themselves (utils/queueWait.ts and
// utils/attemptLimiter.ts), because a command sent while Redis is down is held and sent after it is back.
const connectionOptions = {
    connectTimeout: 10_000,
    retryStrategy: (times: number) => Math.min(times * 200, 5_000),
    maxRetriesPerRequest: null,// this command here is required by bull MQ and stops the redis from retrying the job on its own and let the BullMQ handle the retry or backoff logic on its own
}

export const redisClient = global._redisClient || new Redis(config.redis.url, connectionOptions)

if (config.nodeEnv !== "production") {
  global._redisClient = redisClient;
}

redisClient.on("ready", () => {
    logger.info("Succesfully connected to Redis")
})

redisClient.on("error", (error) => {
    logRedisProblem(error, "client")
})