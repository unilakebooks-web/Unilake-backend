import { config } from "../config/env.js";
import {
  PREHEADER_MAX_CHARS,
  UTM_MEDIUM,
  UTM_SOURCE,
} from "../config/newsletter.js";
import { SELLER_ADDRESS_LINES, SELLER_NAME } from "../config/seller.js";

// ============================================================
// CAMPAIGN EMAIL RENDERING (advertising email)
// ============================================================
//
// Pure functions: blocks in, subject, HTML and plain text out. Every value an admin typed is escaped. The
// order and reminder mails keep their own templates in notification.service.ts; this file is only for
// promotions, whose footer must carry the registered address and the reason line.

export type CampaignBlock =
  | { type: "heading"; text: string }
  | { type: "paragraph"; text: string }
  | { type: "button"; text: string; url: string }
  | { type: "image"; url: string; alt: string; linkUrl?: string };

export type CampaignEmailArgs = {
  subject: string;
  blocks: CampaignBlock[];
  headerImageUrl?: string | null;
  preheader?: string | null;
  /** True when the recipient chose to hear from us; false when included only because they ordered. */
  optedIn: boolean;
  stopUrl: string;
  /** The campaign name put in the link tags. */
  slug: string;
  /** Turns a (tagged) link target into the address written in the mail: a tracked redirect when sending, identity in a preview. */
  linkFor?: (taggedUrl: string) => string;
};

const BUTTON_GREEN = "#15803D";
const SUPPORT_EMAIL = "support@unilakekids.com";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const cleanSubject = (subject: string) =>
  subject.replace(/[\r\n]+/g, " ").trim();

/** Cuts to `max` characters with an ellipsis, by characters (never inside an emoji or a Devanagari letter). */
function truncateByChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : text;
}

/** Hosts whose links get campaign tags: our own site, with or without www. */
function isOwnHost(host: string): boolean {
  const own = new URL(config.frontendUrl).hostname.replace(/^www\./, "");
  return host.replace(/^www\./, "") === own;
}

/**
 * Adds utm_source, utm_medium and utm_campaign to a link on our own site, leaving any tag already there. A link
 * to anyone else's site is returned unchanged (a changed query could break it). Not a link at all: unchanged.
 */
export function tagUrl(url: string, slug: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!/^https?:$/.test(parsed.protocol) || !isOwnHost(parsed.hostname)) {
    return url;
  }
  const tags: [string, string][] = [
    ["utm_source", UTM_SOURCE],
    ["utm_medium", UTM_MEDIUM],
    ["utm_campaign", slug],
  ];
  for (const [key, value] of tags) {
    if (!parsed.searchParams.has(key)) parsed.searchParams.set(key, value);
  }
  return parsed.toString();
}

/** Every distinct link target of a campaign, tagged: what the sender turns into tracked links. */
export function collectCampaignLinks(
  blocks: CampaignBlock[],
  slug: string
): string[] {
  const urls = new Set<string>();
  for (const b of blocks) {
    if (b.type === "button") urls.add(tagUrl(b.url, slug));
    if (b.type === "image" && b.linkUrl) urls.add(tagUrl(b.linkUrl, slug));
  }
  return [...urls];
}

const reasonLine = (optedIn: boolean) =>
  optedIn
    ? "You are receiving this because you signed up to hear from Unilake at unilakekids.com."
    : "You are receiving this because you ordered from Unilake at unilakekids.com.";

function shell(
  bodyHtml: string,
  preheader: string,
  headerImage: string
): string {
  const hidden = preheader
    ? `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;color:#f4f4f4;">${escapeHtml(preheader)}</div>`
    : "";
  return `
<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Unilake Kids</title>
  </head>
  <body style="margin:0;padding:0;background:#f4f4f4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#222;">${hidden}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f4;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:8px;overflow:hidden;">
            <tr>
              <td style="padding:24px 32px 16px 32px;border-bottom:1px solid #eee;">
                <div style="font-size:22px;font-weight:600;color:#1a1a1a;">Unilake Kids</div>
              </td>
            </tr>${headerImage}
            <tr>
              <td style="padding:28px 32px;font-size:16px;line-height:1.6;color:#333;">
                ${bodyHtml}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();
}

function renderParagraphs(text: string): string {
  return text
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map(
      (p) =>
        `<p style="margin:0 0 16px 0;">${escapeHtml(p).replace(/\r?\n/g, "<br />")}</p>`
    )
    .join("\n    ");
}

function renderBlock(b: CampaignBlock, href: (url: string) => string): string {
  switch (b.type) {
    case "heading":
      return `<h2 style="margin:0 0 16px 0;font-size:22px;line-height:1.3;color:#222;">${escapeHtml(b.text)}</h2>`;
    case "paragraph":
      return renderParagraphs(b.text);
    case "button":
      return `<p style="margin:24px 0;"><a href="${escapeHtml(href(b.url))}" style="display:inline-block;padding:12px 24px;background:${BUTTON_GREEN};color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">${escapeHtml(b.text)}</a></p>`;
    case "image": {
      const img = `<img src="${escapeHtml(b.url)}" alt="${escapeHtml(b.alt)}" width="536" style="display:block;width:100%;max-width:100%;height:auto;border:0;border-radius:6px;" />`;
      const inner = b.linkUrl
        ? `<a href="${escapeHtml(href(b.linkUrl))}" style="text-decoration:none;">${img}</a>`
        : img;
      return `<p style="margin:0 0 16px 0;">${inner}</p>`;
    }
  }
}

function footerHtml(args: CampaignEmailArgs): string {
  const address = [SELLER_NAME, ...SELLER_ADDRESS_LINES]
    .map((l) => escapeHtml(l))
    .join(", ");
  return `<div style="margin-top:28px;padding-top:20px;border-top:1px solid #eee;font-size:13px;line-height:1.6;color:#888;">
      <div>${escapeHtml(reasonLine(args.optedIn))} <a href="${escapeHtml(args.stopUrl)}" style="color:#555;">Unsubscribe</a></div>
      <div style="margin-top:8px;">${address}</div>
      <div style="margin-top:8px;">Questions? Write to <a href="mailto:${SUPPORT_EMAIL}" style="color:#555;">${SUPPORT_EMAIL}</a></div>
    </div>`;
}

function firstParagraphLine(blocks: CampaignBlock[]): string {
  for (const b of blocks) {
    if (b.type === "paragraph") {
      const line = b.text.trim().split(/\r?\n/)[0] ?? "";
      if (line) return line;
    }
  }
  return "";
}

/** The mail as HTML and as plain text. The text part carries every link and the footer, so a text-only reader loses nothing. */
export function renderCampaignEmail(args: CampaignEmailArgs): {
  subject: string;
  html: string;
  text: string;
} {
  const href = (url: string) => {
    const tagged = tagUrl(url, args.slug);
    return args.linkFor ? args.linkFor(tagged) : tagged;
  };
  const preheader = truncateByChars(
    (args.preheader ?? "").trim() || firstParagraphLine(args.blocks),
    PREHEADER_MAX_CHARS
  );
  const headerImage = args.headerImageUrl
    ? `
            <tr>
              <td style="padding:0;"><img src="${escapeHtml(args.headerImageUrl)}" alt="" width="600" style="display:block;width:100%;max-width:100%;height:auto;border:0;" /></td>
            </tr>`
    : "";
  const body = [
    ...args.blocks.map((b) => renderBlock(b, href)),
    footerHtml(args),
  ]
    .filter(Boolean)
    .join("\n    ");

  const lines: string[] = [];
  for (const b of args.blocks) {
    if (b.type === "heading") lines.push(b.text.toUpperCase(), "");
    else if (b.type === "paragraph") lines.push(b.text.trim(), "");
    else if (b.type === "button") lines.push(`${b.text}: ${href(b.url)}`, "");
    else if (b.alt) {
      lines.push(b.linkUrl ? `${b.alt}: ${href(b.linkUrl)}` : `[${b.alt}]`, "");
    }
  }
  lines.push(
    "--",
    reasonLine(args.optedIn),
    `Unsubscribe: ${args.stopUrl}`,
    [SELLER_NAME, ...SELLER_ADDRESS_LINES].join(", "),
    `Questions? Write to ${SUPPORT_EMAIL}`
  );

  return {
    subject: cleanSubject(args.subject),
    html: shell(body, preheader, headerImage),
    text: lines.join("\n"),
  };
}

/**
 * The confirmation mail of a newsletter signup. Not a promotion (it is the one mail a signup sends before consent), so
 * it has no unsubscribe line: it says what happens if the person ignores it.
 */
export function renderNewsletterConfirmEmail(args: {
  confirmUrl: string;
  firstName?: string | null;
}): { subject: string; html: string; text: string } {
  const name = args.firstName?.trim();
  const hello = name ? `Hi ${name},` : "Hi,";
  const body = `<p style="margin:0 0 16px 0;">${escapeHtml(hello)}</p>
    <p style="margin:0 0 16px 0;">Someone, hopefully you, asked to receive news and offers from Unilake. Please press the button to confirm. We will not send you any promotions until you do.</p>
    <p style="margin:24px 0;"><a href="${escapeHtml(args.confirmUrl)}" style="display:inline-block;padding:12px 24px;background:${BUTTON_GREEN};color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">Yes, sign me up</a></p>
    <p style="margin:0 0 16px 0;font-size:14px;color:#666;">If this was not you, ignore this email: nothing will be sent and your address is forgotten in a few days. The link works for 7 days.</p>`;
  const text = [
    hello,
    "",
    "Someone, hopefully you, asked to receive news and offers from Unilake. Open this link to confirm. We will not send you any promotions until you do.",
    "",
    args.confirmUrl,
    "",
    "If this was not you, ignore this email: nothing will be sent and your address is forgotten in a few days. The link works for 7 days.",
  ].join("\n");
  return {
    subject: "Please confirm your signup to Unilake news",
    html: shell(body, "One tap to confirm your signup.", ""),
    text,
  };
}
