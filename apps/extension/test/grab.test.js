import assert from "node:assert/strict";
import test from "node:test";

import { MAX_CHARS, grabPageText, pickContainer, pickText } from "../grab.js";

test("pickText prefers the selection", () => {
  assert.equal(pickText("the chosen passage", "the whole article", "a container", "the whole body"), "the chosen passage");
});

test("pickText falls back to the article, then the container, then the body", () => {
  assert.equal(pickText("", "the whole article", "a container", "the whole body"), "the whole article");
  assert.equal(pickText("", "", "a container", "the whole body"), "a container");
  assert.equal(pickText("  \n ", "\t", " ", "the whole body"), "the whole body");
  assert.equal(pickText(undefined, null, undefined, "the whole body"), "the whole body");
  assert.equal(pickText("", "", "", ""), "");
});

test("pickText keeps paragraph breaks and collapses the whitespace around them", () => {
  // A blank line stays a blank line, a line break stays a line break; runs of spaces and tabs
  // become one space and never survive next to a line break.
  assert.equal(pickText("  第一章\n\n  夜色\t很深。\r\n He   left.  ", "", "", ""), "第一章\n\n夜色 很深。\nHe left.");
  assert.equal(pickText("one\n\n\n\n  \n two", "", "", ""), "one\n\ntwo");
  assert.equal(pickText("one \t \n two", "", "", ""), "one\ntwo");
  assert.equal(pickText("one\r\n\r\ntwo\rthree", "", "", ""), "one\n\ntwo\nthree");
  assert.equal(pickText("a\u00a0\u3000 b", "", "", ""), "a b");
  assert.equal(pickText("\n\n lead and trail \n\n", "", "", ""), "lead and trail");
  // Whitespace alone is still nothing: the next source is used.
  assert.equal(pickText(" \n\n\t ", "the article", "", ""), "the article");
});

/** What `pickText` does to whitespace, spelled out independently for the comparisons below. */
function normalize(text) {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .replace(/\n{2,}/g, "\n\n")
    .trim();
}

test("pickText truncates at 2000 characters", () => {
  assert.equal(MAX_CHARS, 2000);
  assert.equal(pickText("x".repeat(2000), "", "", ""), "x".repeat(2000));
  assert.equal(pickText("x".repeat(2001), "", "", "").length, 2000);
  assert.equal(pickText("", "word ".repeat(1000), "", "").length, 2000);
  assert.equal(pickText("", "", "word ".repeat(1000), "").length, 2000);
  // An emoji straddling the cut is dropped whole rather than split into a lone surrogate.
  assert.equal(pickText("x".repeat(1999) + "😀", "", "", ""), "x".repeat(1999));
});

test("pickText cuts at the limit argument; 2000 is only the default", () => {
  const long = "字".repeat(60_000);
  assert.equal(pickText(long, "", "", "").length, 2000);
  assert.equal(pickText(long, "", "", "", undefined).length, 2000);
  assert.equal(pickText(long, "", "", "", MAX_CHARS).length, 2000);
  assert.equal(pickText(long, "", "", "", 50_000), "字".repeat(50_000));
  assert.equal(pickText("", long, "", "", 50_000).length, 50_000);
  assert.equal(pickText("", "", long, "", 50_000).length, 50_000);
  assert.equal(pickText("", "", "", long, 50_000).length, 50_000);
  // Shorter than the limit: untouched. Exactly the limit: untouched.
  assert.equal(pickText("x".repeat(2001), "", "", "", 50_000), "x".repeat(2001));
  assert.equal(pickText("x".repeat(10), "", "", "", 10), "x".repeat(10));
  assert.equal(pickText("x".repeat(11), "", "", "", 10), "x".repeat(10));
  // The limit counts collapsed text, and still picks by priority before cutting.
  assert.equal(pickText("  a \n\n b   c  ", "", "", "", 4), "a\n\nb");
  assert.equal(pickText("", "article text", "container", "body", 7), "article");
  // The surrogate-pair rule follows the limit.
  assert.equal(pickText("x".repeat(49_999) + "😀", "", "", "", 50_000), "x".repeat(49_999));
  assert.equal(pickText("x".repeat(49_998) + "😀", "", "", "", 50_000), "x".repeat(49_998) + "😀");
  assert.equal(pickText("ab😀", "", "", "", 3), "ab");
});

// A div-based novel page: ~90 characters of navigation links, then the chapter.
const NAV = "首頁 書庫 排行榜 全本 玄幻 武俠 都市 歷史 科幻 書架 登入 註冊 ".repeat(2);
const CHAPTER = "第一章 夜色很深。" + "他推開門，走進了雨裡。".repeat(120);

test("pickContainer: a nav-heavy wrapper loses to the clean container inside it", () => {
  const wrapper = { text: NAV + CHAPTER, linkText: NAV };
  const content = { text: CHAPTER, linkText: "" };
  assert.equal(pickContainer([wrapper, content]), CHAPTER);
  assert.equal(pickContainer([content, wrapper]), CHAPTER);
  // Alone, the wrapper is still better than nothing.
  assert.equal(pickContainer([wrapper]), NAV + CHAPTER);
});

test("pickContainer: an all-links block scores ≤ 0 and is skipped", () => {
  const links = "連結".repeat(150);
  assert.equal(pickContainer([{ text: links, linkText: links }]), "");
  // Exactly 0 does not count either: 300 − 10 × 30.
  assert.equal(pickContainer([{ text: "x".repeat(300), linkText: "y".repeat(30) }]), "");
  assert.equal(pickContainer([{ text: "x".repeat(300), linkText: "y".repeat(29) }]), "x".repeat(300));
  // A big link list never beats a modest block of prose.
  const prose = "字".repeat(400);
  assert.equal(pickContainer([{ text: links.repeat(10), linkText: links.repeat(10) }, { text: prose, linkText: "" }]), prose);
});

test("pickContainer: candidates under 200 characters are ignored", () => {
  assert.equal(pickContainer([{ text: "x".repeat(199), linkText: "" }]), "");
  assert.equal(pickContainer([{ text: "x".repeat(200), linkText: "" }]), "x".repeat(200));
  // Even when the short one would otherwise win the near-tie as the smaller candidate.
  assert.equal(
    pickContainer([{ text: "x".repeat(210), linkText: "" }, { text: "y".repeat(199), linkText: "" }]),
    "x".repeat(210),
  );
});

test("pickContainer: empty input → empty string", () => {
  assert.equal(pickContainer([]), "");
  assert.equal(pickContainer([{ text: "", linkText: "" }]), "");
});

test("pickContainer: on a near-tie the smaller candidate wins", () => {
  const inner = "字".repeat(1000);
  const outer = "頁首雜訊 ".repeat(20) + inner; // 1100 chars, no links: the best raw score
  assert.equal(pickContainer([{ text: outer, linkText: "" }, { text: inner, linkText: "" }]), inner);
  assert.equal(pickContainer([{ text: inner, linkText: "" }, { text: outer, linkText: "" }]), inner);
  // The tie window is 20% of the best score: 800 of 1000 is in, 799 is out.
  const best = { text: "a".repeat(1000), linkText: "" };
  assert.equal(pickContainer([best, { text: "b".repeat(800), linkText: "" }]), "b".repeat(800));
  assert.equal(pickContainer([best, { text: "b".repeat(799), linkText: "" }]), "a".repeat(1000));
  // "Smaller" is about the text, not the score: a bigger block with links can score lower.
  const linked = { text: "c".repeat(1100), linkText: "d".repeat(20) }; // score 900
  assert.equal(pickContainer([best, linked]), "a".repeat(1000));
});

/**
 * Run `grabPageText` the way chrome.scripting does — from its source text, outside this
 * module's scope — against a hand-made stand-in for the page. Proves it is self-contained.
 */
function runInjected({ selection = "", articles = [], containers = [], body = "" }, ...args) {
  const elements = {
    article: articles.map((innerText) => ({ innerText })),
    // A container is `{ text, links }`: its own text and the text of each <a> inside it.
    "div, section, main, td": containers.map(({ text, links = [] }) => ({
      innerText: text,
      querySelectorAll: (selector) => (selector === "a" ? links.map((innerText) => ({ innerText })) : []),
    })),
  };
  const page = {
    window: { getSelection: () => ({ toString: () => selection }) },
    document: {
      querySelectorAll: (selector) => elements[selector] ?? [],
      body: { innerText: body },
    },
  };
  // `args` arrive the way `executeScript({ func, args })` delivers them: as JSON-serializable values.
  const injected = new Function("window", "document", `return (${grabPageText.toString()})(...${JSON.stringify(args)});`);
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
    // No <article>: the best container beats the body, and the nav-heavy wrapper.
    {
      selection: "",
      articles: [],
      containers: [
        { text: NAV + CHAPTER, links: NAV.trim().split(" ") },
        { text: NAV, links: NAV.trim().split(" ") },
        { text: CHAPTER },
        { text: "版權所有" },
      ],
      body: NAV + CHAPTER + "版權所有",
    },
    // The selection and the article still come first.
    { selection: "picked", articles: [], containers: [{ text: CHAPTER }], body: "a body" },
    { selection: "", articles: ["an article"], containers: [{ text: CHAPTER }], body: "a body" },
    // Nothing qualifies (too short; all links): the body it is.
    {
      selection: "",
      articles: [],
      containers: [{ text: "short" }, { text: "連結".repeat(150), links: ["連結".repeat(150)] }],
      body: "  the   body\n",
    },
    // A near-tie goes to the smaller container.
    {
      selection: "",
      articles: [],
      containers: [{ text: "雜訊 ".repeat(30) + "字".repeat(1000) }, { text: "字".repeat(1000) }],
      body: "a body",
    },
  ];
  for (const page of cases) {
    const longest = page.articles.reduce((a, b) => (b.length > a.length ? b : a), "");
    const candidates = (page.containers ?? []).map(({ text, links = [] }) => ({ text, linkText: links.join("") }));
    assert.equal(runInjected(page), pickText(page.selection, longest, pickContainer(candidates), page.body));
  }
  assert.equal(runInjected(cases[1]).length, 2000);
  // Spot checks, so the comparison above cannot pass by both sides being wrong together.
  assert.equal(runInjected(cases[5]), normalize(CHAPTER).slice(0, 2000));
  assert.equal(runInjected(cases[0]), "picked\ntext");
  assert.equal(runInjected(cases[6]), "picked");
  assert.equal(runInjected(cases[7]), "an article");
  assert.equal(runInjected(cases[8]), "the body");
  assert.equal(runInjected(cases[9]), "字".repeat(1000));
});

test("the injected grabPageText takes its limit as an argument and agrees with pickText", () => {
  const novel = "第一章\n\n" + "他推開門，走進了雨裡。\n".repeat(6000); // ~72 000 characters
  const pages = [
    { selection: novel },
    { articles: ["short", novel], body: "a body" },
    { containers: [{ text: NAV + novel, links: NAV.trim().split(" ") }, { text: novel }], body: NAV + novel },
    { body: novel },
    { body: "x".repeat(49_999) + "😀" },
    { selection: " picked \n text ", articles: [novel] },
  ];
  for (const page of pages) {
    const longest = (page.articles ?? []).reduce((a, b) => (b.length > a.length ? b : a), "");
    const candidates = (page.containers ?? []).map(({ text, links = [] }) => ({ text, linkText: links.join("") }));
    const container = pickContainer(candidates);
    for (const limit of [50_000, 2000, 300]) {
      assert.equal(runInjected(page, limit), pickText(page.selection ?? "", longest, container, page.body ?? "", limit));
    }
    // No argument (and an explicit undefined): the 2000 default.
    assert.equal(runInjected(page), pickText(page.selection ?? "", longest, container, page.body ?? ""));
    assert.ok(runInjected(page).length <= 2000);
  }
  // Spot checks, so the comparison above cannot pass by both sides being wrong together.
  const clean = normalize(novel);
  assert.ok(clean.length > 50_000);
  assert.ok(clean.startsWith("第一章\n\n他推開門，走進了雨裡。\n他推開門"));
  assert.equal(runInjected(pages[0], 50_000), clean.slice(0, 50_000));
  assert.equal(runInjected(pages[3], 50_000).length, 50_000);
  assert.equal(runInjected(pages[3], 100_000), clean);
  assert.equal(runInjected(pages[3]).length, 2000);
  assert.equal(runInjected(pages[4], 50_000), "x".repeat(49_999));
  assert.equal(runInjected(pages[5], 50_000), "picked\ntext");
});

test("the injected grabPageText source names nothing outside its own body", () => {
  const source = grabPageText.toString();
  assert.match(source, /^function grabPageText\(limit = 2000\) \{/);
  // Its limit is the parameter: the module-level constants would not exist in the page.
  assert.equal(/\bMAX_CHARS\b|\bMIN_CONTAINER_CHARS\b|\btruncate\(|\btidy\(|\bpickText\(|\bpickContainer\(/.test(source), false);
});

test("the injected grabPageText reads a container's textContent when innerText is missing", () => {
  const page = {
    window: {},
    document: {
      querySelectorAll: (selector) =>
        selector === "div, section, main, td"
          ? [{ textContent: CHAPTER, querySelectorAll: () => [{ textContent: "下一章" }] }]
          : [],
      body: null,
    },
  };
  const injected = new Function("window", "document", `return (${grabPageText.toString()})();`);
  assert.equal(injected(page.window, page.document), pickText("", "", CHAPTER, ""));
});

test("the injected grabPageText keeps paragraph breaks, the same way pickText does", () => {
  const chapter = "第一章  夜\r\n\r\n\r\n  他推開門，\t走進了雨裡。 \n她在橋下等。\n\n\n\n「來了？」  ";
  const expected = "第一章 夜\n\n他推開門， 走進了雨裡。\n她在橋下等。\n\n「來了？」";
  assert.equal(pickText(chapter, "", "", ""), expected);
  for (const page of [{ selection: chapter }, { articles: [chapter] }, { containers: [{ text: chapter.repeat(8) }] }, { body: chapter }]) {
    const source = page.containers ? chapter.repeat(8) : chapter;
    assert.equal(runInjected(page, 50_000), normalize(source));
  }
  assert.equal(runInjected({ body: chapter }, 50_000), expected);
  // The cut counts the normalized text, and never leaves half a surrogate pair.
  assert.equal(runInjected({ body: "ab\n\n\n😀" }, 5), "ab\n\n");
  assert.equal(runInjected({ body: "ab\n\n\n😀" }, 6), "ab\n\n😀");
});
