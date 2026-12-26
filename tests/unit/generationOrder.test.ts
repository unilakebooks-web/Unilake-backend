// The order in which the page worker does its work. Stamping and the JPEG copies for the image service share one
// CPU slot; when the copies had a turn of their own, a burst of pages stamped every page before any page was sent,
// and the slot sat idle while a stamp downloaded its artwork and fonts. These tests run the real worker, the real
// stamp and the real RunPod client against a fake database, fake storage and a fake image service.
import { randomBytes } from "crypto";
import { readFileSync } from "fs";
import sharp from "sharp";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const fake = vi.hoisted(() => ({
  processor: null as null | ((job: unknown) => Promise<void>),
  rows: new Map<string, Record<string, unknown>>(),
  files: new Map<string, Buffer>(),
  events: [] as Array<{ ev: string; key: string }>,
  storageDelayMs: 5,
}));

vi.mock("../../src/config/env.js", () => ({
  config: {
    nodeEnv: "test",
    generationHeavyStageLimit: 1,
    generationConcurrency: 16,
    runpod: { endpointId: "e", apiKey: "k", executionTimeoutMs: 300000 },
  },
}));
vi.mock("bullmq", () => ({
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<void>) {
      fake.processor = processor;
    }
    on() {
      return this;
    }
  },
  UnrecoverableError: class extends Error {},
}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));

const pause = () =>
  new Promise((resolve) => setTimeout(resolve, fake.storageDelayMs));

vi.mock("../../src/lib/r2.js", () => ({
  getPublicUrl: (key: string) => `https://files.test/${key}`,
  getKeyFromPublicUrl: (url: string) => url.replace("https://files.test/", ""),
  uploadFile: async (_bucket: string, key: string, body: Buffer) => {
    await pause();
    fake.files.set(key, body);
    fake.events.push({ ev: "upload", key });
  },
  downloadFileToBuffer: async (_bucket: string, key: string) => {
    fake.events.push({ ev: "download-start", key });
    await pause();
    fake.events.push({ ev: "download-end", key });
    const file = fake.files.get(key);
    if (!file) throw new Error(`No file ${key}`);
    return file;
  },
}));
vi.mock("../../src/jobs/workers/sd/photoCache.js", () => ({
  acquirePhoto: async () => fake.files.get("photo.jpg"),
  releasePhoto: vi.fn(),
}));
vi.mock("../../src/jobs/workers/sd/resultCheck.js", () => ({
  assertUsableResult: async () => undefined,
}));

vi.mock("../../src/lib/prisma.js", () => {
  const write = ({
    where,
    data,
  }: {
    where: { id: string };
    data: Record<string, unknown>;
  }) => {
    const row = fake.rows.get(where.id)!;
    Object.assign(row, data);
    if (data.status)
      fake.events.push({ ev: `status-${data.status}`, key: where.id });
    if (data.comfyJobId && data.status !== "SD_READY")
      fake.events.push({ ev: "job-kept", key: where.id });
    return row;
  };
  return {
    prisma: {
      pageVersion: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          fake.rows.get(where.id) ?? null,
        update: async (args: never) => write(args),
        updateMany: async (args: never) => (write(args), { count: 1 }),
      },
      order: { findUnique: async () => null },
      paidPreview: {
        findFirst: async () => null,
        findUnique: async () => null,
      },
      sessionPage: {
        findFirst: async () => ({ isPreviewPage: true }),
        findMany: async () => [],
      },
      orderSession: { updateMany: async () => ({ count: 0 }) },
    },
  };
});
vi.mock("../../src/services/session.service.js", () => ({
  maybeMarkPaidReady: async () => "not-done",
}));
vi.mock("../../src/websocket/event.js", () => ({
  emitPageReady: vi.fn(),
  emitPageError: vi.fn(),
  emitSessionPreviewReady: vi.fn(),
  emitSessionPaidReady: vi.fn(),
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyBookReady: vi.fn(async () => ({})),
  notifyPreviewReady: vi.fn(async () => ({})),
}));
vi.mock("../../src/services/pageVersionDeletionGuard.js", () => ({
  failPageVersionIfFilesDeleted: async () => false,
}));
vi.mock("../../src/services/paidPreview.service.js", () => ({
  settlePreviewPageFailures: async () => undefined,
}));
vi.mock("../../src/services/paidPreviewView.service.js", () => ({
  booksMovedFrom: async () => new Set(),
}));

import "../../src/jobs/workers/generationWorker.js";
import {
  downloadStampFiles,
  stampTextOnPage,
} from "../../src/jobs/workers/sd/textStamp.js";

const FONTS = ["fonts/regular.ttf", "fonts/bold.ttf"];
let resultPng: Buffer;
let runSubmits: string[];

beforeAll(async () => {
  // Noise, so the stamp's PNG encode takes real CPU time like a painted page does.
  const width = 1200;
  const height = 870;
  const noise = randomBytes(width * height * 3);
  fake.files.set(
    "comics/c1/artwork.png",
    await sharp(noise, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer()
  );
  fake.files.set(
    "comics/c1/mask.png",
    await sharp({ create: { width, height, channels: 3, background: "#000" } })
      .png()
      .toBuffer()
  );
  fake.files.set(
    "photo.jpg",
    await sharp({
      create: { width: 400, height: 400, channels: 3, background: "#c8a080" },
    })
      .jpeg()
      .toBuffer()
  );
  fake.files.set(
    FONTS[0]!,
    readFileSync("src/assets/fonts/NotoSans-Regular.ttf")
  );
  fake.files.set(FONTS[1]!, readFileSync("src/assets/fonts/NotoSans-Bold.ttf"));
  resultPng = await sharp({
    create: { width: 64, height: 64, channels: 3, background: "#fff" },
  })
    .png()
    .toBuffer();
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  fake.rows.clear();
  fake.events.length = 0;
  runSubmits = [];
  let next = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/run")) {
        const id = `job-${++next}`;
        runSubmits.push(id);
        return json({ id, status: "IN_QUEUE" });
      }
      return json({
        id: url.split("/").pop(),
        status: "COMPLETED",
        output: { images: [{ data: resultPng.toString("base64") }] },
      });
    })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function bubble(id: string, fontKey: string, sortOrder: number) {
  return {
    id,
    x: 0.1,
    y: 0.1 + sortOrder * 0.3,
    width: 0.6,
    height: 0.2,
    dialogue: "Look, {name} found the treasure map!",
    fontSize: 0.05,
    fontColor: "#1a1a1a",
    nameColor: "#c02020",
    textAlign: "CENTER",
    textVerticalAlign: "MIDDLE",
    textCase: "AS_TYPED",
    sortOrder,
    font: { id: fontKey, name: fontKey, fileUrl: fontKey },
  };
}

function page(pageNumber: number, hasFace: boolean) {
  return {
    id: `page-${pageNumber}`,
    pageNumber,
    hasFace,
    artworkUrl: "https://files.test/comics/c1/artwork.png",
    artworkWidth: 1200,
    artworkHeight: 870,
    maskUrl: "https://files.test/comics/c1/mask.png",
    pagePrompt: "a child in a forest",
    steps: 20,
    cfg: 7,
    bubbles: [
      bubble(`b${pageNumber}a`, FONTS[0]!, 0),
      bubble(`b${pageNumber}b`, FONTS[1]!, 1),
    ],
  };
}

function addRow(
  id: string,
  pageNumber: number,
  extra: Record<string, unknown> = {},
  hasFace = true
) {
  fake.rows.set(id, {
    id,
    status: "QUEUED",
    variantIndex: 0,
    photoVersion: 0,
    textStampedUrl: null,
    comfyJobId: null,
    finalImageUrl: null,
    page: page(pageNumber, hasFace),
    orderSession: {
      id: "s1",
      childName: "Asha",
      pronounKey: "SHE",
      bestPhotoUrl: "photo.jpg",
      photoChangesUsed: 0,
    },
    ...extra,
  });
}

const run = (id: string) =>
  fake.processor!({
    id,
    data: { pageVersionId: id },
    attemptsMade: 0,
    opts: { attempts: 3 },
  });
const at = (ev: string, key: string) =>
  fake.events.findIndex((e) => e.ev === ev && e.key.includes(key));

describe("page worker order", () => {
  it("a burst of face pages: the first page is sent after its own stamp, not after every stamp", async () => {
    const ids = [1, 2, 3, 4, 5, 6, 7].map((n) => `pv${n}`);
    ids.forEach((id, i) => addRow(id, i + 1));

    await Promise.all(ids.map(run));

    const firstSent = fake.events.findIndex((e) => e.ev === "job-kept");
    const stampsBefore = fake.events
      .slice(0, firstSent)
      .filter((e) => e.ev === "upload" && e.key.includes("/stamped/")).length;
    expect(stampsBefore).toBeLessThanOrEqual(2);

    // One paid job per page, each kept on its row.
    expect(runSubmits).toHaveLength(7);
    for (const id of ids) {
      const row = fake.rows.get(id)!;
      expect(row.status).toBe("SD_READY");
      // The stamp is stored and recorded before the page is marked as sent and before it is sent.
      expect(at("upload", `/stamped/${id}`)).toBeLessThan(
        at("status-TEXT_STAMPED", id)
      );
      expect(at("status-TEXT_STAMPED", id)).toBeLessThan(
        at("status-GENERATING_SD", id)
      );
      expect(at("status-GENERATING_SD", id)).toBeLessThan(at("job-kept", id));
      expect(row.textStampedUrl).toBe(
        `https://files.test/sessions/s1/stamped/${id}.png`
      );
    }
    // A stamp made in this run is used from memory, never read back from storage.
    expect(
      fake.events.some(
        (e) => e.ev === "download-start" && e.key.includes("/stamped/")
      )
    ).toBe(false);
  });

  it("reads the artwork and fonts of every page before the first stamp is done, fonts side by side", async () => {
    const ids = [1, 2, 3, 4, 5, 6, 7].map((n) => `pv${n}`);
    ids.forEach((id, i) => addRow(id, i + 1));

    await Promise.all(ids.map(run));

    const firstStamp = fake.events.findIndex(
      (e) => e.ev === "upload" && e.key.includes("/stamped/")
    );
    const artworkReads = fake.events
      .slice(0, firstStamp)
      .filter(
        (e) => e.ev === "download-start" && e.key.endsWith("artwork.png")
      ).length;
    expect(artworkReads).toBe(7);

    const firstFontDone = fake.events.findIndex(
      (e) => e.ev === "download-end" && e.key.startsWith("fonts/")
    );
    const fontsStarted = fake.events
      .slice(0, firstFontDone)
      .filter(
        (e) => e.ev === "download-start" && e.key.startsWith("fonts/")
      ).length;
    expect(fontsStarted).toBeGreaterThanOrEqual(2);
  });

  it("stamps the same page from files fetched beforehand as it does fetching them itself", async () => {
    const p = page(1, true);
    const params = {
      page: p,
      bubbles: p.bubbles,
      childName: "Asha",
      pronounKey: "SHE",
    } as never;
    const own = await stampTextOnPage(params);
    const files = await downloadStampFiles(params);
    const given = await stampTextOnPage({
      ...(params as object),
      files,
    } as never);
    expect(given.equals(own)).toBe(true);
    expect([...files.fontBuffers.keys()]).toEqual(FONTS);
  });

  it("a run that starts again after the stamp reuses it and sends the page once", async () => {
    fake.files.set(
      "sessions/s1/stamped/pv1.png",
      fake.files.get("comics/c1/artwork.png")!
    );
    addRow("pv1", 1, {
      status: "TEXT_STAMPED",
      textStampedUrl: "https://files.test/sessions/s1/stamped/pv1.png",
    });

    await run("pv1");

    expect(at("download-start", "artwork.png")).toBe(-1);
    expect(at("upload", "/stamped/")).toBe(-1);
    expect(at("download-start", "/stamped/pv1")).toBeGreaterThanOrEqual(0);
    expect(runSubmits).toHaveLength(1);
    expect(fake.rows.get("pv1")!.status).toBe("SD_READY");
  });

  it("a run that starts again after the page was sent waits for that job and does not pay again", async () => {
    fake.files.set(
      "sessions/s1/stamped/pv1.png",
      fake.files.get("comics/c1/artwork.png")!
    );
    addRow("pv1", 1, {
      status: "GENERATING_SD",
      textStampedUrl: "https://files.test/sessions/s1/stamped/pv1.png",
      comfyJobId: "job-earlier",
    });

    await run("pv1");

    expect(runSubmits).toHaveLength(0);
    expect(at("upload", "/stamped/")).toBe(-1);
    const row = fake.rows.get("pv1")!;
    expect(row.status).toBe("SD_READY");
    expect(row.comfyJobId).toBe("job-earlier");
  });

  it("a page without a face is stamped, copied to final and never sent", async () => {
    addRow("pv1", 1, {}, false);

    await run("pv1");

    expect(runSubmits).toHaveLength(0);
    expect(at("upload", "/stamped/pv1")).toBeLessThan(
      at("download-start", "/stamped/pv1")
    );
    expect(at("download-start", "mask.png")).toBe(-1);
    const row = fake.rows.get("pv1")!;
    expect(row.status).toBe("SD_READY");
    expect(row.finalImageUrl).toBe(
      "https://files.test/sessions/s1/final/pv1.png"
    );
  });
});
