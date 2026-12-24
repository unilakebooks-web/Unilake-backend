// The real auth settings over an in-memory database: the parts of sign-in the site depends on.
// Existing password accounts sign in, the session cookie works and ends on sign-out, the role is
// carried, and Facebook profiles of both shapes become the same kind of user. Requests from another
// site are refused by the server's own guard before the library sees them (see the origin tests).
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

const call = (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
) =>
  auth.handler(
    new Request(`http://localhost:8080/api/auth${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );

const cookieOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

const addUser = async (id: string, email: string, role: string) => {
  db.user.push({
    id,
    email,
    name: id,
    emailVerified: false,
    role,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  db.account.push({
    id: `a-${id}`,
    userId: id,
    accountId: id,
    providerId: "credential",
    password: await hashPassword("a-test-password"),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
};

beforeAll(async () => {
  await addUser("customer", "customer@example.com", "USER");
  await addUser("admin", "admin@example.com", "ADMIN");
});

describe("password sign-in", () => {
  it("gives a seven day session cookie with the usual name", async () => {
    const res = await call("POST", "/sign-in/email", {
      email: "customer@example.com",
      password: "a-test-password",
    });
    expect(res.status).toBe(200);
    const cookie = res.headers.getSetCookie().join("\n");
    expect(cookie).toContain("better-auth.session_token=");
    expect(cookie).toContain("Max-Age=604800");
    expect(cookie).toContain("HttpOnly");
  });

  it("keeps the session across requests, carries the role, and ends it on sign-out", async () => {
    const signedIn = await call("POST", "/sign-in/email", {
      email: "admin@example.com",
      password: "a-test-password",
    });
    const cookie = cookieOf(signedIn);

    const session = await (
      await call("GET", "/get-session", undefined, { Cookie: cookie })
    ).json();
    expect(session.user.role).toBe("ADMIN");
    expect(session.user.email).toBe("admin@example.com");

    const again = await (
      await call("GET", "/get-session", undefined, { Cookie: cookie })
    ).json();
    expect(again.session.id).toBe(session.session.id);

    const out = await call("POST", "/sign-out", {}, { Cookie: cookie });
    expect(out.status).toBe(200);
    expect(
      await (
        await call("GET", "/get-session", undefined, { Cookie: cookie })
      ).json()
    ).toBeNull();
  });

  it("answers a wrong password and an unknown address the same way", async () => {
    const wrong = await call("POST", "/sign-in/email", {
      email: "customer@example.com",
      password: "not-the-password",
    });
    const unknown = await call("POST", "/sign-in/email", {
      email: "nobody@example.com",
      password: "not-the-password",
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect((await wrong.json()).code).toBe("INVALID_EMAIL_OR_PASSWORD");
    expect((await unknown.json()).code).toBe("INVALID_EMAIL_OR_PASSWORD");
  });
});

describe("Facebook profile", () => {
  const map = auth.options.socialProviders.facebook!.mapProfileToUser!;

  it("uses the email, name and picture of a web profile", async () => {
    expect(
      await map({
        id: "1234",
        name: "Asha",
        email: "asha@example.com",
        picture: { data: { url: "https://x/y.jpg" } },
      } as never)
    ).toEqual({
      email: "asha@example.com",
      name: "Asha",
      image: "https://x/y.jpg",
    });
  });

  it("makes an address from the Facebook id when the profile has none", async () => {
    expect(
      await map({
        id: "1234",
        name: "Asha",
        picture: { data: { url: "https://x/y.jpg" } },
      } as never)
    ).toMatchObject({ email: "1234@facebook.local" });
  });

  it("reads a limited login profile, which has sub and a plain picture address", async () => {
    expect(
      await map({
        sub: "5678",
        name: "Ravi",
        email: "",
        picture: "https://x/z.jpg",
      } as never)
    ).toEqual({
      email: "5678@facebook.local",
      name: "Ravi",
      image: "https://x/z.jpg",
    });
  });
});
