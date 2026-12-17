import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? files(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : []
  );
}

describe("request bodies are never logged", () => {
  it("no logger call passes req.body", () => {
    const bad = files(join(__dirname, "../../src")).filter((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .some((l) => /(body:\s*|\.\.\.)req\.body/.test(l) && !l.trim().startsWith("//"))
    );
    expect(bad).toEqual([]);
  });
});
