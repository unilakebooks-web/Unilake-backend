import { describe, it, expect, vi, beforeEach } from "vitest";

// Who may create, change or stop the view-only share link: the signed-in owner of
// the session, or staff. The link itself is told to nobody else.

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  sessionFindUnique: vi.fn(),
  getShareState: vi.fn(),
  createOrGetShare: vi.fn(),
  updateShareName: vi.fn(),
  revokeShare: vi.fn(),
}));

vi.mock("../../src/lib/auth.js", () => ({
  auth: { api: { getSession: mocks.getAuthSession } },
}));
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: { orderSession: { findUnique: mocks.sessionFindUnique } },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({ r2Client: {} }));
vi.mock("../../src/services/share.service.js", () => ({
  SHARE_NOT_FOUND_MESSAGE: "This shared book is not available.",
  createOrGetShare: mocks.createOrGetShare,
  getShareState: mocks.getShareState,
  getSharedBook: vi.fn(),
  isShareToken: vi.fn(),
  resolveSharedImageKey: vi.fn(),
  revokeShare: mocks.revokeShare,
  updateShareName: mocks.updateShareName,
}));

import {
  createShareHandler,
  getShareStateHandler,
  revokeShareHandler,
  updateShareHandler,
} from "../../src/controllers/share.controller.js";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OWNER = { id: "owner-1", role: "USER" };
const OTHER = { id: "other-2", role: "USER" };
const STAFF = { id: "staff-3", role: "ADMIN" };

const signedIn = (user: object | null) =>
  mocks.getAuthSession.mockResolvedValue(user ? { user } : null);
const row = (userId: string | null, extra: object = {}) =>
  mocks.sessionFindUnique.mockResolvedValue({ userId, ...extra });

async function run(handler: Function, body: object = { showName: true }) {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    end: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
  };
  const next = vi.fn();
  handler({ params: { sessionId: SESSION_ID }, headers: {}, body }, res, next);
  // The handler does not return its promise: let it run to the end.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return {
    error: next.mock.calls[0]?.[0],
    status: res.status.mock.calls[0]?.[0],
    data: res.json.mock.calls[0]?.[0]?.data,
  };
}

const writes = [
  ["create", createShareHandler, mocks.createOrGetShare],
  ["change", updateShareHandler, mocks.updateShareName],
  ["stop", revokeShareHandler, mocks.revokeShare],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getShareState.mockResolvedValue({
    available: true,
    active: true,
    token: "secret-token",
    showName: true,
  });
  mocks.createOrGetShare.mockResolvedValue({ token: "t", showName: false });
  mocks.updateShareName.mockResolvedValue({ token: "t", showName: true });
});

describe.each(writes)("%s a share link", (_name, handler, service) => {
  it.each([
    ["the owner", OWNER, "owner-1"],
    ["staff on an owned session", STAFF, "owner-1"],
    ["staff on a session with no owner", STAFF, null],
  ])("is allowed for %s", async (_who, user, ownerId) => {
    signedIn(user);
    row(ownerId);
    const out = await run(handler);
    expect(out.error).toBeUndefined();
    expect(service).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a signed-out visitor", null, "owner-1", 401],
    ["a signed-out visitor on a session with no owner", null, null, 401],
    ["another account", OTHER, "owner-1", 403],
    ["a signed-in user before the session is attached", OTHER, null, 403],
  ])("is refused for %s", async (_who, user, ownerId, status) => {
    signedIn(user);
    row(ownerId);
    const out = await run(handler);
    expect(out.error?.statusCode).toBe(status);
    expect(service).not.toHaveBeenCalled();
  });

  it("treats an unreadable login as signed out", async () => {
    mocks.getAuthSession.mockRejectedValue(new Error("auth down"));
    row("owner-1");
    const out = await run(handler);
    expect(out.error?.statusCode).toBe(401);
    expect(service).not.toHaveBeenCalled();
  });
});

describe("the share state", () => {
  it.each([
    ["the owner", OWNER, "owner-1", {}],
    ["staff", STAFF, "owner-1", {}],
  ])("gives the link to %s", async (_who, user, ownerId, extra) => {
    signedIn(user);
    row(ownerId, extra);
    const out = await run(getShareStateHandler);
    expect(out.data).toEqual({
      available: true,
      active: true,
      token: "secret-token",
      showName: true,
      access: "manage",
    });
  });

  it.each([
    ["a signed-out visitor", null, "owner-1", {}, "signIn"],
    ["another account", OTHER, "owner-1", {}, "otherAccount"],
    ["a signed-in user, no owner yet", OTHER, null, {}, "claim"],
    [
      "no owner but an address left",
      OTHER,
      null,
      { shippingPhone: "9" },
      "otherAccount",
    ],
  ])("keeps the link from %s", async (_who, user, ownerId, extra, access) => {
    signedIn(user);
    row(ownerId, extra);
    const out = await run(getShareStateHandler);
    expect(out.data).toEqual({
      available: true,
      active: true,
      token: null,
      showName: false,
      access,
    });
  });

  it("still answers not found for a missing session", async () => {
    signedIn(null);
    mocks.getShareState.mockRejectedValue(new Error("Session not found"));
    const out = await run(getShareStateHandler);
    expect(out.error?.message).toBe("Session not found");
  });
});
