// The lock settings of the page generation worker. A running page job keeps its place in the queue
// only while this process renews the lock, and the process also answers visitors, so the lock has to
// outlast a long stall (before: 30 seconds, and a stalled job paid the image service a second time).
import { describe, expect, it } from "vitest";
import {
  GENERATION_LOCK_DURATION_MS,
  GENERATION_LOCK_RENEW_MS,
  GENERATION_MAX_STALLED_COUNT,
  GENERATION_STALLED_CHECK_MS,
} from "../../src/config/generation.js";

describe("page generation lock settings", () => {
  it("lets the process miss several renewals before the lock lapses", () => {
    expect(GENERATION_LOCK_DURATION_MS).toBeGreaterThanOrEqual(5 * GENERATION_LOCK_RENEW_MS);
  });

  it("outlasts the 30 second default it replaces", () => {
    expect(GENERATION_LOCK_DURATION_MS).toBeGreaterThan(30 * 1000);
  });

  it("runs a stalled page again at most once, so a page is never paid for over and over", () => {
    expect(GENERATION_MAX_STALLED_COUNT).toBe(1);
    expect(GENERATION_STALLED_CHECK_MS).toBeGreaterThan(0);
  });
});
