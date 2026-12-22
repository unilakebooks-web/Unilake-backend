import { createHash } from "node:crypto";
import { countShared } from "./sharedThrottle.js";

type Rule = { window: number; max: number };
type Entry = { count: number; lastRequest: number; expiresAt: number };

const MEMORY_MAX_ENTRIES = 10_000;

/**
 * Where the sign-in library counts requests for its own rate limit. By default it counts in this server's memory,
 * so with several instances every one of them let a caller make the full number of attempts. The count is kept in
 * Redis instead, shared by all instances, with the window starting at the first request (the library's own
 * behaviour for a shared store). When Redis is not ready or does not answer, the request is counted in memory,
 * exactly as before, and is never refused for that reason.
 */
export function createAuthRateLimitStorage(
  count: typeof countShared = countShared
) {
  const memory = new Map<string, Entry>();

  function consumeInMemory(key: string, rule: Rule) {
    const now = Date.now();
    for (const [k, entry] of memory) {
      if (now >= entry.expiresAt) memory.delete(k);
    }
    if (memory.size > MEMORY_MAX_ENTRIES) memory.clear();
    const entry = memory.get(key);
    if (!entry || now - entry.lastRequest > rule.window * 1000) {
      memory.set(key, {
        count: 1,
        lastRequest: now,
        expiresAt: now + rule.window * 1000,
      });
      return { allowed: true, retryAfter: null };
    }
    if (entry.count >= rule.max) {
      return {
        allowed: false,
        retryAfter: Math.ceil(
          (entry.lastRequest + rule.window * 1000 - now) / 1000
        ),
      };
    }
    entry.count += 1;
    entry.lastRequest = now;
    entry.expiresAt = now + rule.window * 1000;
    return { allowed: true, retryAfter: null };
  }

  return {
    // The library calls consume when it exists; these two only satisfy its storage shape.
    get: async (key: string) => {
      const entry = memory.get(key);
      return entry
        ? { key, count: entry.count, lastRequest: entry.lastRequest }
        : null;
    },
    set: async (key: string, value: { count: number; lastRequest: number }) => {
      memory.set(key, {
        count: value.count,
        lastRequest: value.lastRequest,
        expiresAt: Date.now() + 60_000,
      });
    },
    consume: async (key: string, rule: Rule) => {
      // The key holds the request path, which the caller chooses: hashed so it stays short and plain.
      const shared = await count(
        `auth-rate:${createHash("sha256").update(key).digest("hex").slice(0, 32)}`,
        rule.window
      );
      if (shared === null) return consumeInMemory(key, rule);
      return shared <= rule.max
        ? { allowed: true, retryAfter: null }
        : { allowed: false, retryAfter: rule.window };
    },
  };
}
