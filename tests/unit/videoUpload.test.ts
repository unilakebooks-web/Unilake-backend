import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  howItWorks: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn() },
  customerReview: { create: vi.fn() },
  comic: { findUnique: vi.fn(), update: vi.fn() },
}));
const r2Mock = vi.hoisted(() => ({
  getObjectInfo: vi.fn(),
  deleteFile: vi.fn(),
  getSignedUploadUrl: vi.fn(),
  getPublicUrl: (key: string) => `https://files.test/${key}`,
  getKeyFromPublicUrl: (url: string) => url.replace("https://files.test/", ""),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => r2Mock);
vi.mock("../../src/config/env.js", () => ({
  config: { r2: { publicUrlBase: "https://files.test" } },
}));

import { MAX_VIDEO_BYTES } from "../../src/config/videoUpload.js";
import { updateComic } from "../../src/services/comic.service.js";
import { createCustomerReview } from "../../src/services/customerReview.service.js";
import { updateHowItWorks } from "../../src/services/howItWorks.service.js";
import { assertUploadedVideo } from "../../src/services/videoUpload.service.js";
import { ValidationError } from "../../src/utils/errors.js";

beforeEach(() => {
  vi.clearAllMocks();
  r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1_000_000 });
  r2Mock.deleteFile.mockResolvedValue(undefined);
  prismaMock.howItWorks.findFirst.mockResolvedValue(null);
  prismaMock.howItWorks.create.mockResolvedValue({ id: "h1" });
  prismaMock.howItWorks.update.mockResolvedValue({ id: "h1" });
  prismaMock.customerReview.create.mockResolvedValue({ id: "r1" });
});

describe("assertUploadedVideo", () => {
  const key = "comics/videos/a.mp4";

  it("allows a file of exactly 150 MB", async () => {
    expect(MAX_VIDEO_BYTES).toBe(150 * 1024 * 1024);
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: MAX_VIDEO_BYTES });
    await expect(
      assertUploadedVideo(key, "comics/videos/")
    ).resolves.toBeUndefined();
    expect(r2Mock.deleteFile).not.toHaveBeenCalled();
  });

  it("refuses and deletes a file one byte over", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({
      contentLength: MAX_VIDEO_BYTES + 1,
    });
    await expect(assertUploadedVideo(key, "comics/videos/")).rejects.toThrow(
      ValidationError
    );
    expect(r2Mock.deleteFile).toHaveBeenCalledWith("public", key);
  });

  it("still refuses when the delete fails", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({
      contentLength: MAX_VIDEO_BYTES + 1,
    });
    r2Mock.deleteFile.mockRejectedValue(new Error("down"));
    await expect(assertUploadedVideo(key, "comics/videos/")).rejects.toThrow(
      ValidationError
    );
  });

  it("refuses a missing file", async () => {
    r2Mock.getObjectInfo.mockResolvedValue(null);
    await expect(assertUploadedVideo(key, "comics/videos/")).rejects.toThrow(
      ValidationError
    );
  });

  it("never reads or deletes a key from another folder", async () => {
    await expect(
      assertUploadedVideo("pdfs/a.pdf", "comics/videos/")
    ).rejects.toThrow(ValidationError);
    expect(r2Mock.getObjectInfo).not.toHaveBeenCalled();
    expect(r2Mock.deleteFile).not.toHaveBeenCalled();
  });
});

describe("saving a video", () => {
  const tooBig = { contentLength: MAX_VIDEO_BYTES + 1 };

  it("saves no customer review for an oversized video", async () => {
    r2Mock.getObjectInfo.mockResolvedValue(tooBig);
    await expect(
      createCustomerReview({
        customerName: "A",
        description: "B",
        videoKey: "customer-reviews/a.mp4",
      })
    ).rejects.toThrow(ValidationError);
    expect(prismaMock.customerReview.create).not.toHaveBeenCalled();
  });

  it("keeps the old how it works video when the new one is oversized", async () => {
    prismaMock.howItWorks.findFirst.mockResolvedValue({
      id: "h1",
      videoUrl: "https://files.test/how-it-works/old.mp4",
    });
    r2Mock.getObjectInfo.mockResolvedValue(tooBig);
    await expect(
      updateHowItWorks({ videoKey: "how-it-works/new.mp4" })
    ).rejects.toThrow(ValidationError);
    expect(prismaMock.howItWorks.update).not.toHaveBeenCalled();
    expect(r2Mock.deleteFile.mock.calls).toEqual([
      ["public", "how-it-works/new.mp4"],
    ]);
  });

  it("does not check a video that is unchanged or being removed", async () => {
    prismaMock.howItWorks.findFirst.mockResolvedValue({
      id: "h1",
      videoUrl: "https://files.test/how-it-works/old.mp4",
    });
    await updateHowItWorks({ videoKey: "how-it-works/old.mp4" });
    await updateHowItWorks({ videoKey: null });
    expect(r2Mock.getObjectInfo).not.toHaveBeenCalled();
    expect(prismaMock.howItWorks.update).toHaveBeenCalledTimes(2);
  });

  it("leaves the comic unchanged when its new video is oversized", async () => {
    prismaMock.comic.findUnique.mockResolvedValue({
      id: "c1",
      retiredAt: null,
      previewVideoUrl: null,
      coverThumbnailUrls: [],
      coverThumbnailAlts: [],
    });
    r2Mock.getObjectInfo.mockResolvedValue(tooBig);
    await expect(
      updateComic("c1", { videoKey: "comics/videos/a.mp4" })
    ).rejects.toThrow("Video must be under 150 MB");
    expect(prismaMock.comic.update).not.toHaveBeenCalled();
  });
});
