import "../setup/env.js";
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { config } from "../../src/config/env.js";
import {
  deleteKeyChecked,
  getPublicUrl,
  objectExists,
  pdfKeyFor,
  uploadFile,
} from "../../src/lib/r2.js";
import { printPdfLink } from "../../src/services/printPdf.service.js";

// Storage only (the local MinIO bucket): no database rows. The move script is run for one book at a time,
// so PDFs left by other tests are not touched.
const ids: string[] = [];
const disposition = 'attachment; filename="book.pdf"';

async function mkPdf(bucket: "public" | "private") {
  const id = randomUUID();
  ids.push(id);
  await uploadFile(
    bucket,
    pdfKeyFor(id),
    Buffer.from("print"),
    "application/pdf",
    {
      contentDisposition: disposition,
    }
  );
  return { id, key: pdfKeyFor(id) };
}

const script = (...args: string[]) =>
  execFileSync("npx", ["tsx", "src/scripts/move-print-pdfs.ts", ...args], {
    encoding: "utf8",
  });

const link = async (key: string) =>
  (await printPdfLink({ pdfUrl: key, pdfDeletedAt: null })).pdfDownloadUrl!;

const unsigned = (key: string) =>
  `${config.r2.endpoint.replace(/\/$/, "")}/${config.r2.privateBucket}/${key}`;

afterAll(async () => {
  for (const id of ids)
    for (const bucket of ["public", "private"] as const)
      await deleteKeyChecked(bucket, pdfKeyFor(id));
});

describe("private print PDFs", () => {
  it("opens through the signed link only, with its download name", async () => {
    const { key } = await mkPdf("private");
    const signed = await fetch(await link(key));
    expect(signed.status).toBe(200);
    expect(signed.headers.get("content-disposition")).toBe(disposition);
    expect((await fetch(unsigned(key))).status).toBe(403);
    expect((await fetch(getPublicUrl(key))).status).toBe(404);
  });

  it("refuses a link that has been altered", async () => {
    const { key } = await mkPdf("private");
    const url = new URL(await link(key));
    url.searchParams.set("X-Amz-Expires", "600000");
    expect((await fetch(url)).status).toBe(403);
  });

  it("moves a public PDF: dry run changes nothing, copy keeps both, delete removes the public one", async () => {
    const { id, key } = await mkPdf("public");

    expect((await fetch(await link(key))).status).toBe(200); // not moved yet

    expect(script(`--only=${id}`, "--delete-public")).toContain(
      "1 would be copied"
    );
    expect(await objectExists("private", key)).toBe(false);
    expect(await objectExists("public", key)).toBe(true);

    expect(script(`--only=${id}`, "--commit")).toContain("1 copied");
    expect(await objectExists("private", key)).toBe(true);
    expect(await objectExists("public", key)).toBe(true);

    expect(script(`--only=${id}`, "--commit", "--delete-public")).toContain(
      "1 already copied, 1 public deleted"
    );
    expect(await objectExists("public", key)).toBe(false);
    const moved = await fetch(await link(key));
    expect(moved.status).toBe(200);
    expect(moved.headers.get("content-disposition")).toBe(disposition);
    expect(await moved.text()).toBe("print");

    expect(script(`--only=${id}`, "--commit", "--delete-public")).toContain(
      "0 copied"
    );
  });

  it("keeps both files and fails when the private copy differs", async () => {
    const { id, key } = await mkPdf("public");
    await uploadFile(
      "private",
      key,
      Buffer.from("another file"),
      "application/pdf"
    );
    expect(() =>
      script(`--only=${id}`, "--commit", "--delete-public")
    ).toThrow();
    expect(await objectExists("public", key)).toBe(true);
    expect(await objectExists("private", key)).toBe(true);
  });

  it.each([
    ["an empty --only", ["--only="]],
    ["--only and the id apart", ["--only", randomUUID()]],
    ["an id that is not one", ["--only=abc"]],
    ["a mistyped flag", ["--comit"]],
    ["--only twice", [`--only=${randomUUID()}`, `--only=${randomUUID()}`]],
    ["--delete-differing for every book", ["--delete-differing"]],
  ])("refuses %s and does nothing", async (_name, args) => {
    const { key } = await mkPdf("public");
    expect(() => script("--commit", "--delete-public", ...args)).toThrow(
      /Nothing was done/
    );
    expect(await objectExists("public", key)).toBe(true);
    expect(await objectExists("private", key)).toBe(false);
  });

  it("removes a stale public file that differs, only when asked", async () => {
    const { id, key } = await mkPdf("public");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await uploadFile("private", key, Buffer.from("rebuilt"), "application/pdf");

    expect(script(`--only=${id}`, "--delete-differing")).toContain(
      "1 public would be deleted"
    );
    expect(await objectExists("public", key)).toBe(true);

    expect(script(`--only=${id}`, "--commit", "--delete-differing")).toContain(
      "1 public deleted"
    );
    expect(await objectExists("public", key)).toBe(false);
    expect(await (await fetch(await link(key))).text()).toBe("rebuilt");
  });

  it("keeps a differing public file that is the newer one", async () => {
    const { id, key } = await mkPdf("private");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await uploadFile(
      "public",
      key,
      Buffer.from("newer file"),
      "application/pdf"
    );
    expect(() =>
      script(`--only=${id}`, "--commit", "--delete-differing")
    ).toThrow();
    expect(await objectExists("public", key)).toBe(true);
    expect(await objectExists("private", key)).toBe(true);
  });
});
