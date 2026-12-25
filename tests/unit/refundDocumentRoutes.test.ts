// The HTTP face of the two refund document routes: the body checks, the status code, the envelope and who is
// recorded as the issuer. The service is mocked; its own rules are tested against the database elsewhere.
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
  issueCreditNote: vi.fn(),
  issueRefundVoucher: vi.fn(),
}));
vi.mock("../../src/services/billing/refundDocuments.service.js", () => svc);
vi.mock(
  "../../src/services/billing/billingDocumentRead.service.js",
  () => ({})
);
vi.mock(
  "../../src/services/billing/billingDocumentFile.service.js",
  () => ({})
);

import {
  issueCreditNoteHandler,
  issueRefundVoucherHandler,
} from "../../src/controllers/billingDocument.controller.js";
import { validateBody } from "../../src/middlewares/validateBody.js";
import { errorHandler } from "../../src/middlewares/errorHandler.js";
import { refundDocumentSchema } from "../../src/validators/billingDocument.schema.js";
import { ConflictError } from "../../src/utils/errors.js";

const ID = "7f3c2d9e-1a4b-4c8d-9e5f-0a1b2c3d4e5f";

let server: http.Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: "admin-1", role: "ADMIN" } as never;
    next();
  });
  app.post(
    "/admin/billing-documents/:id/credit-note",
    validateBody(refundDocumentSchema),
    issueCreditNoteHandler
  );
  app.post(
    "/admin/billing-documents/:id/refund-voucher",
    validateBody(refundDocumentSchema),
    issueRefundVoucherHandler
  );
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => vi.clearAllMocks());

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("credit note and refund voucher routes", () => {
  it("issues a credit note: 201, the envelope, and the admin who pressed the button", async () => {
    svc.issueCreditNote.mockResolvedValue({
      id: "doc",
      serial: "CN-26-27-00001",
    });
    const res = await post(`/admin/billing-documents/${ID}/credit-note`, {
      amount: "300.50",
      reason: "Damaged cover",
      refundRef: "rfnd_Abc123",
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      success: true,
      message: "Credit Note issued",
      data: { id: "doc", serial: "CN-26-27-00001" },
    });
    expect(svc.issueCreditNote).toHaveBeenCalledWith({
      originalId: ID,
      amount: "300.50",
      reason: "Damaged cover",
      refundRef: "rfnd_Abc123",
      adminUserId: "admin-1",
    });
  });

  it("issues a refund voucher for the whole advance when no amount is given", async () => {
    svc.issueRefundVoucher.mockResolvedValue({ id: "doc" });
    const res = await post(`/admin/billing-documents/${ID}/refund-voucher`, {
      reason: "Technical error",
    });
    expect(res.status).toBe(201);
    expect(svc.issueRefundVoucher).toHaveBeenCalledWith({
      originalId: ID,
      reason: "Technical error",
      adminUserId: "admin-1",
    });
  });

  it.each([
    ["no reason", {}],
    ["a reason that is too short", { reason: "ab" }],
    ["a reason that is too long", { reason: "x".repeat(151) }],
    ["an amount with three decimals", { reason: "Returned", amount: "1.234" }],
    ["a negative amount", { reason: "Returned", amount: "-5" }],
    ["an amount in words", { reason: "Returned", amount: "ten" }],
    ["a reference with spaces", { reason: "Returned", refundRef: "a b" }],
    [
      "a reference that is too long",
      { reason: "Returned", refundRef: "r".repeat(65) },
    ],
  ])("refuses %s with 400 and issues nothing", async (_label, body) => {
    const res = await post(`/admin/billing-documents/${ID}/credit-note`, body);
    expect(res.status).toBe(400);
    expect(svc.issueCreditNote).not.toHaveBeenCalled();
  });

  it("refuses an id that is not a uuid", async () => {
    const res = await post(`/admin/billing-documents/nope/credit-note`, {
      reason: "Returned",
    });
    expect(res.status).toBe(400);
    expect(svc.issueCreditNote).not.toHaveBeenCalled();
  });

  it("shows a refusal of the service as 409 with its words", async () => {
    svc.issueRefundVoucher.mockRejectedValue(
      new ConflictError(
        "A Refund Voucher already exists for this document (RFV-26-27-00001)"
      )
    );
    const res = await post(`/admin/billing-documents/${ID}/refund-voucher`, {
      reason: "Again",
    });
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("already exists");
  });
});
