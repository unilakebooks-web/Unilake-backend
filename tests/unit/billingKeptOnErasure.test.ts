// Billing documents (the rows and the stored files) are kept for eight years and are not part of a person's
// data erasure or of any automatic deletion. This pins that down in the code itself: no deletion code names the
// billing tables or the billing folder, and the one folder deleter refuses anything but a book's own folder.
// The run of a real erasure over a billed order is in the integration tests.
import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

vi.mock("../../src/config/env.js", () => ({
  config: {
    r2: {
      endpoint: "http://127.0.0.1:1",
      accessKeyId: "test",
      secretAccessKey: "test",
      publicBucket: "public-test",
      privateBucket: "private-test",
      publicUrlBase: "https://media.example.test/",
    },
  },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { deletePrefix, r2Client } from "../../src/lib/r2.js";

const SRC = path.resolve(__dirname, "../../src");

/** The source of every file that deletes people's data or files. */
const deletionSources = [
  ...readdirSync(path.join(SRC, "services"))
    .filter((f) => /^(dataErasure|dataDeletion|dataRequest)/.test(f))
    .map((f) => path.join(SRC, "services", f)),
  path.join(SRC, "jobs/workers/sampleSweeper.ts"),
];

describe("billing documents are not part of any deletion", () => {
  it("finds the deletion code it is meant to check", () => {
    expect(deletionSources.length).toBeGreaterThanOrEqual(4);
  });

  it.each(deletionSources.map((file) => [path.relative(SRC, file), file]))(
    "%s never names the billing tables or the billing folder",
    (_name, file) => {
      const source = readFileSync(file as string, "utf8");
      expect(source).not.toMatch(/billingDocument|billing_documents/);
      expect(source).not.toMatch(/BILLING_PDF_PREFIX|["'`]billing\//);
    }
  );

  it("the folder deleter refuses a billing folder before any storage call", async () => {
    const send = vi.spyOn(r2Client, "send");
    for (const prefix of [
      "billing/",
      "billing/26-27/BOS/",
      "billing/26-27/BOS/BOS-26-27-00001.pdf",
      "",
      "sessions/",
      "sessions/not-a-uuid/",
      "sessions/11111111-2222-3333-4444-555555555555/../../billing/",
    ]) {
      await expect(deletePrefix("private", prefix)).rejects.toThrow(
        "deletePrefix only deletes a session folder"
      );
    }
    expect(send).not.toHaveBeenCalled();
  });
});
