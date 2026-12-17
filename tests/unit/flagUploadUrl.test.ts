import { describe, it, expect, vi, beforeEach } from "vitest";

const holder = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock("../../src/services/country.service.js", () => ({
  generateFlagUploadUrl: holder.generate,
  createCountry: vi.fn(),
  updateCountry: vi.fn(),
  getAllCountries: vi.fn(),
  getActiveCountries: vi.fn(),
  deleteCountry: vi.fn(),
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { getFlagUploadUrlHandler } from "../../src/controllers/country.controller.js";

const PLAIN =
  "Invalid content type. Only PNG, JPEG, and WEBP images are allowed.";

async function call(body: object) {
  const json = vi.fn();
  const res = { status: vi.fn(() => ({ json })) };
  const next = vi.fn();
  await getFlagUploadUrlHandler({ body } as never, res as never, next);
  return { res, json, next };
}

beforeEach(() => {
  holder.generate
    .mockReset()
    .mockResolvedValue({ uploadUrl: "https://u", key: "flags/k" });
});

describe("country flag upload URL", () => {
  for (const contentType of [
    "image/svg+xml",
    "image/SVG+XML",
    "image/svg+xml; charset=utf-8",
  ]) {
    it(`refuses ${contentType} with the plain message`, async () => {
      const { next } = await call({ fileName: "flag.png", contentType });
      expect(next).toHaveBeenCalledTimes(1);
      const err = next.mock.calls[0]![0] as {
        statusCode: number;
        message: string;
      };
      expect(err.statusCode).toBe(400);
      expect(err.message).toBe(PLAIN);
      expect(holder.generate).not.toHaveBeenCalled();
    });
  }

  for (const contentType of ["image/png", "image/jpeg", "image/webp"]) {
    it(`accepts ${contentType}`, async () => {
      const { res, next } = await call({ fileName: "flag.img", contentType });
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(holder.generate).toHaveBeenCalledWith("flag.img", contentType);
    });
  }

  for (const fileName of ["flag.svg", "FLAG.SVG", "flag.svgz", "flag.Svgz "]) {
    it(`refuses the file name ${JSON.stringify(fileName)} whatever the declared type`, async () => {
      const { next } = await call({ fileName, contentType: "image/png" });
      expect(next).toHaveBeenCalledTimes(1);
      expect(
        (next.mock.calls[0]![0] as { statusCode: number }).statusCode
      ).toBe(400);
      expect(holder.generate).not.toHaveBeenCalled();
    });
  }
});
