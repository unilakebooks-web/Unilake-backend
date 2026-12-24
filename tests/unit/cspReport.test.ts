import { describe, it, expect } from "vitest";
import {
  blockedHostOf,
  browserFamilyOf,
  documentPathOf,
  summariseCspReports,
} from "../../src/utils/cspReport.js";

const CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0";
const SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

describe("blockedHostOf", () => {
  it("keeps only the host, never the path or query", () => {
    expect(blockedHostOf("https://cdn.example.com/a/b.js?token=secret#x")).toBe("cdn.example.com");
    expect(blockedHostOf("wss://Example.COM:8443/socket?id=1")).toBe("example.com");
  });

  it("keeps the keywords the browser uses when there is no address", () => {
    for (const word of ["inline", "eval", "wasm-eval", "self"]) expect(blockedHostOf(word)).toBe(word);
  });

  it("names only the kind for data and blob addresses", () => {
    expect(blockedHostOf("data:image/png;base64,AAAA")).toBe("data");
    expect(blockedHostOf("blob:https://www.unilakekids.com/1234")).toBe("blob");
  });

  it("returns nothing for browser extensions, empty and unreadable values", () => {
    expect(blockedHostOf("chrome-extension://abcdef/script.js")).toBe("");
    expect(blockedHostOf("moz-extension://abcdef/x.js")).toBe("");
    expect(blockedHostOf("")).toBe("");
    expect(blockedHostOf("not a url")).toBe("");
  });
});

describe("documentPathOf", () => {
  it("drops the query and the fragment", () => {
    expect(documentPathOf("https://www.unilakekids.com/blog?email=a@b.c#top")).toBe("/blog");
    expect(documentPathOf("https://www.unilakekids.com/")).toBe("/");
  });

  it("keeps readable page names and slugs", () => {
    expect(documentPathOf("https://www.unilakekids.com/comic/the-brave-dragon")).toBe("/comic/the-brave-dragon");
    expect(documentPathOf("https://www.unilakekids.com/admin/blogs/new")).toBe("/admin/blogs/new");
  });

  it("hides ids and tokens", () => {
    expect(
      documentPathOf("https://www.unilakekids.com/personalize/3f2b8c1e-9a4d-4e7b-8c11-0123456789ab/checkout")
    ).toBe("/personalize/*/checkout");
    // Even a token made only of lowercase letters is hidden under the pages that carry one.
    expect(documentPathOf("https://www.unilakekids.com/share/abcdefghijklmnop")).toBe("/share/*");
    expect(documentPathOf("https://www.unilakekids.com/unsubscribe/abcdef")).toBe("/unsubscribe/*");
    expect(documentPathOf("https://www.unilakekids.com/dashboard/orders/cm1x2y3z4a5b6c7d8e9f0")).toBe(
      "/dashboard/orders/*"
    );
  });

  it("returns nothing for an unreadable address", () => {
    expect(documentPathOf("")).toBe("");
    expect(documentPathOf("garbage")).toBe("");
  });
});

describe("browserFamilyOf", () => {
  it("names the family and whether it is a phone", () => {
    expect(browserFamilyOf(CHROME)).toBe("chrome mobile");
    expect(browserFamilyOf(FIREFOX)).toBe("firefox");
    expect(browserFamilyOf(SAFARI)).toBe("safari mobile");
    expect(browserFamilyOf("Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36 Edg/130.0")).toBe("edge");
  });

  it("recognises programs and missing values", () => {
    expect(browserFamilyOf("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")).toBe("crawler");
    expect(browserFamilyOf("HeadlessChrome/130")).toBe("crawler");
    expect(browserFamilyOf(undefined)).toBe("unknown");
    expect(browserFamilyOf("curl/8.5.0")).toBe("other");
  });
});

describe("summariseCspReports", () => {
  const legacy = {
    "csp-report": {
      "document-uri": "https://www.unilakekids.com/comic/my-comic?utm=1",
      "violated-directive": "img-src",
      "effective-directive": "img-src",
      "blocked-uri": "https://example.org/pic.png?x=1",
      disposition: "report",
      "original-policy": "default-src 'self'; ...",
      "script-sample": "secret text",
    },
  };

  it("reads the older format and keeps only the five safe fields", () => {
    expect(summariseCspReports(legacy, CHROME)).toEqual([
      {
        directive: "img-src",
        blockedHost: "example.org",
        documentPath: "/comic/my-comic",
        disposition: "report",
        browser: "chrome mobile",
      },
    ]);
  });

  it("reads the newer format, several reports at once", () => {
    const body = [
      {
        type: "csp-violation",
        url: "https://www.unilakekids.com/blog/post",
        body: {
          documentURL: "https://www.unilakekids.com/blog/post",
          effectiveDirective: "frame-src",
          blockedURL: "https://player.example.net/embed/1",
          disposition: "enforce",
          originalPolicy: "x",
        },
      },
      { type: "deprecation", body: { id: "x" } },
      {
        type: "csp-violation",
        body: {
          documentURL: "https://www.unilakekids.com/",
          effectiveDirective: "script-src-elem",
          blockedURL: "inline",
          disposition: "report",
        },
      },
    ];
    expect(summariseCspReports(body, FIREFOX)).toEqual([
      { directive: "frame-src", blockedHost: "player.example.net", documentPath: "/blog/post", disposition: "enforce", browser: "firefox" },
      { directive: "script-src-elem", blockedHost: "inline", documentPath: "/", disposition: "report", browser: "firefox" },
    ]);
  });

  it("uses the first word of a violated directive", () => {
    const body = { "csp-report": { ...legacy["csp-report"], "effective-directive": undefined, "violated-directive": "img-src 'self' data:" } };
    expect(summariseCspReports(body, CHROME)[0]?.directive).toBe("img-src");
  });

  it("ignores reports with nothing to act on", () => {
    expect(summariseCspReports({}, CHROME)).toEqual([]);
    expect(summariseCspReports(null, CHROME)).toEqual([]);
    expect(summariseCspReports("text", CHROME)).toEqual([]);
    expect(summariseCspReports([1, null, "x"], CHROME)).toEqual([]);
    expect(summariseCspReports({ "csp-report": { "blocked-uri": "" } }, CHROME)).toEqual([]);
    // A browser extension's own script, and a made up directive name.
    const extension = { "csp-report": { ...legacy["csp-report"], "blocked-uri": "chrome-extension://abc/x.js" } };
    expect(summariseCspReports(extension, CHROME)).toEqual([]);
    const odd = { "csp-report": { ...legacy["csp-report"], "effective-directive": "<script>", "violated-directive": "" } };
    expect(summariseCspReports(odd, CHROME)).toEqual([]);
  });

  it("ignores crawlers", () => {
    expect(summariseCspReports(legacy, "Mozilla/5.0 (compatible; bingbot/2.0)")).toEqual([]);
  });

  it("takes at most five reports from one request", () => {
    const one = (legacy as Record<string, unknown>)["csp-report"];
    expect(summariseCspReports(Array.from({ length: 50 }, () => ({ "csp-report": one })), CHROME)).toHaveLength(5);
  });

  it("never carries the query, the sample or the policy into the summary", () => {
    const text = JSON.stringify(summariseCspReports(legacy, CHROME));
    for (const secret of ["utm=1", "x=1", "secret text", "default-src", "pic.png"]) expect(text).not.toContain(secret);
  });
});
