// Turns the violation reports a browser sends about the website's content policy into short, safe summaries
// for the log. Two formats arrive: the older one (one object under "csp-report", sent for report-uri) and the
// newer one (an array of typed reports, sent for report-to). Only the directive, the host that was blocked, the
// page's path and the kind of browser are kept. Never kept: query strings, fragments, the full blocked address,
// the policy text, the code sample, or the visitor's address. Pages whose path carries a private token are cut to
// their first word, so a log reader never sees a share link or a session id.

export type CspReportSummary = {
  directive: string;
  blockedHost: string;
  documentPath: string;
  disposition: string;
  browser: string;
};

// The most reports taken from one request. A page seldom sends more than a few at once.
const MAX_REPORTS_PER_REQUEST = 5;

// What the browser puts in the blocked address when there is no address to name.
const KEYWORD_BLOCKS = new Set(["inline", "eval", "wasm-eval", "self", "data", "blob", "mediastream", "filesystem"]);
const EXTENSION_SCHEMES = ["chrome-extension:", "moz-extension:", "safari-extension:", "safari-web-extension:", "ms-browser-extension:"];

const DIRECTIVE = /^[a-z][a-z-]{2,39}$/;
// A path word is kept only when it is a short lowercase word or slug. Anything with digits, capitals or length is
// more likely an id or a token and becomes "*".
const PLAIN_WORD = /^[a-z][a-z_-]{0,39}$/;
// Pages whose second path part is a private token or an id, whatever it looks like.
const TOKEN_PAGES = new Set(["share", "personalize", "unsubscribe", "newsletter", "order", "orders"]);
const MAX_PATH_PARTS = 4;

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// The host of the blocked address, or the keyword the browser gave. Empty when it is nothing useful.
export function blockedHostOf(blocked: string): string {
  const value = blocked.trim().toLowerCase();
  if (!value) return "";
  if (KEYWORD_BLOCKS.has(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  if (EXTENSION_SCHEMES.includes(url.protocol)) return "";
  if (url.protocol === "data:" || url.protocol === "blob:") return url.protocol.slice(0, -1);
  if (!url.hostname) return "";
  return url.hostname.slice(0, 100);
}

// The page path with no query, no fragment and no id or token parts.
export function documentPathOf(documentUrl: string): string {
  let pathname: string;
  try {
    pathname = new URL(documentUrl).pathname;
  } catch {
    return "";
  }
  const parts = pathname.split("/").filter(Boolean).slice(0, MAX_PATH_PARTS);
  const kept = parts.map((part, index) => {
    if (index === 1 && TOKEN_PAGES.has(parts[0] ?? "")) return "*";
    return PLAIN_WORD.test(part) ? part : "*";
  });
  return `/${kept.join("/")}`;
}

const CRAWLER = /bot|crawl|spider|slurp|headless|lighthouse|facebookexternalhit/i;

// The kind of browser, never the full text. "crawler" for programs, which are not customers.
export function browserFamilyOf(userAgent: string | undefined): string {
  const ua = userAgent ?? "";
  if (!ua) return "unknown";
  if (CRAWLER.test(ua)) return "crawler";
  const mobile = /mobile|android|iphone|ipad/i.test(ua) ? " mobile" : "";
  if (/edg(e|a|ios)?\//i.test(ua)) return `edge${mobile}`;
  if (/opr\/|opera/i.test(ua)) return `opera${mobile}`;
  if (/samsungbrowser/i.test(ua)) return `samsung${mobile}`;
  if (/firefox|fxios/i.test(ua)) return `firefox${mobile}`;
  if (/chrome|crios|chromium/i.test(ua)) return `chrome${mobile}`;
  if (/safari/i.test(ua)) return `safari${mobile}`;
  return "other";
}

function summarise(
  directiveRaw: unknown,
  blockedRaw: unknown,
  documentRaw: unknown,
  dispositionRaw: unknown,
  browser: string
): CspReportSummary | null {
  // "script-src-elem 'self' ..." in the older format: the first word is the directive.
  const directive = asString(directiveRaw).trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!DIRECTIVE.test(directive)) return null;
  const blockedHost = blockedHostOf(asString(blockedRaw));
  // A report with no blocked host is a browser extension or a made-up post: nothing to act on.
  if (!blockedHost) return null;
  const disposition = asString(dispositionRaw).toLowerCase() === "enforce" ? "enforce" : "report";
  return { directive, blockedHost, documentPath: documentPathOf(asString(documentRaw)), disposition, browser };
}

export function summariseCspReports(body: unknown, userAgent: string | undefined): CspReportSummary[] {
  const browser = browserFamilyOf(userAgent);
  if (browser === "crawler" || !body || typeof body !== "object") return [];
  const found: CspReportSummary[] = [];

  const items = Array.isArray(body) ? body.slice(0, MAX_REPORTS_PER_REQUEST) : [body];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    let summary: CspReportSummary | null = null;
    const legacy = record["csp-report"];
    if (legacy && typeof legacy === "object") {
      const r = legacy as Record<string, unknown>;
      summary = summarise(
        r["effective-directive"] ?? r["violated-directive"],
        r["blocked-uri"],
        r["document-uri"],
        r["disposition"],
        browser
      );
    } else if (record["type"] === "csp-violation" && record["body"] && typeof record["body"] === "object") {
      const r = record["body"] as Record<string, unknown>;
      summary = summarise(
        r["effectiveDirective"] ?? r["violatedDirective"],
        r["blockedURL"] ?? r["blockedURI"],
        r["documentURL"] ?? r["documentURI"],
        r["disposition"],
        browser
      );
    }
    if (summary) found.push(summary);
  }
  return found;
}
