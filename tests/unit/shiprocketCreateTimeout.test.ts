// What Shiprocket order creation does when the call hangs or breaks: it never sends a second create before it has
// looked the order up, and a clean rejection is never retried.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/config/env.js", () => ({
  config: {
    shiprocket: { email: "e", password: "p", pickupLocationName: "Home", webhookToken: "t" },
  },
}));
vi.mock("../../src/lib/systemConfig.js", () => ({
  getSystemConfig: vi.fn(async (key: string) =>
    key === "shiprocket_token" ? "tok" : new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString()
  ),
  setSystemConfig: vi.fn(),
}));

import { assignAwb, createOrder } from "../../src/lib/shiprocket.js";

const params = {
  ourOrderId: "ord_1",
  billing: {
    firstName: "A",
    address1: "1 Road",
    city: "Pune",
    pincode: "411001",
    state: "MH",
    country: "India",
    email: "a@b.c",
    phone: "9999999999",
  },
  item: { name: "Book", sku: "c1", units: 1, sellingPrice: 500 },
  paymentMethod: "Prepaid" as const,
  subTotal: 500,
  dimensions: { length: 1, breadth: 1, height: 1, weight: 1 },
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const timeout = () => Promise.reject(new DOMException("timed out", "TimeoutError"));
const created = () => json({ order_id: 11, shipment_id: 22, status: "NEW" });
const listWith = (channel: string) =>
  json({ data: [{ id: 33, channel_order_id: channel, status: "NEW", shipments: [{ id: 44 }] }] });

let fetchMock: ReturnType<typeof vi.fn>;
const calls = (method: string, part: string) =>
  fetchMock.mock.calls.filter(([u, o]) => String(u).includes(part) && (o?.method ?? "GET") === method);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("createOrder timeouts", () => {
  it("normal success: one create, no lookup, every call has a time limit", async () => {
    fetchMock.mockResolvedValueOnce(created());
    const r = await createOrder(params);
    expect(r).toEqual({ shiprocketOrderId: "11", shipmentId: "22", status: "NEW" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
  });

  it("time-out, then the lookup finds the order: it is used and no second create is sent", async () => {
    fetchMock.mockImplementationOnce(timeout).mockResolvedValueOnce(listWith("ord_1"));
    const r = await createOrder(params);
    expect(r).toEqual({ shiprocketOrderId: "33", shipmentId: "44", status: "NEW" });
    expect(calls("POST", "/orders/create/adhoc")).toHaveLength(1);
    expect(calls("GET", "/orders?search=ord_1")).toHaveLength(1);
  });

  it("time-out, then the lookup finds nothing: the create is sent once more", async () => {
    fetchMock
      .mockImplementationOnce(timeout)
      .mockResolvedValueOnce(json({ data: [] }))
      .mockResolvedValueOnce(created());
    const p = createOrder(params);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toMatchObject({ shiprocketOrderId: "11" });
    expect(calls("POST", "/orders/create/adhoc")).toHaveLength(2);
  });

  it("a lookup that matches a different order does not count as found", async () => {
    fetchMock
      .mockImplementationOnce(timeout)
      .mockResolvedValueOnce(listWith("ord_other"))
      .mockResolvedValueOnce(created());
    const p = createOrder(params);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toMatchObject({ shiprocketOrderId: "11" });
  });

  it("time-out and the lookup also fails: nothing is sent again, the time-out is thrown", async () => {
    fetchMock.mockImplementationOnce(timeout).mockResolvedValueOnce(json({ message: "down" }, 503));
    const p = createOrder(params).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await p;
    expect(err.name).toBe("TimeoutError");
    expect(calls("POST", "/orders/create/adhoc")).toHaveLength(1);
  });

  it("both sends time out and nothing exists: gives up after two creates", async () => {
    fetchMock
      .mockImplementationOnce(timeout)
      .mockResolvedValueOnce(json({ data: [] }))
      .mockImplementationOnce(timeout)
      .mockResolvedValueOnce(json({ data: [] }));
    const p = createOrder(params).catch((e) => e);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await p).name).toBe("TimeoutError");
    expect(calls("POST", "/orders/create/adhoc")).toHaveLength(2);
  });

  it("clean 4xx: thrown at once, no lookup, no second create", async () => {
    fetchMock.mockResolvedValueOnce(json({ message: "bad pickup" }, 400));
    await expect(createOrder(params)).rejects.toMatchObject({ code: "SHIPROCKET_CREATE_ORDER_FAILED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("422 duplicate: the existing order is returned when found, never a second create", async () => {
    fetchMock.mockResolvedValueOnce(json({ message: "exists" }, 422)).mockResolvedValueOnce(listWith("ord_1"));
    const r = await createOrder(params);
    expect(r.shiprocketOrderId).toBe("33");
    expect(calls("POST", "/orders/create/adhoc")).toHaveLength(1);
  });

  it("422 and no such order: thrown, not resent", async () => {
    fetchMock.mockResolvedValueOnce(json({ message: "invalid" }, 422)).mockResolvedValueOnce(json({ data: [] }));
    await expect(createOrder(params)).rejects.toMatchObject({ code: "SHIPROCKET_CREATE_ORDER_FAILED" });
    expect(calls("POST", "/orders/create/adhoc")).toHaveLength(1);
  });

  it("a network error is looked up too, not blindly resent", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(listWith("ord_1"));
    const r = await createOrder(params);
    expect(r.shipmentId).toBe("44");
    expect(calls("POST", "/orders/create/adhoc")).toHaveLength(1);
  });

  it("finds an order Shiprocket holds under our id with a suffix, not one that merely starts the same", async () => {
    fetchMock.mockImplementationOnce(timeout).mockResolvedValueOnce(listWith("ord_1_2"));
    expect(await createOrder(params)).toMatchObject({ shiprocketOrderId: "33" });

    fetchMock.mockReset();
    fetchMock
      .mockImplementationOnce(timeout)
      .mockResolvedValueOnce(listWith("ord_12"))
      .mockResolvedValueOnce(created());
    const p = createOrder(params);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toMatchObject({ shiprocketOrderId: "11" });
  });

  it("a TypeError that is not a network failure is not retried on a read", async () => {
    fetchMock.mockImplementationOnce(timeout).mockRejectedValueOnce(new TypeError("x is not a function"));
    const p = createOrder(params).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await p).name).toBe("TimeoutError");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("assignAwb timeout", () => {
  it("is not repeated and tells the admin the AWB may exist and the webhook adopts it", async () => {
    fetchMock.mockImplementationOnce(timeout);
    const err = await assignAwb({ shipmentId: 22 } as never).catch((e) => e);
    expect(err.code).toBe("SHIPROCKET_ASSIGN_AWB_UNKNOWN");
    expect(err.message).toMatch(/may already be assigned/);
    expect(err.message).toMatch(/webhook will adopt/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
