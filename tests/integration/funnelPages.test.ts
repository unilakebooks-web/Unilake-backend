// Integration tests for the admin's page by page view of one comic: in how many books each page
// was asked for and made, sample books left out, the date range going by the day the book was
// started. They run against the Neon TEST branch only: the setup import below refuses any other
// database.
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma.js";
import { getComicPageFunnel } from "../../src/services/funnelPages.service.js";

const MARK = "__vitest_funnelpages__";
const RUN = Math.random().toString(36).slice(2, 8);

let comicId = "";
let page1 = "";
let page2 = "";
let page3 = "";

type Version = {
  pageId: string;
  status: "QUEUED" | "SD_READY" | "FAILED";
  variantIndex?: number;
};

async function book(
  versions: Version[],
  extra: { sample?: boolean; createdAt?: Date } = {}
) {
  await prisma.orderSession.create({
    data: {
      comicId,
      rawPhotoUrls: [],
      isSample: extra.sample ?? false,
      expiresAt: new Date(Date.now() + 60_000),
      ...(extra.createdAt && { createdAt: extra.createdAt }),
      pageVersions: {
        create: versions.map((v) => ({ variantIndex: 0, ...v })),
      },
    },
  });
}

async function cleanUp() {
  const where = { comic: { title: { startsWith: MARK } } };
  await prisma.orderSession.deleteMany({ where });
  await prisma.page.deleteMany({ where });
  await prisma.comic.deleteMany({ where: { title: { startsWith: MARK } } });
}

beforeAll(async () => {
  await cleanUp();
  comicId = (
    await prisma.comic.create({
      data: {
        title: `${MARK} ${RUN}`,
        pageCount: 3,
        freePreviewPages: 2,
        status: "DRAFT",
      },
    })
  ).id;
  const pages = await Promise.all(
    [1, 2, 3].map((pageNumber) =>
      prisma.page.create({
        data: {
          comicId,
          pageNumber,
          artworkWidth: 100,
          artworkHeight: 100,
          isPreviewPage: pageNumber <= 2,
        },
      })
    )
  );
  [page1, page2, page3] = pages.map((p) => p.id) as [string, string, string];

  await book([]); // started, nothing asked for
  await book([{ pageId: page1, status: "QUEUED" }]);
  await book([
    { pageId: page1, status: "SD_READY" },
    { pageId: page2, status: "FAILED" },
  ]);
  // A retry of page 1 in the same book counts the book once, and made wins.
  await book([
    { pageId: page1, status: "FAILED", variantIndex: 0 },
    { pageId: page1, status: "SD_READY", variantIndex: 1 },
    { pageId: page2, status: "SD_READY" },
    { pageId: page3, status: "SD_READY" },
  ]);
  await book([{ pageId: page1, status: "SD_READY" }], { sample: true });
  await book([{ pageId: page1, status: "SD_READY" }], {
    createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
  });
});

afterAll(async () => {
  await cleanUp();
  await prisma.$disconnect();
});

const byNumber = async (range: "7d" | "30d" | "all") => {
  const result = (await getComicPageFunnel(comicId, range))!;
  return {
    started: result.started,
    pages: result.pages.map((p) => [
      p.pageNumber,
      p.isPreviewPage,
      p.asked,
      p.made,
    ]),
  };
};

describe("getComicPageFunnel", () => {
  it("counts the books that asked for each page and the books that made it, in page order", async () => {
    expect(await byNumber("7d")).toEqual({
      started: 4,
      pages: [
        [1, true, 3, 2],
        [2, true, 2, 1],
        [3, false, 1, 1],
      ],
    });
  });

  it("includes an older book only when the range reaches it, and never a sample book", async () => {
    expect((await byNumber("30d")).started).toBe(4);
    expect(await byNumber("all")).toMatchObject({
      started: 5,
      pages: [
        [1, true, 4, 3],
        [2, true, 2, 1],
        [3, false, 1, 1],
      ],
    });
  });

  it("answers null for a comic that does not exist", async () => {
    expect(
      await getComicPageFunnel("00000000-0000-4000-8000-000000000000", "30d")
    ).toBeNull();
  });
});
