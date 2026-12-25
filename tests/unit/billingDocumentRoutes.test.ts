// The HTTP face of the billing document routes: status codes, the PDF headers, the checks on ids, queries and
// bodies, and the pack's headers and failure behaviour. The services are mocked; their own queries are tested
// against the database elsewhere.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";

vi.mock("../../src/config/env.js", () => ({
  config: {
    frontendUrl: "http://localhost:3000",
    betterAuthUrl: "http://localhost:8080",
  },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: {} }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const svc = vi.hoisted(() => ({
  listCustomerBillingDocuments: vi.fn(),
  getCustomerBillingDocument: vi.fn(),
  listAdminBillingDocuments: vi.fn(),
  listOrderBillingDocuments: vi.fn(),
  getAdminBillingDocument: vi.fn(),
  cancelBillingDocument: vi.fn(),
  loadBillingPdf: vi.fn(),
  getGstSummary: vi.fn(),
  writeGstPack: vi.fn(),
}));
vi.mock("../../src/services/billing/billingDocumentRead.service.js", () => ({
  listCustomerBillingDocuments: svc.listCustomerBillingDocuments,
  getCustomerBillingDocument: svc.getCustomerBillingDocument,
  listAdminBillingDocuments: svc.listAdminBillingDocuments,
  listOrderBillingDocuments: svc.listOrderBillingDocuments,
  getAdminBillingDocument: svc.getAdminBillingDocument,
  cancelBillingDocument: svc.cancelBillingDocument,
}));
vi.mock("../../src/services/billing/billingDocumentFile.service.js", () => ({
  loadBillingPdf: svc.loadBillingPdf,
  billingDownloadName: vi.fn(),
}));
vi.mock("../../src/services/billing/refundDocuments.service.js", () => ({
  issueCreditNote: vi.fn(),
  issueRefundVoucher: vi.fn(),
}));
vi.mock("../../src/services/billing/gstSummary.service.js", () => ({
  getGstSummary: svc.getGstSummary,
}));
vi.mock("../../src/services/billing/gstPack.service.js", () => ({
  writeGstPack: svc.writeGstPack,
  gstPackFileName: (m: { label: string }) => `Unilake_GST_Pack_${m.label}.xlsx`,
}));

import {
  cancelBillingDocumentHandler,
  downloadAdminBillingDocumentHandler,
  downloadMyBillingDocumentHandler,
  listAdminBillingDocumentsHandler,
  listMyBillingDocumentsHandler,
  listOrderBillingDocumentsHandler,
} from "../../src/controllers/billingDocument.controller.js";
import {
  downloadGstPackHandler,
  getGstSummaryHandler,
} from "../../src/controllers/gstReports.controller.js";
import { validateBody } from "../../src/middlewares/validateBody.js";
import { errorHandler } from "../../src/middlewares/errorHandler.js";
import { cancelBillingDocumentSchema } from "../../src/validators/billingDocument.schema.js";
import { ConflictError, NotFoundError } from "../../src/utils/errors.js";

const ID = "7f3c2d9e-1a4b-4c8d-9e5f-0a1b2c3d4e5f";

let server: http.Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: "user-1", role: "USER" } as never;
    next();
  });
  app.get("/user/billing-documents", listMyBillingDocumentsHandler);
  app.get(
    "/user/billing-documents/:id/download",
    downloadMyBillingDocumentHandler
  );
  app.get("/admin/billing-documents", listAdminBillingDocumentsHandler);
  app.get(
    "/admin/billing-documents/:id/download",
    downloadAdminBillingDocumentHandler
  );
  app.post(
    "/admin/billing-documents/:id/cancel",
    validateBody(cancelBillingDocumentSchema),
    cancelBillingDocumentHandler
  );
  app.get(
    "/admin/orders/:orderId/billing-documents",
    listOrderBillingDocumentsHandler
  );
  app.get("/admin/stats/gst-summary", getGstSummaryHandler);
  app.get("/admin/gst-pack", downloadGstPackHandler);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => vi.clearAllMocks());

describe("customer routes", () => {
  it("lists the customer's documents in the envelope, for the signed-in user only", async () => {
    svc.listCustomerBillingDocuments.mockResolvedValue({
      paidPreviews: [],
      orders: [],
    });
    const res = await fetch(`${base}/user/billing-documents`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: { paidPreviews: [], orders: [] },
    });
    expect(svc.listCustomerBillingDocuments).toHaveBeenCalledWith("user-1");
  });

  it("streams the PDF as a private attachment with the stored name", async () => {
    svc.getCustomerBillingDocument.mockResolvedValue({ id: ID });
    svc.loadBillingPdf.mockResolvedValue({
      bytes: new TextEncoder().encode("%PDF-1.4 test"),
      fileName: "RV-26-27-00001_Aarav_The Book_S1.pdf",
      source: "stored",
    });
    const res = await fetch(`${base}/user/billing-documents/${ID}/download`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const disposition = res.headers.get("content-disposition")!;
    expect(disposition).toMatch(/^attachment;/);
    expect(disposition).toContain("RV-26-27-00001_Aarav_The Book_S1.pdf");
    expect(await res.text()).toBe("%PDF-1.4 test");
    expect(svc.getCustomerBillingDocument).toHaveBeenCalledWith(ID, "user-1");
  });

  it("answers 404 for a document that is not theirs and sends nothing", async () => {
    svc.getCustomerBillingDocument.mockRejectedValue(
      new NotFoundError("Document not found")
    );
    const res = await fetch(`${base}/user/billing-documents/${ID}/download`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/json/);
    expect(svc.loadBillingPdf).not.toHaveBeenCalled();
  });

  it("answers 400 for an id that is not a uuid, before any lookup", async () => {
    const res = await fetch(
      `${base}/user/billing-documents/not-an-id/download`
    );
    expect(res.status).toBe(400);
    expect(svc.getCustomerBillingDocument).not.toHaveBeenCalled();
  });
});

describe("admin document routes", () => {
  it("passes the filters and the paging to the list", async () => {
    svc.listAdminBillingDocuments.mockResolvedValue({
      rows: [],
      pagination: {},
    });
    const res = await fetch(
      `${base}/admin/billing-documents?docType=INV&financialYear=26-27&status=ISSUED&q=Aarav&page=2&pageSize=10`
    );
    expect(res.status).toBe(200);
    expect(svc.listAdminBillingDocuments).toHaveBeenCalledWith(
      { docType: "INV", financialYear: 2026, status: "ISSUED", q: "Aarav" },
      { page: 2, pageSize: 10 }
    );
  });

  it("refuses a bad filter with 400", async () => {
    const res = await fetch(`${base}/admin/billing-documents?docType=NOPE`);
    expect(res.status).toBe(400);
    expect(svc.listAdminBillingDocuments).not.toHaveBeenCalled();
  });

  it("lists the documents of one order", async () => {
    svc.listOrderBillingDocuments.mockResolvedValue({
      orderId: ID,
      documents: [],
    });
    const res = await fetch(`${base}/admin/orders/${ID}/billing-documents`);
    expect(res.status).toBe(200);
    expect(svc.listOrderBillingDocuments).toHaveBeenCalledWith(ID);
    expect(
      (await fetch(`${base}/admin/orders/x/billing-documents`)).status
    ).toBe(400);
  });

  it("downloads any document for an admin", async () => {
    svc.getAdminBillingDocument.mockResolvedValue({ id: ID });
    svc.loadBillingPdf.mockResolvedValue({
      bytes: new Uint8Array([37, 80, 68, 70]),
      fileName: "BOS-26-27-00001.pdf",
      source: "rendered",
    });
    const res = await fetch(`${base}/admin/billing-documents/${ID}/download`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(svc.getAdminBillingDocument).toHaveBeenCalledWith(ID);
  });

  it("cancels with a reason and the admin's id", async () => {
    svc.cancelBillingDocument.mockResolvedValue({
      id: ID,
      status: "CANCELLED",
    });
    const res = await fetch(`${base}/admin/billing-documents/${ID}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "  Wrong state chosen " }),
    });
    expect(res.status).toBe(200);
    expect(svc.cancelBillingDocument).toHaveBeenCalledWith(
      ID,
      "Wrong state chosen",
      "user-1"
    );
  });

  it("will not cancel without a reason", async () => {
    const res = await fetch(`${base}/admin/billing-documents/${ID}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(svc.cancelBillingDocument).not.toHaveBeenCalled();
  });

  it("answers 409 when the document is already cancelled", async () => {
    svc.cancelBillingDocument.mockRejectedValue(
      new ConflictError("This document is already cancelled")
    );
    const res = await fetch(`${base}/admin/billing-documents/${ID}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Duplicate" }),
    });
    expect(res.status).toBe(409);
  });
});

describe("GST summary and pack routes", () => {
  it("returns the summary for a month", async () => {
    svc.getGstSummary.mockResolvedValue({ month: "2026-12" });
    const res = await fetch(`${base}/admin/stats/gst-summary?month=2026-12`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: { month: "2026-12" },
    });
    expect(svc.getGstSummary.mock.calls[0]![1].label).toBe("2026-12");
  });

  it("needs a real month", async () => {
    for (const q of ["", "?month=2026-13", "?month=December"]) {
      expect((await fetch(`${base}/admin/stats/gst-summary${q}`)).status).toBe(
        400
      );
      expect((await fetch(`${base}/admin/gst-pack${q}`)).status).toBe(400);
    }
    expect(svc.getGstSummary).not.toHaveBeenCalled();
    expect(svc.writeGstPack).not.toHaveBeenCalled();
  });

  it("sends the pack as a private .xlsx download", async () => {
    svc.writeGstPack.mockImplementation(
      async (_db: unknown, _m: unknown, out: NodeJS.WritableStream) => {
        out.end(Buffer.from("PK-fake-xlsx"));
      }
    );
    const res = await fetch(`${base}/admin/gst-pack?month=2026-12`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toContain(
      "Unilake_GST_Pack_2026-12.xlsx"
    );
    expect(await res.text()).toBe("PK-fake-xlsx");
  });

  it("answers a plain error, not a file, when reading fails before anything is sent", async () => {
    svc.writeGstPack.mockRejectedValue(new Error("database down"));
    const res = await fetch(`${base}/admin/gst-pack?month=2026-12`);
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toMatch(/json/);
    expect(res.headers.get("content-disposition")).toBeNull();
  });

  it("cuts the connection when it fails after the file has started, so it is not taken for whole", async () => {
    svc.writeGstPack.mockImplementation(
      async (
        _db: unknown,
        _m: unknown,
        out: NodeJS.WritableStream & { write: (c: string) => boolean }
      ) => {
        out.write("PK-part");
        await new Promise((r) => setTimeout(r, 20));
        throw new Error("database down");
      }
    );
    let failed = false;
    try {
      const res = await fetch(`${base}/admin/gst-pack?month=2026-12`);
      await res.text();
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});
