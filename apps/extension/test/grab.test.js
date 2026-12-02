import assert from "node:assert/strict";
import test from "node:test";

import { MAX_CHARS, grabPageText, pickText } from "../grab.js";

test("pickText prefers the selection", () => {
  assert.equal(pickText("the chosen passage", "the whole article", "the whole body"), "the chosen passage");
});

test("pickText falls back to the article, then to the body", () => {
  assert.equal(pickText("", "the whole article", "the whole body"), "the whole article");
  assert.equal(pickText("  \n ", "\t", "the whole body"), "the whole body");
  assert.equal(pickText(undefined, null, "the whole body"), "the whole body");
  assert.equal(pickText("", "", ""), "");
});

test("pickText collapses whitespace", () => {
  assert.equal(pickText("  第一章\n\n  夜色\t很深。\r\n He   left.  ", "", ""), "第一章 夜色 很深。 He left.");
});

test("pickText truncates at 2000 characters", () => {
  assert.equal(MAX_CHARS, 2000);
  assert.equal(pickText("x".repeat(2000), "", ""), "x".repeat(2000));
  assert.equal(pickText("x".repeat(2001), "", "").length, 2000);
  assert.equal(pickText("", "word ".repeat(1000), "").length, 2000);
  // An emoji straddling the cut is dropped whole rather than split into a lone surrogate.
  assert.equal(pickText("x".repeat(1999) + "😀", "", ""), "x".repeat(1999));
});

/**
 * Run `grabPageText` the way chrome.scripting does — from its source text, outside this
 * module's scope — against a hand-made stand-in for the page. Proves it is self-contained.
 */
function runInjected({ selection = "", articles = [], body = "" }) {
  const page = {
    window: { getSelection: () => ({ toString: () => selection }) },
    document: {
      querySelectorAll: (selector) => (selector === "article" ? articles.map((innerText) => ({ innerText })) : []),
      body: { innerText: body },
    },
  };
  const injected = new Function("window", "document", `return (${grabPageText.toString()})();`);
  return injected(page.window, page.document);
}

test("the injected grabPageText is self-contained and agrees with pickText", () => {
  const long = "long  article\n" + "字".repeat(2500);
  const cases = [
    { selection: " picked \n text ", articles: ["an article"], body: "a body" },
    { selection: "", articles: ["short", long], body: "a body" },
    { selection: " ", articles: [], body: "  only   the body\n" },
    { selection: "", articles: [""], body: "x".repeat(1999) + "😀" },
    { selection: "", articles: [], body: "" },
  ];
  for (const page of cases) {
    const longest = page.articles.reduce((a, b) => (b.length > a.length ? b : a), "");
    assert.equal(runInjected(page), pickText(page.selection, longest, page.body));
  }
  assert.equal(runInjected(cases[1]).length, 2000);
});
