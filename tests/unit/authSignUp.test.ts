// The real auth settings over an in-memory database: no new password accounts, existing ones
// still sign in, and Google and Facebook can still create accounts.
import { describe, it, expect, vi, beforeAll } from "vitest";
import { hashPassword } from "better-auth/crypto";
import { memoryAdapter } from "better-auth/adapters/memory";

const db = vi.hoisted(() => ({
  user: [] as any[],
  account: [] as any[],
  session: [] as any[],
  verification: [] as any[],
}));

vi.mock("better-auth/adapters/prisma", async () => ({
  prismaAdapter: () => memoryAdapter(db),
}));
// Redis is not part of this test: the shared throttles answer "unavailable", so the in-memory behaviour applies.
vi.mock("../../src/utils/sharedThrottle.js", () => ({
  claimShared: async () => null,
  countShared: async () => null,
  isHeldShared: async () => null,
  holdShared: () => {},
  releaseShared: () => {},
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: {} }));
vi.mock("../../src/config/env.js", () => ({
  config: {
    betterAuthUrl: "http://localhost:8080",
    googleId: "google-id",
    googleSecret: "google-secret",
    facebookId: "facebook-id",
    facebookSecret: "facebook-secret",
  },
}));

import { auth } from "../../src/lib/auth.js";

const post = (path: string, body: unknown) =>
  auth.handler(
    new Request(`http://localhost:8080/api/auth${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
      },
      body: JSON.stringify(body),
    })
  );

beforeAll(async () => {
  db.user.push({
    id: "u1",
    email: "old@example.com",
    name: "Old",
    emailVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  db.account.push({
    id: "a1",
    userId: "u1",
    accountId: "u1",
    providerId: "credential",
    password: await hashPassword("an-old-password"),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

describe("password sign-up is off", () => {
  it("refuses a new password account and creates nothing", async () => {
    const res = await post("/sign-up/email", {
      email: "new@example.com",
      password: "a-long-password",
      name: "New",
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
    expect(db.user).toHaveLength(1);
    expect(db.account).toHaveLength(1);
  });

  it("still signs in an existing password account", async () => {
    const res = await post("/sign-in/email", {
      email: "old@example.com",
      password: "an-old-password",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("session_token");
  });

  it.each(["google", "facebook"])(
    "leaves %s sign-in open to new customers",
    async (provider) => {
      const res = await post("/sign-in/social", {
        provider,
        callbackURL: "http://localhost:3000/",
      });
      expect(res.status).toBe(200);
      expect((await res.json()).url).toMatch(/^https:/);
      const options = auth.options.socialProviders[
        provider as "google" | "facebook"
      ] as { disableSignUp?: boolean; disableImplicitSignUp?: boolean };
      expect(options.disableSignUp).toBeUndefined();
      expect(options.disableImplicitSignUp).toBeUndefined();
    }
  );
});
