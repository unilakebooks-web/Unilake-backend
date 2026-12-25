// Pins which public routes carry the per-address limit. The progress route the page polls, and
// regenerating one page (guarded by the daily cap instead), must stay without it.
import "../setup/env.js";
import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: { addBulk: vi.fn(), getJob: vi.fn() },
  shiprocketQueue: { add: vi.fn() },
  pdfCompilationQueue: { add: vi.fn() },
}));
vi.mock("../../src/lib/auth.js", () => ({
  auth: { api: { getSession: vi.fn() } },
}));

import router from "../../src/routes/public.js";

type Layer = {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: { name: string }[];
  };
};

function middlewareNames(method: string, path: string): string[] {
  const layer = (router as unknown as { stack: Layer[] }).stack.find(
    (l) => l.route?.path === path && l.route.methods[method]
  );
  expect(layer, `${method} ${path} is registered`).toBeDefined();
  return layer!.route!.stack.map((s) => s.name);
}

describe("public routes with the address limit", () => {
  it.each([
    ["post", "/sessions", "limitUsage(createSession)"],
    ["post", "/sessions/:sessionId/photo/upload-url", "limitUsage(uploadUrl)"],
    ["post", "/sessions/:sessionId/generate", "limitUsage(generate)"],
    ["post", "/csp-report", "limitUsage(cspReport)"],
    ["post", "/review-link/:token", "limitUsage(reviewLink)"],
  ])("%s %s carries %s", (method, path, expected) => {
    expect(middlewareNames(method, path)).toContain(expected);
  });

  it.each([
    ["post", "/sessions/:sessionId/pages/:pageNumber/regenerate"],
    ["get", "/sessions/:sessionId"],
  ])("%s %s has no address limit", (method, path) => {
    const names = middlewareNames(method, path);
    expect(names.filter((n) => n.startsWith("limitUsage"))).toEqual([]);
  });
});

describe("public form routes", () => {
  it.each([
    ["post", "/feedbacks", "guardForm(feedbackForm)"],
    ["post", "/contact-enquiries", "guardForm(contactForm)"],
  ])("%s %s carries %s", (method, path, expected) => {
    expect(middlewareNames(method, path)).toContain(expected);
  });
});

// The website's own server reads public pages from a few addresses shared by
// every visitor, so no read may carry a per address limit.
describe("public reads", () => {
  it("carry no address limit", () => {
    const limited = (router as unknown as { stack: Layer[] }).stack.filter(
      (l) =>
        l.route?.methods.get &&
        l.route.stack.some((s) => s.name.startsWith("limitUsage"))
    );
    expect(limited).toEqual([]);
  });
});
