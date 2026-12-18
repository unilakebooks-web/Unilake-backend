import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  orderSession: { findUnique: vi.fn(), update: vi.fn() },
}));
const r2Mock = vi.hoisted(() => ({
  getObjectInfo: vi.fn(),
  readObjectHead: vi.fn(),
  deleteFile: vi.fn(),
}));
const queueMock = vi.hoisted(() => ({ addBulk: vi.fn(), add: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => r2Mock);
vi.mock("../../src/services/notification.service.js", () => ({}));
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: queueMock,
  shiprocketQueue: queueMock,
  pdfCompilationQueue: queueMock,
}));

import { confirmSessionPhoto } from "../../src/services/session.service.js";
import {
  MAX_PHOTO_BYTES,
  MIN_PHOTO_BYTES,
} from "../../src/config/photoUpload.js";
import { ValidationError } from "../../src/utils/errors.js";

const key = "sessions/s1/photo-1.jpg";
const jpegHead = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
const pngHead = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const webpHead = Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1");

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.orderSession.findUnique.mockResolvedValue({
    id: "s1",
    status: "CREATED",
    expiresAt: new Date(Date.now() + 3600_000),
    filesDeletedAt: null,
    photoDeletedAt: null,
  });
  prismaMock.orderSession.update.mockResolvedValue({
    id: "s1",
    status: "PHOTO_UPLOADED",
  });
  r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 3_000_000 });
  r2Mock.readObjectHead.mockResolvedValue(jpegHead);
  r2Mock.deleteFile.mockResolvedValue(undefined);
});

describe("confirmSessionPhoto stored file checks", () => {
  it("accepts a real photo and saves it", async () => {
    const result = await confirmSessionPhoto("s1", key);
    expect(result.session.status).toBe("PHOTO_UPLOADED");
    expect(prismaMock.orderSession.update).toHaveBeenCalledTimes(1);
    expect(r2Mock.deleteFile).not.toHaveBeenCalled();
  });

  it.each([
    ["sessions/s1/photo-1.png", pngHead],
    ["sessions/s1/photo-1.webp", webpHead],
    ["sessions/s1/photo-1.JPG", jpegHead],
    ["sessions/s1/photo-1.PNG", pngHead],
    ["sessions/s1/photo-1.WEBP", webpHead],
  ])("accepts %s with matching content", async (okKey, head) => {
    r2Mock.readObjectHead.mockResolvedValue(head);
    await expect(confirmSessionPhoto("s1", okKey)).resolves.toBeDefined();
    expect(prismaMock.orderSession.update).toHaveBeenCalledTimes(1);
    expect(r2Mock.deleteFile).not.toHaveBeenCalled();
  });

  it("refuses when nothing was uploaded and leaves the session unchanged", async () => {
    r2Mock.getObjectInfo.mockResolvedValue(null);
    await expect(confirmSessionPhoto("s1", key)).rejects.toThrow(
      "The photo was not uploaded. Please try again."
    );
    expect(prismaMock.orderSession.update).not.toHaveBeenCalled();
  });

  it("accepts exactly the minimum and maximum sizes", async () => {
    for (const size of [MIN_PHOTO_BYTES, MAX_PHOTO_BYTES]) {
      r2Mock.getObjectInfo.mockResolvedValue({ contentLength: size });
      await expect(confirmSessionPhoto("s1", key)).resolves.toBeDefined();
    }
  });

  it.each([0, 1, MIN_PHOTO_BYTES - 1, MAX_PHOTO_BYTES + 1])(
    "refuses size %i and deletes the file",
    async (size) => {
      r2Mock.getObjectInfo.mockResolvedValue({ contentLength: size });
      const message =
        size > MAX_PHOTO_BYTES
          ? "The photo is too large. Please choose a smaller photo."
          : "The photo could not be read. Please choose another photo.";
      await expect(confirmSessionPhoto("s1", key)).rejects.toThrow(message);
      expect(r2Mock.deleteFile).toHaveBeenCalledWith("private", key);
      expect(prismaMock.orderSession.update).not.toHaveBeenCalled();
    }
  );

  it("refuses a file whose bytes are not a photo and deletes it", async () => {
    r2Mock.readObjectHead.mockResolvedValue(
      Buffer.from("<svg xmlns='x'></svg>")
    );
    await expect(confirmSessionPhoto("s1", key)).rejects.toThrow(
      "Please upload a JPG, PNG or WebP photo."
    );
    expect(r2Mock.deleteFile).toHaveBeenCalledWith("private", key);
    expect(prismaMock.orderSession.update).not.toHaveBeenCalled();
  });

  it("refuses when the bytes do not match the extension in the key", async () => {
    r2Mock.readObjectHead.mockResolvedValue(pngHead);
    await expect(confirmSessionPhoto("s1", key)).rejects.toThrow(
      "Please upload a JPG, PNG or WebP photo."
    );
    expect(r2Mock.deleteFile).toHaveBeenCalled();
  });

  it("still refuses when the best effort delete fails", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({
      contentLength: MAX_PHOTO_BYTES + 1,
    });
    r2Mock.deleteFile.mockRejectedValue(new Error("down"));
    await expect(confirmSessionPhoto("s1", key)).rejects.toThrow(
      ValidationError
    );
  });

  it("refuses a key from another session before touching storage", async () => {
    await expect(
      confirmSessionPhoto("s1", "sessions/other/photo-1.jpg")
    ).rejects.toThrow(ValidationError);
    expect(r2Mock.getObjectInfo).not.toHaveBeenCalled();
  });

  it("surfaces a storage error other than not found and changes nothing", async () => {
    r2Mock.getObjectInfo.mockRejectedValue(new Error("storage unavailable"));
    await expect(confirmSessionPhoto("s1", key)).rejects.toThrow(
      "storage unavailable"
    );
    expect(prismaMock.orderSession.update).not.toHaveBeenCalled();
    expect(r2Mock.deleteFile).not.toHaveBeenCalled();
  });
});

describe("confirming the same key again", () => {
  it("keeps the live photo and returns the session without checking storage", async () => {
    const confirmed = {
      id: "s1",
      status: "PHOTO_UPLOADED",
      bestPhotoUrl: key,
      expiresAt: new Date(Date.now() + 3600_000),
      filesDeletedAt: null,
      photoDeletedAt: null,
    };
    prismaMock.orderSession.findUnique.mockResolvedValue(confirmed);
    // Even if the stored file now looks bad, the live photo is not deleted here.
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 0 });
    const result = await confirmSessionPhoto("s1", key);
    expect(result.session).toBe(confirmed);
    expect(r2Mock.deleteFile).not.toHaveBeenCalled();
    expect(r2Mock.getObjectInfo).not.toHaveBeenCalled();
    expect(prismaMock.orderSession.update).not.toHaveBeenCalled();
  });

  it("still checks a different key when another photo is already confirmed", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue({
      id: "s1",
      status: "PHOTO_UPLOADED",
      bestPhotoUrl: "sessions/s1/photo-0.jpg",
      expiresAt: new Date(Date.now() + 3600_000),
      filesDeletedAt: null,
      photoDeletedAt: null,
    });
    await confirmSessionPhoto("s1", key);
    expect(r2Mock.getObjectInfo).toHaveBeenCalledTimes(1);
  });
});

describe("key shape", () => {
  it.each([
    "sessions/s1/../s2/photo-1.jpg",
    "sessions/s1//photo-1.jpg",
    "sessions/s1/a\\b.jpg",
    `sessions/s1/${"a".repeat(300)}.jpg`,
    "sessions/s1/photo\n.jpg",
    "sessions/s1/photo\t.jpg",
    "sessions/s1/" + "a".repeat(304 - 12 - 4) + ".jpg",
    "sessions/s1/" + "a".repeat(301 - 12 - 4) + ".jpg",
    "sessions/s1/photo\u0000.jpg",
  ])("refuses a bad key before touching storage (%#)", async (bad) => {
    await expect(confirmSessionPhoto("s1", bad)).rejects.toThrow(
      "The provided key is not valid."
    );
    expect(r2Mock.getObjectInfo).not.toHaveBeenCalled();
    expect(r2Mock.deleteFile).not.toHaveBeenCalled();
  });
});

describe("key length", () => {
  it("accepts a key of exactly 300 characters", async () => {
    const edge = "sessions/s1/" + "a".repeat(300 - 12 - 4) + ".jpg";
    expect(edge.length).toBe(300);
    await expect(confirmSessionPhoto("s1", edge)).resolves.toBeDefined();
  });
});

describe("key with a delete character", () => {
  // The key rule only rejects characters below 0x20, so DEL (0x7f) passes it.
  // This is harmless: the key must still be under this session's folder and the
  // stored file is checked as usual, so the request then fails or succeeds on
  // those checks like any other key.
  it("is accepted by the key rule and goes on to the normal checks", async () => {
    r2Mock.getObjectInfo.mockResolvedValue(null);
    await expect(
      confirmSessionPhoto("s1", "sessions/s1/photo\u007f.jpg")
    ).rejects.toThrow("The photo was not uploaded. Please try again.");
    expect(r2Mock.getObjectInfo).toHaveBeenCalledTimes(1);
  });
});

describe("confirmSessionPhoto after the book's data was deleted", () => {
  // A deleted book is also expired: its expiry is moved back to the time of the deletion.
  const deleted = (status: string) => ({
    id: "s1",
    status,
    expiresAt: new Date(Date.now() - 1000),
    photoDeletedAt: new Date(),
    filesDeletedAt: null,
  });

  it.each(["CREATED", "FAILED", "PREVIEW_READY"])(
    "removes the late upload of a %s book and saves nothing",
    async (status) => {
      prismaMock.orderSession.findUnique.mockResolvedValue(deleted(status));
      await expect(confirmSessionPhoto("s1", key)).rejects.toMatchObject({
        code: "PREVIEW_DELETED",
      });
      expect(r2Mock.deleteFile).toHaveBeenCalledWith("private", key);
      expect(prismaMock.orderSession.update).not.toHaveBeenCalled();
    }
  );

  it.each(["sessions/s2/photo-1.jpg", "sessions/s1/../s2/photo-1.jpg"])(
    "never deletes %s",
    async (other) => {
      prismaMock.orderSession.findUnique.mockResolvedValue(deleted("CREATED"));
      await expect(confirmSessionPhoto("s1", other)).rejects.toThrow();
      expect(r2Mock.deleteFile).not.toHaveBeenCalled();
    }
  );
});
