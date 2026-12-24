import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  buyOptionCard: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
}));
const r2Mock = vi.hoisted(() => ({
  deleteFile: vi.fn().mockResolvedValue(undefined),
  getPublicUrl: vi.fn((key: string) => `https://media.example.test/${key}`),
  getSignedUploadUrl: vi.fn().mockResolvedValue("https://upload.example.test/put"),
}));
const imageMock = vi.hoisted(() => ({
  optimiseNewUpload: vi.fn(),
  saveOptimised: vi.fn(async (_image: unknown, save: PromiseLike<unknown>) => save),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/r2.js", () => r2Mock);
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { r2: { publicUrlBase: "https://media.example.test/" } },
}));
vi.mock("../../src/services/imageUpload.service.js", () => imageMock);

import {
  getBuyOptionCards,
  getBuyOptionUploadUrl,
  updateBuyOptionCard,
} from "../../src/services/buyOption.service.js";
import {
  buyOptionKeyParamSchema,
  getBuyOptionUploadUrlSchema,
  updateBuyOptionSchema,
} from "../../src/validators/buyOption.schema.js";

beforeEach(() => {
  vi.clearAllMocks();
  imageMock.optimiseNewUpload.mockResolvedValue(null);
  prismaMock.buyOptionCard.upsert.mockImplementation(async ({ create }) => ({
    key: create.key,
    title: null,
    text: null,
    imageUrl: null,
    ...create,
  }));
});

describe("buy option validators", () => {
  it("accepts only the three card names", () => {
    expect(buyOptionKeyParamSchema.safeParse("SOFTCOVER").success).toBe(true);
    expect(buyOptionKeyParamSchema.safeParse("PAID_PREVIEW").success).toBe(true);
    expect(buyOptionKeyParamSchema.safeParse("HARDCOVER").success).toBe(true);
    expect(buyOptionKeyParamSchema.safeParse("PAPERBACK").success).toBe(false);
  });

  it("trims the texts and turns a blank box into null", () => {
    const parsed = updateBuyOptionSchema.parse({ title: "  Softcover  ", text: "   " });
    expect(parsed).toEqual({ title: "Softcover", text: null });
  });

  it("leaves omitted fields out and refuses an empty body", () => {
    expect(updateBuyOptionSchema.parse({ title: "A" })).toEqual({ title: "A" });
    expect(updateBuyOptionSchema.safeParse({}).success).toBe(false);
  });

  it("limits the length of the title and the text", () => {
    expect(updateBuyOptionSchema.safeParse({ title: "x".repeat(61) }).success).toBe(false);
    expect(updateBuyOptionSchema.safeParse({ text: "x".repeat(241) }).success).toBe(false);
  });

  it("takes only png, jpeg and webp pictures", () => {
    expect(
      getBuyOptionUploadUrlSchema.safeParse({ fileName: "a.png", contentType: "image/png" }).success
    ).toBe(true);
    expect(
      getBuyOptionUploadUrlSchema.safeParse({ fileName: "a.svg", contentType: "image/svg+xml" }).success
    ).toBe(false);
  });
});

describe("buy option service", () => {
  it("lists what was saved and nothing else", async () => {
    prismaMock.buyOptionCard.findMany.mockResolvedValue([
      { key: "SOFTCOVER", title: "Soft", text: null, imageUrl: null },
    ]);
    expect(await getBuyOptionCards()).toEqual([
      { key: "SOFTCOVER", title: "Soft", text: null, imageUrl: null },
    ]);
  });

  it("hands out an upload address under the buy-options folder", async () => {
    const result = await getBuyOptionUploadUrl({ fileName: "my pic.png", contentType: "image/png" });
    expect(result.key).toMatch(/^buy-options\/[0-9a-f-]{36}-my_pic\.png$/);
    expect(result.uploadUrl).toBe("https://upload.example.test/put");
  });

  it("creates the row on the first save with only the fields sent", async () => {
    prismaMock.buyOptionCard.findUnique.mockResolvedValue(null);
    await updateBuyOptionCard("HARDCOVER", { title: "Hardcover" });
    const call = prismaMock.buyOptionCard.upsert.mock.calls[0]![0];
    expect(call.create).toEqual({ key: "HARDCOVER", title: "Hardcover" });
    expect(call.update).toEqual({ title: "Hardcover" });
    expect(r2Mock.deleteFile).not.toHaveBeenCalled();
  });

  it("stores the public address of a new picture and removes the old file", async () => {
    prismaMock.buyOptionCard.findUnique.mockResolvedValue({
      key: "SOFTCOVER",
      imageUrl: "https://media.example.test/buy-options/old.webp",
    });
    imageMock.optimiseNewUpload.mockResolvedValue({
      key: "buy-options/new.webp",
      originalKey: "buy-options/raw",
    });
    await updateBuyOptionCard("SOFTCOVER", { imageKey: "buy-options/raw" });
    const call = prismaMock.buyOptionCard.upsert.mock.calls[0]![0];
    expect(call.update).toEqual({ imageUrl: "https://media.example.test/buy-options/new.webp" });
    expect(r2Mock.deleteFile).toHaveBeenCalledWith("public", "buy-options/old.webp");
  });

  it("clears the picture with null and removes the file", async () => {
    prismaMock.buyOptionCard.findUnique.mockResolvedValue({
      key: "SOFTCOVER",
      imageUrl: "https://media.example.test/buy-options/old.webp",
    });
    await updateBuyOptionCard("SOFTCOVER", { imageKey: null });
    const call = prismaMock.buyOptionCard.upsert.mock.calls[0]![0];
    expect(call.update).toEqual({ imageUrl: null });
    expect(r2Mock.deleteFile).toHaveBeenCalledWith("public", "buy-options/old.webp");
  });

  it("keeps the old file when saving the same picture again", async () => {
    prismaMock.buyOptionCard.findUnique.mockResolvedValue({
      key: "SOFTCOVER",
      imageUrl: "https://media.example.test/buy-options/same.webp",
    });
    await updateBuyOptionCard("SOFTCOVER", { imageKey: "buy-options/same.webp" });
    expect(r2Mock.deleteFile).not.toHaveBeenCalled();
  });
});
