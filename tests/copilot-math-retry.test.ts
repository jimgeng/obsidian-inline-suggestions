import assert from "node:assert/strict";
import { describe, it } from "mocha";
import { mathRetryInsertion, projectMathCloser } from "../src/copilot/math-retry";
import { positionAt } from "../src/copilot/range-conversion";

describe("Copilot math-only retry", () => {
  it("recognizes same-line inline and display math and standalone display openers", () => {
    for (const [prefix, closer] of [
      ["Energy $E = ", "$"],
      ["Energy $$E = ", "$$"],
      ["before\n$$\na + b\nc = ", "$$"],
      ["$$\na\n$$\n\n```md\n$\n```\nnow $y = ", "$"],
      ["---\ntitle: Test\n---\n<!-- Example -->\nEnergy $E = ", "$"],
    ]) {
      const context = { prefix: prefix!, suffix: `\t ${closer} \t\nKeep $later$` };
      assert.deepEqual(projectMathCloser(context), {
        closer, projected: { prefix, suffix: "\t  \t\nKeep $later$" },
      });
    }
  });

  it("retries a later equation after a multiline display closes on its last content line", () => {
    for (const lastLine of ["Y = x$$", "}_{\\text{movies}}$$\t "]) {
      const prefix = `$$\n${lastLine}\n### Example\n$$ f(z)`;
      assert.deepEqual(projectMathCloser({ prefix, suffix: " $$\nKeep this" }), {
        closer: "$$", projected: { prefix, suffix: " \nKeep this" },
      });
    }
  });

  it("does not recover from unsafe or ambiguous attached display closers", () => {
    for (const earlier of [
      "$$\nY = x\\$$", "$$\nY = x$$$", "$$\n$x + y$$", "$$\nx$$ + y$$",
      "$$\nY = x$$ and prose", "$$\nY = x $$", "$$\n    Y = x$$", "$$\n`x`$$",
      "$$\n```md\nx$$\n```", "$$\n<!--\nx$$\n-->", "<!--\n$$\n-->\nx$$",
      "---\n$$\nx$$\n---", "$$\n$x\ny$$\n$$",
    ]) {
      assert.equal(projectMathCloser({ prefix: `${earlier}\n### Example\n$$ f(z)`, suffix: " $$" }), null, earlier);
    }
  });

  it("does not let comments or frontmatter create phantom displays or fences", () => {
    for (const prefix of [
      "$$\nx$$\n\n<!--\n$$\n-->\n\nnot math",
      "<!--\n```\n-->\n\n```\n$$\nx$$\n$$ f(z)",
      "---\nnote: |\n  ```\n---\n\n```\n$$\nx$$\n$$ f(z)",
      "<!--\n```\n-->\n$$\nx$$\nprose <!-- mixed -->",
    ]) {
      assert.equal(projectMathCloser({ prefix, suffix: " $$" }), null, prefix);
    }
    const prefix = "```\n<!--\n```\n$$\nx$$\n$$ f(z)";
    // An unmatched comment marker inside a closed fence must not hide math.
    assert.notEqual(projectMathCloser({ prefix, suffix: " $$" }), null);
  });

  it("does not treat ordinary text or ambiguous math/code as an equation", () => {
    for (const [prefix, suffix] of [
      ["text ", "$"], ["text $x", "$ and prose"], ["text $x", "\n$"],
      ["price $5 to ", "$"], ["price $.50 and ", "$"], ["price $ -5 to ", "$"], ["price $−5 to ", "$"],
      ["text \\$x", "$"], ["text $x\\", "$"], ["text $", "$"], ["text $$x", "$$$"],
      ["text $$$x", "$$"], ["text $$x", "$"], ["text $x and $y", "$"],
      ["$$ f(x) = \\sum_{i=", "} $$"],
      ["`text $x", "$"], ["`before\ntext $x", "$"], ["```md\ntext $x", "$"], ["~~~\ntext $x", "$"],
      [">```md\n> text $x", "$"], ["    $code", "$"], ["-     $code", "$"], ["~~~ $code", "$"],
      ["---\ntitle: $x", "$"], ["<!--\ntext $x", "$"],
      ["$$\nx\n$$\ntext ", "$$"], ["$$ x\n$$\nnot math ", "$$"], ["$$\n$x\ny ", "$$"],
      ["a".repeat(8_000) + " $x", "$"], ["$x", "$" + " ".repeat(2_000)],
    ]) {
      assert.equal(projectMathCloser({ prefix: prefix!, suffix: suffix! }), null, `${prefix?.slice(-30)}|${suffix?.slice(0, 15)}`);
    }
  });

  it("strips a matching generated closer and prose, but preserves escaped dollars inside the insertion", () => {
    const context = { prefix: "Energy $E = ", suffix: " $   \nMore" };
    const retry = projectMathCloser(context)!;
    const cursor = positionAt(context.prefix, context.prefix.length);
    const item = (insertText: string) => ({ insertText, range: { start: { line: 0, character: 8 }, end: cursor } });
    assert.equal(mathRetryInsertion(context, retry, item("E = mc^2$ where…\nMore prose")), "mc^2");
    assert.equal(mathRetryInsertion(context, retry, item("E = \\text{\\$} + x$ where…")), "\\text{\\$} + x");
    for (const insertText of ["different prefix", "E = $ prose", "E = y$$ before $", "E = y\nz$", "E = y\\", "E = y`$"]) {
      assert.equal(mathRetryInsertion(context, retry, item(insertText)), null, insertText);
    }
  });

  it("does not accept a projected range that consumes unchanged suffix text or splits UTF-16", () => {
    const context = { prefix: "$$😀 = ", suffix: " $$ \nLater" };
    const retry = projectMathCloser(context)!;
    const cursor = positionAt(context.prefix, context.prefix.length);
    const item = (insertText: string, start = cursor, end = cursor) => ({ insertText, range: { start, end } });
    assert.equal(mathRetryInsertion(context, retry, item("x$$ + prose")), "x");
    assert.equal(mathRetryInsertion(context, retry, item("x+y")), "x+y");
    assert.equal(mathRetryInsertion(context, retry, item("x$y$$")), null);
    assert.equal(mathRetryInsertion(context, retry, item("x ", cursor, { ...cursor, character: cursor.character + 1 })), null);
    assert.equal(mathRetryInsertion(context, retry, item("x", { line: 0, character: 3 })), null);
    assert.equal(mathRetryInsertion(context, retry, item("x", { line: 1, character: 0 })), null);
  });
});
