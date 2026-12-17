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

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

// Returns the text of every logger call (from "logger.x(" to its matching bracket).
function loggerCalls(text: string): string[] {
  const calls: string[] = [];
  const start = /\blogger\s*\.\s*\w+\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = start.exec(text))) {
    let depth = 1;
    let i = start.lastIndex;
    while (i < text.length && depth > 0) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      i++;
    }
    calls.push(text.slice(m.index, i));
  }
  return calls;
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

  it("no logger call has req.body anywhere in its arguments", () => {
    const bad = files(join(__dirname, "../../src")).filter((f) =>
      loggerCalls(stripComments(readFileSync(f, "utf8"))).some((call) =>
        // The whole body is refused; picking one named field (req.body.itemId) is allowed.
        /\breq\.body\b(?!\??\.)/.test(
          call.replace(/Object\.keys\(req\.body[^)]*\)/g, "")
        )
      )
    );
    expect(bad).toEqual([]);
  });

  it("the check catches the usual shapes", () => {
    const shapes = [
      "logger.info({ data: req.body }, 'x')",
      "logger.error(req.body)",
      "logger.warn({ ...req.body }, 'x')",
      "logger.debug({ b: req.body }, 'x')",
      "logger.info(\n  { a: 1, data: req.body },\n  'x'\n)",
    ];
    for (const s of shapes) {
      expect(loggerCalls(s).some((c) => /\breq\.body\b(?!\??\.)/.test(c))).toBe(true);
    }
  });
});
