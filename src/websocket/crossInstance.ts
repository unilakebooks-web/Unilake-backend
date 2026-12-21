import { randomUUID } from "node:crypto";
import { redisClient } from "../lib/redis.js";
import { logger } from "../lib/logger.js";

/**
 * A page job can run on a different server instance than the one the visitor's WebSocket is connected to.
 * The instance that emits an event also publishes it through Redis, and every other instance hands it to its
 * own sockets for that session. Fails open: if Redis is not ready or throws, the event still reaches the
 * sockets on this instance, and the page's own polling covers the rest.
 */

const CHANNEL = "ws:session-events";

// Tells an instance its own messages apart, so a socket is never sent the same event twice.
const instanceId = randomUUID();

type Store = {
  status?: string;
  publish(channel: string, message: string): Promise<number>;
  duplicate(): SubscriberStore;
};

type SubscriberStore = {
  on(event: string, listener: (...args: any[]) => void): unknown;
  subscribe(channel: string): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): void;
};

/** Hands an event to the other instances. Not waited for: the visitor on this instance already has it. */
export function publishToOtherInstances(
  sessionId: string,
  message: string,
  getStore: () => Pick<Store, "status" | "publish"> = () => redisClient
): void {
  try {
    const store = getStore();
    if (store.status !== undefined && store.status !== "ready") return;
    store
      .publish(CHANNEL, JSON.stringify({ from: instanceId, sessionId, message }))
      .catch((err) => {
        logger.warn({ err, sessionId }, "Could not pass a session event to other instances");
      });
  } catch (err) {
    logger.warn({ err, sessionId }, "Could not pass a session event to other instances");
  }
}

/**
 * Starts listening for events from other instances. The subscriber is its own connection (a subscribing
 * connection cannot run other commands). Returns a function that stops it.
 */
export function startSessionEventBridge(
  deliver: (sessionId: string, message: string) => void,
  getStore: () => Pick<Store, "duplicate"> = () => redisClient
): () => void {
  let subscriber: SubscriberStore | null = null;
  try {
    subscriber = getStore().duplicate();
    subscriber.on("error", (err) => {
      logger.warn({ err }, "Session event bridge connection error");
    });
    // ioredis subscribes again on its own after a reconnect.
    subscriber.on("message", (_channel: string, raw: string) => {
      try {
        const event = JSON.parse(raw);
        if (event.from === instanceId) return;
        if (typeof event.sessionId === "string" && typeof event.message === "string") {
          deliver(event.sessionId, event.message);
        }
      } catch (err) {
        logger.warn({ err }, "Ignored an unreadable session event");
      }
    });
    subscriber.subscribe(CHANNEL).catch((err) => {
      logger.warn({ err }, "Could not subscribe to session events from other instances");
    });
  } catch (err) {
    logger.warn({ err }, "Session event bridge did not start; events reach this instance only");
  }
  return () => {
    const open = subscriber;
    subscriber = null;
    if (!open) return;
    open.quit().catch(() => open.disconnect());
  };
}
