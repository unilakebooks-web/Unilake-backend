import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/config/env.js", () => ({
  config: { frontendUrl: "https://shop.example.test" },
}));

import {
  collectCampaignLinks,
  renderCampaignEmail,
  renderNewsletterConfirmEmail,
  tagUrl,
  type CampaignBlock,
} from "../../src/services/campaignEmail.service.js";

const blocks: CampaignBlock[] = [
  { type: "heading", text: "Big <sale>" },
  { type: "paragraph", text: 'First line.\n\nSecond "para"\nwith a break.' },
  {
    type: "button",
    text: "See the books",
    url: "https://shop.example.test/books",
  },
  {
    type: "image",
    url: "https://img.example.test/a.jpg",
    alt: "A cover",
    linkUrl: "https://elsewhere.example.org/x?a=1",
  },
];

const render = (over = {}) =>
  renderCampaignEmail({
    subject: "Diwali\r\nBcc: x",
    blocks,
    optedIn: true,
    stopUrl: "https://shop.example.test/unsubscribe?t=tok",
    slug: "diwali-1a2b3c",
    ...over,
  });

describe("tagUrl", () => {
  it("adds the three tags to our own site, with or without www, and keeps tags already there", () => {
    const tagged = new URL(tagUrl("https://shop.example.test/books?x=1", "c1"));
    expect(tagged.searchParams.get("utm_source")).toBe("email");
    expect(tagged.searchParams.get("utm_medium")).toBe("broadcast");
    expect(tagged.searchParams.get("utm_campaign")).toBe("c1");
    expect(tagged.searchParams.get("x")).toBe("1");
    expect(
      new URL(tagUrl("https://www.shop.example.test/", "c1")).searchParams.get(
        "utm_campaign"
      )
    ).toBe("c1");
    expect(
      new URL(
        tagUrl("https://shop.example.test/?utm_source=ad", "c1")
      ).searchParams.get("utm_source")
    ).toBe("ad");
  });

  it("leaves other sites and things that are not links alone", () => {
    expect(tagUrl("https://elsewhere.example.org/x?a=1", "c1")).toBe(
      "https://elsewhere.example.org/x?a=1"
    );
    expect(tagUrl("not a url", "c1")).toBe("not a url");
    expect(tagUrl("mailto:a@b.co", "c1")).toBe("mailto:a@b.co");
  });
});

describe("collectCampaignLinks", () => {
  it("lists each distinct tagged link once", () => {
    const twice = [...blocks, blocks[2]!];
    const links = collectCampaignLinks(twice, "c1");
    expect(links).toHaveLength(2);
    expect(links[0]).toContain("utm_campaign=c1");
    expect(links[1]).toBe("https://elsewhere.example.org/x?a=1");
  });
});

describe("renderCampaignEmail", () => {
  it("escapes everything an admin typed and cleans the subject", () => {
    const { html, subject } = render();
    expect(subject).toBe("Diwali Bcc: x");
    expect(html).toContain("Big &lt;sale&gt;");
    expect(html).not.toContain("<sale>");
    expect(html).toContain("Second &quot;para&quot;<br />with a break.");
    expect(html).toContain('alt="A cover"');
  });

  it("carries the reason line, the unsubscribe link, the registered address and a hidden preview line", () => {
    const { html, text } = render();
    expect(html).toContain("because you signed up to hear from Unilake");
    expect(html).toContain(
      'href="https://shop.example.test/unsubscribe?t=tok"'
    );
    expect(html).toContain("971, Babulal Karkhana");
    expect(html).toContain("display:none");
    expect(html).toContain(">First line.</div>");
    expect(text).toContain(
      "Unsubscribe: https://shop.example.test/unsubscribe?t=tok"
    );
    expect(text).toContain("971, Babulal Karkhana");
  });

  it("says why a customer who never ticked the box is mailed", () => {
    expect(render({ optedIn: false }).html).toContain(
      "because you ordered from Unilake"
    );
  });

  it("writes the links through linkFor, and tagged plain links when there is none", () => {
    const tracked = render({
      linkFor: (u: string) =>
        `https://api.example.test/click/${encodeURIComponent(u).length}`,
    });
    expect(tracked.html).not.toContain("shop.example.test/books");
    expect(tracked.html).toContain("https://api.example.test/click/");
    const plain = render();
    expect(plain.html).toContain(
      "shop.example.test/books?utm_source=email&amp;utm_medium=broadcast&amp;utm_campaign=diwali-1a2b3c"
    );
  });

  it("makes a plain text part with the heading, text, every link and the footer", () => {
    const { text } = render();
    expect(text).toContain("BIG <SALE>");
    expect(text).toContain('Second "para"\nwith a break.');
    expect(text).toContain(
      "See the books: https://shop.example.test/books?utm_source=email"
    );
    expect(text).toContain("A cover: https://elsewhere.example.org/x?a=1");
    expect(text).not.toContain("<p");
  });

  it("shows the header image and uses the given preview line", () => {
    const { html } = render({
      headerImageUrl: "https://img.example.test/h.jpg",
      preheader: "Custom <line>",
    });
    expect(html).toContain('src="https://img.example.test/h.jpg"');
    expect(html).toContain("Custom &lt;line&gt;");
  });
});

describe("renderNewsletterConfirmEmail", () => {
  it("has the confirm link, escapes the name and says what happens if ignored", () => {
    const { html, text, subject } = renderNewsletterConfirmEmail({
      confirmUrl: "https://shop.example.test/newsletter/confirm?t=abc",
      firstName: "<b>Asha</b>",
    });
    expect(subject).toMatch(/confirm/i);
    expect(html).toContain(
      'href="https://shop.example.test/newsletter/confirm?t=abc"'
    );
    expect(html).toContain("Hi &lt;b&gt;Asha&lt;/b&gt;,");
    expect(text).toContain(
      "https://shop.example.test/newsletter/confirm?t=abc"
    );
    expect(text).toContain("ignore this email");
    expect(html).not.toMatch(/unsubscribe/i);
  });
});
