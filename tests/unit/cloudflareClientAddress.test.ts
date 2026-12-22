// Which visitor address is used when Cloudflare is, or is not, in front of the server.
import { beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/logger.js", () => ({ logger: { warn } }));

import type { IncomingMessage } from "node:http";
import {
  resetCloudflareRangesWarning,
  resolveClientAddress,
  warnCloudflareRangesMayBeOutdated,
  resolveClientAddressWithRule,
  visitorAddress,
} from "../../src/utils/clientAddress.js";

const GOOGLE = "169.254.1.1";
const EDGE = "172.71.10.20"; // inside 172.64.0.0/13
const EDGE_V6 = "2606:4700:10::1";

function req(
  xff: string | string[] | undefined,
  cf?: string | string[],
  peer: string | null = GOOGLE
): IncomingMessage {
  return {
    headers: { "x-forwarded-for": xff, "cf-connecting-ip": cf },
    socket: { remoteAddress: peer ?? undefined },
  } as unknown as IncomingMessage;
}

describe("resolveClientAddress", () => {
  it("direct Cloud Run: the single entry is the visitor", () => {
    expect(resolveClientAddressWithRule(req("1.2.3.4"))).toEqual({
      address: "1.2.3.4",
      rule: "direct",
    });
  });

  it("no forwarded header: the socket peer", () => {
    expect(resolveClientAddress(req(undefined))).toBe(GOOGLE);
  });

  it("Cloudflare chain: CF-Connecting-IP is the visitor", () => {
    expect(
      resolveClientAddressWithRule(req(`1.2.3.4, ${EDGE}`, "1.2.3.4"))
    ).toEqual({ address: "1.2.3.4", rule: "cloudflare" });
  });

  it("forged CF-Connecting-IP from a non Cloudflare caller is ignored", () => {
    expect(resolveClientAddressWithRule(req("5.6.7.8", "9.9.9.9"))).toEqual({
      address: "5.6.7.8",
      rule: "direct",
    });
  });

  it("forged CF-Connecting-IP when the last entry is not Cloudflare, with a Cloudflare address earlier", () => {
    expect(resolveClientAddress(req(`${EDGE}, 5.6.7.8`, "9.9.9.9"))).toBe(
      "5.6.7.8"
    );
  });

  it("forged leading forwarded entries are ignored behind Cloudflare", () => {
    expect(
      resolveClientAddress(req(`6.6.6.6, 7.7.7.7, 1.2.3.4, ${EDGE}`, "1.2.3.4"))
    ).toBe("1.2.3.4");
  });

  it("forged leading forwarded entries, direct", () => {
    expect(resolveClientAddress(req("6.6.6.6, 7.7.7.7, 5.6.7.8"))).toBe(
      "5.6.7.8"
    );
  });

  it("missing CF-Connecting-IP falls back to the entry before the last", () => {
    expect(resolveClientAddress(req(`1.2.3.4, ${EDGE}`))).toBe("1.2.3.4");
  });

  it.each(["not-an-ip", "1.2.3.4, 5.6.7.8", "", "1.2.3.4:80", "1.2.3"])(
    "malformed CF-Connecting-IP %j falls back",
    (bad) => {
      expect(resolveClientAddress(req(`1.2.3.4, ${EDGE}`, bad))).toBe(
        "1.2.3.4"
      );
    }
  );

  it("repeated CF-Connecting-IP headers (array) fall back", () => {
    expect(
      resolveClientAddress(req(`1.2.3.4, ${EDGE}`, ["8.8.8.8", "9.9.9.9"]))
    ).toBe("1.2.3.4");
  });

  it("Cloudflare entry only and no header: names the Cloudflare entry", () => {
    expect(resolveClientAddressWithRule(req(EDGE))).toEqual({
      address: EDGE,
      rule: "cloudflare",
    });
  });

  it("IPv6 visitor through Cloudflare", () => {
    const addr = "2001:db8:1:2:3:4:5:6";
    expect(resolveClientAddress(req(`${addr}, ${EDGE}`, addr))).toBe(addr);
    expect(visitorAddress(req(`${addr}, ${EDGE}`, addr))).toBe(
      "2001:db8:1:2::/64"
    );
  });

  it("IPv6 Cloudflare edge address is recognised", () => {
    expect(
      resolveClientAddressWithRule(req(`1.2.3.4, ${EDGE_V6}`, "1.2.3.4")).rule
    ).toBe("cloudflare");
  });

  it("IPv4-mapped Cloudflare edge address is recognised", () => {
    expect(
      resolveClientAddressWithRule(req(`1.2.3.4, ::ffff:${EDGE}`, "1.2.3.4"))
        .rule
    ).toBe("cloudflare");
  });

  it("IPv4-mapped visitor is counted as IPv4", () => {
    expect(visitorAddress(req(`1.2.3.4, ${EDGE}`, "::ffff:1.2.3.4"))).toBe(
      "1.2.3.4"
    );
    expect(visitorAddress(req("::ffff:5.6.7.8"))).toBe("5.6.7.8");
  });

  it("an address just outside a Cloudflare range is not Cloudflare", () => {
    expect(
      resolveClientAddressWithRule(req("1.2.3.4, 172.72.0.1", "9.9.9.9")).rule
    ).toBe("direct");
  });

  it("raw upgrade request without Express: same rules, no socket peer needed", () => {
    expect(visitorAddress(req(`1.2.3.4, ${EDGE}`, "1.2.3.4", null))).toBe(
      "1.2.3.4"
    );
    expect(visitorAddress(req(undefined, undefined, null))).toBeNull();
  });

  it("several forwarded header lines are joined", () => {
    expect(
      resolveClientAddress(req(["6.6.6.6", `1.2.3.4, ${EDGE}`], "1.2.3.4"))
    ).toBe("1.2.3.4");
  });
});

describe("out of date range list warning", () => {
  beforeEach(() => {
    warn.mockClear();
    resetCloudflareRangesWarning();
  });

  it("warns when CF-Connecting-IP arrives from an unlisted address, naming only that address", () => {
    resolveClientAddress(req("1.2.3.4, 198.51.100.7", "1.2.3.4"));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toEqual({ edge: "198.51.100.7" });
    expect(warn.mock.calls[0]![1]).toMatch(/range list may be out of date/);
  });

  it("warns for a listed edge with a bad header and no earlier entry", () => {
    resolveClientAddress(req(EDGE, "junk"));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toEqual({ edge: EDGE });
  });

  it("does not warn for normal traffic", () => {
    resolveClientAddress(req("1.2.3.4"));
    resolveClientAddress(req(`1.2.3.4, ${EDGE}`, "1.2.3.4"));
    resolveClientAddress(req(`1.2.3.4, ${EDGE}`));
    expect(warn).not.toHaveBeenCalled();
  });

  it("writes at most one warning every ten minutes", () => {
    warnCloudflareRangesMayBeOutdated("a", 1_000_000);
    warnCloudflareRangesMayBeOutdated("b", 1_000_000 + 599_000);
    expect(warn).toHaveBeenCalledTimes(1);
    warnCloudflareRangesMayBeOutdated("c", 1_000_000 + 600_000);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]![0]).toEqual({ edge: "c" });
  });
});
