import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import {
  SVIX_TOLERANCE_SECONDS,
  verifySvixSignature,
} from "../../src/lib/svixSignature.js";

const KEY = Buffer.from("a-test-signing-key-of-some-length");
const SECRET = `whsec_${KEY.toString("base64")}`;
const BODY = JSON.stringify({
  type: "email.delivered",
  data: { email_id: "e1" },
});
const NOW = 1_800_000_000;

const sign = (id: string, ts: number, body: string) =>
  `v1,${createHmac("sha256", KEY).update(`${id}.${ts}.${body}`).digest("base64")}`;

const check = (over: Partial<Parameters<typeof verifySvixSignature>[0]> = {}) =>
  verifySvixSignature({
    secret: SECRET,
    rawBody: BODY,
    id: "msg_1",
    timestamp: String(NOW),
    signature: sign("msg_1", NOW, BODY),
    nowSeconds: NOW,
    ...over,
  });

describe("verifySvixSignature", () => {
  it("accepts a correctly signed delivery", () => {
    expect(check()).toBe(true);
  });

  it("accepts when one of several signatures (a rotated secret) matches", () => {
    expect(check({ signature: `v1,AAAA ${sign("msg_1", NOW, BODY)}` })).toBe(
      true
    );
  });

  it("refuses a changed body, id or timestamp", () => {
    expect(check({ rawBody: BODY + " " })).toBe(false);
    expect(check({ id: "msg_2" })).toBe(false);
    expect(check({ timestamp: String(NOW + 1) })).toBe(false);
  });

  it("refuses a missing header, a wrong secret and an unknown version", () => {
    expect(check({ id: undefined })).toBe(false);
    expect(check({ timestamp: undefined })).toBe(false);
    expect(check({ signature: undefined })).toBe(false);
    expect(
      check({
        secret: `whsec_${Buffer.from("another-secret-key").toString("base64")}`,
      })
    ).toBe(false);
    expect(
      check({ signature: sign("msg_1", NOW, BODY).replace("v1", "v2") })
    ).toBe(false);
  });

  it("refuses a delivery outside the time window in both directions, and a timestamp that is not a number", () => {
    const old = NOW - SVIX_TOLERANCE_SECONDS - 1;
    expect(
      check({ timestamp: String(old), signature: sign("msg_1", old, BODY) })
    ).toBe(false);
    const future = NOW + SVIX_TOLERANCE_SECONDS + 1;
    expect(
      check({
        timestamp: String(future),
        signature: sign("msg_1", future, BODY),
      })
    ).toBe(false);
    expect(check({ timestamp: "abc" })).toBe(false);
  });
});
