import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

import { MockProvider } from "../../../packages/providers/src/index.ts";
import {
  LAZY_CHARS_PER_SCENE,
  LAZY_CHARS_PER_SCENE_RANGE,
  LAZY_MAX_SCENES,
  LAZY_PROMPT_OVERHEAD,
  LAZY_SHOT_SUFFIX,
  chunkText,
  cleanText,
  lazySplit,
} from "../src/lazy-split.ts";
import { createServer } from "../src/server.ts";
import type { ServerOptions } from "../src/server.ts";
import type { FfmpegRunner } from "../src/stitch.ts";

/** A sentence of exactly `length` characters: `char` repeated, then a full stop. */
function sentence(char: string, length: number): string {
  return char.repeat(length - 1) + "。";
}

/** A lone half of a surrogate pair: what a cut in the wrong place leaves behind. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** `text` without any white space: what must survive chunking unchanged and in order. */
function squeezed(text: string): string {
  return text.replace(/\s+/g, "");
}

// ---- The chunker -----------------------------------------------------------------------------------

test("the defaults: 24 scenes at most, about 240 characters of text per 5-second clip", () => {
  assert.equal(LAZY_MAX_SCENES, 24);
  assert.equal(LAZY_CHARS_PER_SCENE, 240);
  // Brief 022: the ceiling is the longest prompt in Higgsfield's published model docs, so a value read
  // from a model's own metadata is accepted. The default did not move.
  assert.deepEqual(LAZY_CHARS_PER_SCENE_RANGE, { min: 40, max: 52000 });
});

test("chunkText: paragraphs are packed whole while they fit, and a chunk ends at the paragraph break", () => {
  const [a, b, c] = [sentence("甲", 100), sentence("乙", 100), sentence("丙", 100)];
  // a + b is 201 characters with the line break between them; c would make it 302.
  assert.deepEqual(chunkText(`${a}\n\n${b}\n\n${c}`, 240), [`${a}\n${b}`, c]);
  // Any run of blank lines is one break, and Windows line ends are line ends.
  assert.deepEqual(chunkText(`${a}\r\n\r\n\r\n${b}\n \n\n${c}\n`, 240), [`${a}\n${b}`, c]);
  // A short text is one chunk; its line breaks stay.
  assert.deepEqual(chunkText("夜色很深。\n\n他推開門，走進了雨裡。", 240), ["夜色很深。\n他推開門，走進了雨裡。"]);
});

test("chunkText: a paragraph longer than the limit is cut between sentences, never inside one", () => {
  const parts = ["一", "二", "三", "四", "五", "六"].map((char) => sentence(char, 50));
  // 300 characters in one paragraph, 120 a chunk: two sentences each, none cut.
  assert.deepEqual(chunkText(parts.join(""), 120), [parts[0] + parts[1], parts[2] + parts[3], parts[4] + parts[5]]);

  // ！ and ？ end a sentence like 。 does, and the closing quote behind the mark belongs to it.
  const said = "「" + "問".repeat(40) + "？」";
  const shouted = "「" + "喊".repeat(40) + "！」";
  const told = "他" + "說".repeat(40) + "。";
  assert.deepEqual(chunkText(said + shouted + told, 90), [said + shouted, told]);

  // A line break is a boundary as well: verse, or a page that ends its lines without a mark.
  const lines = ["春".repeat(30), "夏".repeat(30), "秋".repeat(30), "冬".repeat(30)];
  assert.deepEqual(chunkText(lines.join("\n"), 70), [`${lines[0]}\n${lines[1]}`, `${lines[2]}\n${lines[3]}`]);

  // The same rules in Latin script: a full stop ends a sentence before a space, not inside 3.14.
  const english = "The value was 3.14 at dawn. She waited! Nobody came? He left.";
  assert.deepEqual(chunkText(english, 40), ["The value was 3.14 at dawn. She waited!", "Nobody came? He left."]);
});

test("chunkText: only a sentence that is longer than the limit is cut — at the limit, after a comma when there is one, never through a surrogate pair", () => {
  // No boundary at all: the hard limit.
  assert.deepEqual(chunkText("字".repeat(500), 240).map((chunk) => chunk.length), [240, 240, 20]);

  // A comma in the second half of the room is a better place than the limit itself.
  const clause = "甲".repeat(200) + "，";
  const tail = "乙".repeat(200) + "。";
  assert.deepEqual(chunkText(clause + tail, 240), [clause, tail]);

  // 😀 is two UTF-16 units: an odd limit must not leave half of one behind.
  const emoji = chunkText("😀".repeat(200), 241);
  assert.deepEqual(emoji.map((chunk) => chunk.length), [240, 160]);
  for (const chunk of emoji) {
    assert.equal(LONE_SURROGATE.test(chunk), false);
  }
});

test("chunkText: a tiny chunk is merged into what follows instead of becoming a scene of its own", () => {
  const parts = ["一", "二", "三", "四"].map((char) => sentence(char, 70));
  const long = parts.join(""); // 280 characters: more than one chunk on its own

  // A heading before a long paragraph: it takes that paragraph's first sentences with it.
  assert.deepEqual(chunkText(`第一章\n\n${long}`, 240), [`第一章\n${parts[0]}${parts[1]}${parts[2]}`, parts[3]]);
  // …and one before a paragraph that fits is simply packed with it.
  assert.deepEqual(chunkText(`第一章\n\n${parts[0]}`, 240), [`第一章\n${parts[0]}`]);
  // Brief 022: a paragraph that is not tiny no longer keeps its paragraph break either — the chunk is filled
  // (50 + 1 + 70 + 70 = 191; the third sentence would make it 261) before the next one opens.
  const opening = sentence("序", 50);
  assert.deepEqual(chunkText(`${opening}\n\n${long}`, 240), [`${opening}\n${parts[0]}${parts[1]}`, parts[2] + parts[3]]);

  // The one exception: the very next sentence does not fit beside it — and a sentence is not cut for it.
  const whole = sentence("長", 239);
  assert.deepEqual(chunkText(`第一章\n\n${whole}`, 240), ["第一章", whole]);
});

test("chunkText: no chunk is over the limit, and nothing of the text is lost or reordered", () => {
  // A chapter of mixed shapes: dialogue lines, long narration, a run-on sentence, a heading.
  const chapter = [
    "第三章　雨夜",
    "「你來了。」",
    "「嗯。」他把傘收起來，雨水順著傘尖滴在石階上，" + "一滴，".repeat(60) + "又一滴。",
    Array.from({ length: 9 }, (_, i) => `這是第${i + 1}句敘述，寫得不長也不短，剛好夠拍一個鏡頭。`).join(""),
    "無".repeat(700),
    "（本章完）",
  ].join("\n\n");
  for (const limit of [40, 97, 240, 1000]) {
    const chunks = chunkText(chapter, limit);
    assert.ok(chunks.length > 0);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= limit, `${chunk.length} > ${limit}`);
      assert.equal(chunk, chunk.trim());
      assert.notEqual(chunk, "");
    }
    assert.equal(squeezed(chunks.join("")), squeezed(cleanText(chapter)), `limit ${limit}`);
  }
});

// ---- Brief 022: scenes are filled to the cap ---------------------------------------------------------

test("brief 022, chunkText fills a chunk before the next one opens: a paragraph break does not close one that has room for the next sentence", () => {
  const lead = sentence("甲", 130);
  const [s1, s2, s3] = [sentence("乙", 100), sentence("丙", 100), sentence("丁", 60)];
  // Before: [130], [100 + 100], [60] — the second paragraph did not fit whole, so the first chunk closed at
  // 130 of 240 and the paragraph's last sentence was left a scene of its own. Now the first chunk takes the
  // sentence it has room for (130 + 1 + 100 = 231) and the short tail joins the sentence before it.
  assert.deepEqual(chunkText(`${lead}\n\n${s1}${s2}${s3}`, 240), [`${lead}\n${s1}`, s2 + s3]);
  // A short paragraph between two long ones is no scene of its own when it fits the one before it.
  const [before, between, after] = [sentence("前", 150), sentence("中", 60), sentence("後", 200)];
  assert.deepEqual(chunkText(`${before}\n\n${between}${after}`, 240), [`${before}\n${between}`, after]);
  // A closing line joins the last scene when it fits — and stays one of its own only when it does not:
  // the limit is a hard one, and a sentence is not cut to make room.
  assert.deepEqual(chunkText(`${sentence("文", 200)}\n\n（本章完）`, 240), [`${sentence("文", 200)}\n（本章完）`]);
  assert.deepEqual(chunkText(`${sentence("文", 238)}\n\n（本章完）`, 240), [sentence("文", 238), "（本章完）"]);
  // Every chunk but the last is full: the sentence after it would not have fitted.
  const story = Array.from({ length: 40 }, (_, i) => sentence("句", 20 + (i * 7) % 60)).join("");
  for (const limit of [120, 240, 613, 1000]) {
    const chunks = chunkText(story, limit);
    let at = 0;
    for (const [index, chunk] of chunks.entries()) {
      at += chunk.length;
      if (index < chunks.length - 1) {
        const next = story.slice(at).match(/^[^。]*。/)?.[0] ?? "";
        assert.ok(chunk.length + next.length > limit, `limit ${limit}, chunk ${index}: ${chunk.length} + ${next.length} would have fitted`);
      }
    }
    assert.equal(chunks.join(""), story, `limit ${limit}`);
  }
});

test("brief 022, a larger cap makes fewer, fuller scenes of the same text — and a short text is not padded out", () => {
  // A chapter of 60 paragraphs, three sentences each: about 12 000 characters.
  const chapter = Array.from({ length: 60 }, (_, i) => `第${i + 1}段。` + sentence("敘", 90) + sentence("述", 100)).join("\n\n");
  const narrow = chunkText(chapter, 240);
  const wide = chunkText(chapter, 2000);
  const widest = chunkText(chapter, 10_000 - LAZY_PROMPT_OVERHEAD);
  assert.ok(narrow.length > 40, String(narrow.length));
  assert.ok(wide.length < narrow.length / 5, `${wide.length} of ${narrow.length}`);
  assert.equal(widest.length, 2);
  // Fuller: every scene but the last holds at least nine tenths of what it may (a sentence here is 100 characters at most).
  for (const chunk of wide.slice(0, -1)) {
    assert.ok(chunk.length > 1800 && chunk.length <= 2000, String(chunk.length));
  }
  assert.ok(widest[0].length > 9700 && widest[0].length <= 10_000 - LAZY_PROMPT_OVERHEAD, String(widest[0].length));
  // Nothing is lost on the way, whatever the cap.
  for (const chunks of [narrow, wide, widest]) {
    assert.equal(squeezed(chunks.join("")), squeezed(chapter));
  }
  // The count follows the text: with the default cap this chapter is cut off at 24 scenes, with a wide one it
  // is a plan of 6 — and a text that fits one scene is one scene, never padded to a count.
  assert.equal(lazySplit(chapter).scenes.length, 24);
  assert.equal(lazySplit(chapter, { charsPerScene: 2000 }).scenes.length, wide.length);
  assert.equal(wide.length, 6);
  assert.equal(lazySplit("夜色很深。\n\n他推開門，走進了雨裡。", { charsPerScene: 2000, maxScenes: 21 }).scenes.length, 1);
  assert.equal(lazySplit(chapter, { charsPerScene: 52000 }).scenes.length, 1);
});

test("brief 022, the prompt stays within the limit it was sized for: the chunk, a blank line and the shot description", () => {
  assert.equal(LAZY_PROMPT_OVERHEAD, "\n\n".length + LAZY_SHOT_SUFFIX.length);
  const text = sentence("長", 50).repeat(600); // 30 000 characters
  for (const promptMax of [800, 2000, 10_000, 25_000]) {
    const plan = lazySplit(text, { charsPerScene: promptMax - LAZY_PROMPT_OVERHEAD });
    for (const scene of plan.scenes) {
      assert.ok(scene.prompt.length <= promptMax, `${scene.prompt.length} > ${promptMax}`);
      assert.ok(scene.prompt.endsWith(`\n\n${LAZY_SHOT_SUFFIX}`));
    }
    // …and close to it: a full scene is within one sentence of the limit.
    assert.ok(plan.scenes[0].prompt.length > promptMax - 50, `${plan.scenes[0].prompt.length} of ${promptMax}`);
  }
  // Sized by the shot description alone, a full prompt would be two characters over.
  const over = lazySplit("字".repeat(5000), { charsPerScene: 2000 - LAZY_SHOT_SUFFIX.length });
  assert.equal(over.scenes[0].prompt.length, 2002);
});

test("lazySplit: at most 24 scenes whatever is asked for; the text after the last one is left out", () => {
  // 100 paragraphs of 200 characters: no two fit one chunk, so uncapped that is 100 chunks.
  const paragraphs = Array.from({ length: 100 }, (_, i) => `第${String(i).padStart(3, "0")}段` + sentence("文", 195));
  const text = paragraphs.join("\n\n");
  assert.equal(chunkText(text, 240).length, 100);

  const plan = lazySplit(text);
  assert.equal(plan.scenes.length, 24);
  // The first 24, in order — not a sample.
  assert.deepEqual(plan.scenes.map((scene) => scene.prompt.slice(0, 200)), paragraphs.slice(0, 24));

  assert.equal(lazySplit(text, { maxScenes: 5 }).scenes.length, 5);
  assert.equal(lazySplit(text, { maxScenes: 24 }).scenes.length, 24);
  for (const asked of [25, 100, 1_000_000, Number.POSITIVE_INFINITY, Number.NaN]) {
    assert.equal(lazySplit(text, { maxScenes: asked }).scenes.length, 24, String(asked));
  }
  // A text that needs fewer scenes gets fewer.
  assert.equal(lazySplit(paragraphs.slice(0, 3).join("\n\n")).scenes.length, 3);
});

test("lazySplit: each prompt is the chunk as written plus the fixed shot description — same language, nothing rewritten", () => {
  const text = "夜色很深。他推開門，走進了雨裡。\n\n她在橋下等著，手裡提著一盞燈。";
  const plan = lazySplit(text);
  assert.deepEqual(plan, {
    style: "",
    scenes: [{ title: "夜色很深。他推開門，走進了雨裡。", prompt: `夜色很深。他推開門，走進了雨裡。\n她在橋下等著，手裡提著一盞燈。\n\n${LAZY_SHOT_SUFFIX}` }],
  });
  // The suffix describes a 5-second shot — camera, light — and keeps text out of the frame.
  assert.match(LAZY_SHOT_SUFFIX, /5-second shot/);
  assert.match(LAZY_SHOT_SUFFIX, /camera/);
  assert.match(LAZY_SHOT_SUFFIX, /lighting/);
  assert.match(LAZY_SHOT_SUFFIX, /No subtitles/);

  // A long first line is cut to a title; the prompt keeps all of it.
  const long = lazySplit("很".repeat(30) + "。");
  assert.equal(long.scenes[0].title, "很".repeat(16) + "…");
  assert.ok(long.scenes[0].prompt.startsWith("很".repeat(30) + "。\n\n"));

  // Mature passages go through as written: no softening, no skipping, no rule added (that is `/split`'s `mature`).
  const explicit = "她解開了衣帶，兩人赤裸地相擁。刀光一閃，鮮血濺在牆上。";
  assert.equal(lazySplit(explicit).scenes[0].prompt, `${explicit}\n\n${LAZY_SHOT_SUFFIX}`);

  // charsPerScene is held to its range even when the function is called directly.
  assert.equal(lazySplit("字".repeat(100), { charsPerScene: 1 }).scenes[0].prompt.indexOf("\n\n"), LAZY_CHARS_PER_SCENE_RANGE.min);
  assert.equal(lazySplit("字".repeat(100), { charsPerScene: Number.NaN }).scenes.length, 1);
});

test("cleanText: what HTML left in the text is stripped — tags, scripts, styles, comments, character references", () => {
  const html =
    '<div class="chapter"><h1>第一章</h1><p>　　第一段&nbsp;文字。</p><p>第二段 &amp; 更多<br>換行&#x3002;&#12290;</p>' +
    '<script type="text/javascript">var x = "<p>不要</p>"; track();</script><style>p { color: red }</style>' +
    "<p>行<!-- 註解 -->內<span style=\"x\">的</span><b>文字</b>&lt;保留&gt;</p></div>";
  assert.equal(cleanText(html), ["", "", "第一章", "", "第一段 文字。", "", "第二段 & 更多", "換行。。", "", "", "", "行內的文字<保留>", "", ""].join("\n"));
  assert.deepEqual(chunkText(html, 240), ["第一章\n第一段 文字。\n第二段 & 更多\n換行。。\n行內的文字<保留>"]);

  // Text that only looks a little like markup is left alone.
  assert.equal(cleanText("a < b and c > d; AT&T; 1 &lt 2; &unknown;"), "a < b and c > d; AT&T; 1 &lt 2; &unknown;");
  // Zero-width characters, a byte-order mark, control characters and stray spacing go; the words stay.
  assert.equal(cleanText("﻿　　他​說：\u0007「走  吧。」\t \n"), "他說：「走 吧。」\n");
  // An opener that is never closed does not swallow the rest of the text.
  assert.equal(cleanText("前文<script>後文還在"), "前文後文還在");
  assert.equal(cleanText("前文<!-- 後文還在"), "前文<!-- 後文還在");
  // A reference to a character that does not exist is dropped rather than turned into something.
  assert.equal(cleanText("甲&#0;乙&#xD800;丙&#1114112;丁"), "甲乙丙丁");
});

test("a long chapter does not hang: over 50 000 characters of any shape is cut in well under a second", () => {
  const prose = Array.from({ length: 400 }, (_, i) => `第${i}段。` + "他走了很久，雨一直沒有停。".repeat(12)).join("\n\n");
  const shapes: Record<string, string> = {
    prose,
    "no boundary at all": "字".repeat(100_000),
    "nothing but line breaks": "\n".repeat(100_000),
    "one character a line": "字\n".repeat(50_000),
    "one character a paragraph": "字\n\n".repeat(33_000),
    "unclosed tags": "<p ".repeat(33_000),
    "unclosed scripts": "<script>甲".repeat(12_000),
    "unclosed comments": "<!--甲".repeat(20_000),
    "angle brackets": "<".repeat(100_000),
    "ampersands": "&".repeat(50_000) + "&#".repeat(25_000),
    "sentence marks only": "。".repeat(100_000),
    "spaces": " ".repeat(99_999) + "字",
  };
  for (const [name, text] of Object.entries(shapes)) {
    assert.ok(text.length > 50_000, name);
    const started = performance.now();
    const plan = lazySplit(text);
    const uncapped = chunkText(text, LAZY_CHARS_PER_SCENE);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `${name}: ${Math.round(elapsed)} ms`);
    assert.ok(plan.scenes.length <= LAZY_MAX_SCENES, name);
    assert.deepEqual(plan.scenes.map((scene) => scene.prompt), uncapped.slice(0, LAZY_MAX_SCENES).map((chunk) => `${chunk}\n\n${LAZY_SHOT_SUFFIX}`), name);
    for (const chunk of uncapped) {
      assert.ok(chunk.length <= LAZY_CHARS_PER_SCENE, name);
    }
  }
  assert.equal(lazySplit(prose).scenes.length, 24);
  assert.equal(lazySplit(shapes["nothing but line breaks"]).scenes.length, 0);
});

// ---- POST /split-lazy ------------------------------------------------------------------------------

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

async function startServer(t: TestContext, opts: ServerOptions = {}) {
  const logs: string[] = [];
  const seen: string[] = [];
  const server = createServer({ log: (line) => logs.push(line), ...opts });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function post(path: string, body: unknown): Promise<Reply> {
    const res = await fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    seen.push(JSON.stringify([...res.headers]) + text);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: res.headers, text, json };
  }
  return { post, seen, logs, base };
}

const CHAPTER = "夜色很深。他推開門，走進了雨裡。\n\n" + Array.from({ length: 30 }, (_, i) => `第${i + 1}幕。` + sentence("景", 190)).join("\n\n");
const LLM_KEY = "sk-llm-SECRET-9876543210";

test("POST /split-lazy → 200 with a scene plan: no key in the request, and nothing is called — no LLM, no unloader, no other host", async (t) => {
  let llmCalls = 0;
  let unloads = 0;
  const { post, base, logs } = await startServer(t, {
    llmFetch: (async () => {
      llmCalls += 1;
      throw new Error("the lazy path must not call an LLM");
    }) as typeof fetch,
    llmUnload: async () => {
      unloads += 1;
    },
  });
  // Every request this process makes from here on is recorded: the test's own call must be the only one.
  const outgoing = t.mock.method(globalThis, "fetch");

  const res = await post("/split-lazy", { text: CHAPTER });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, lazySplit(CHAPTER));
  assert.equal(res.json.scenes.length, 24);
  // The short opening paragraph and the first 幕 fit one scene together (16 + 1 + 194 characters) — and, since
  // brief 022 fills a scene before the next opens, so does the next paragraph's first sentence (1 + 4 more).
  assert.equal(res.json.scenes[0].prompt, `夜色很深。他推開門，走進了雨裡。\n第1幕。${sentence("景", 190)}\n第2幕。\n\n${LAZY_SHOT_SUFFIX}`);

  assert.equal(llmCalls, 0);
  assert.equal(unloads, 0);
  assert.deepEqual(outgoing.mock.calls.map((call) => String(call.arguments[0])), [`${base}/split-lazy`]);
  assert.deepEqual(logs.map((line) => line.replace(/\d+ms$/, "Nms")), ["POST /split-lazy 200 Nms"]);
});

test("POST /split-lazy answers in exactly the shape of /split: {style, scenes: [{title, prompt}]}", async (t) => {
  const llmPlan = { style: "Muted watercolor look.", scenes: [{ title: "Into the rain", prompt: "A man walks into heavy rain at dusk." }] };
  const { post } = await startServer(t, {
    llmFetch: (async () => Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(llmPlan) } }] })) as typeof fetch,
  });
  const smart = await post("/split", { text: CHAPTER, llm: { apiKey: LLM_KEY, baseUrl: "https://llm.example/v1", model: "test-model" } });
  const lazy = await post("/split-lazy", { text: CHAPTER });
  assert.equal(smart.status, 200);
  assert.equal(lazy.status, 200);

  /** The shape of a value: its type, and for objects and arrays the shape of what is in them. */
  const shape = (value: unknown): unknown =>
    Array.isArray(value)
      ? [...new Set(value.map((entry) => JSON.stringify(shape(entry))))].map((entry) => JSON.parse(entry))
      : value !== null && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shape(entry)]))
        : typeof value;
  assert.deepEqual(shape(smart.json), { style: "string", scenes: [{ title: "string", prompt: "string" }] });
  assert.deepEqual(shape(lazy.json), shape(smart.json));
  // Same order of keys, same content type: a client cannot tell the two apart by form.
  assert.deepEqual(Object.keys(lazy.json), Object.keys(smart.json));
  assert.deepEqual(Object.keys(lazy.json.scenes[0]), Object.keys(smart.json.scenes[0]));
  assert.equal(lazy.headers.get("content-type"), smart.headers.get("content-type"));
  for (const scene of lazy.json.scenes) {
    assert.notEqual(scene.title.trim(), "");
    assert.notEqual(scene.prompt.trim(), "");
  }
});

test("POST /split-lazy: maxScenes and charsPerScene shape the plan; 24 scenes is the ceiling", async (t) => {
  const { post } = await startServer(t);
  assert.equal((await post("/split-lazy", { text: CHAPTER, maxScenes: 3 })).json.scenes.length, 3);
  assert.equal((await post("/split-lazy", { text: CHAPTER, maxScenes: 24 })).json.scenes.length, 24);
  // Asking for more is not an error: the cap holds.
  assert.equal((await post("/split-lazy", { text: CHAPTER, maxScenes: 100 })).json.scenes.length, 24);
  // The longest text the server takes still makes 24 scenes at most.
  const longest = await post("/split-lazy", { text: sentence("長", 100).repeat(1000) });
  assert.equal(longest.status, 200);
  assert.equal(longest.json.scenes.length, 24);

  const wide = await post("/split-lazy", { text: CHAPTER, charsPerScene: 1000 });
  assert.deepEqual(wide.json, lazySplit(CHAPTER, { charsPerScene: 1000 }));
  assert.ok(wide.json.scenes.length < 24);
  const narrow = await post("/split-lazy", { text: sentence("短", 30).repeat(4), charsPerScene: 60 });
  assert.equal(narrow.json.scenes.length, 2);
});

test("POST /split-lazy validates its input → 400: empty or blank text, text with nothing in it, bad numbers", async (t) => {
  const { post } = await startServer(t);
  const cases: [unknown, RegExp][] = [
    [{}, /text/],
    [{ text: "" }, /text/],
    [{ text: "   \n\t\n  " }, /text/],
    [{ text: 42 }, /text/],
    [{ text: ["夜色很深。"] }, /text/],
    [{ text: "x".repeat(100_001) }, /text/],
    // Not blank as a string, but nothing is left once the markup is gone.
    [{ text: "<p>&nbsp;</p><br>​<script>track()</script>" }, /nothing to make a scene from/],
    [{ text: CHAPTER, maxScenes: 0 }, /maxScenes/],
    [{ text: CHAPTER, maxScenes: -3 }, /maxScenes/],
    [{ text: CHAPTER, maxScenes: 2.5 }, /maxScenes/],
    [{ text: CHAPTER, maxScenes: "12" }, /maxScenes/],
    [{ text: CHAPTER, maxScenes: null }, /maxScenes/],
    [{ text: CHAPTER, charsPerScene: 0 }, /charsPerScene/],
    [{ text: CHAPTER, charsPerScene: 39 }, /charsPerScene/],
    [{ text: CHAPTER, charsPerScene: 52001 }, /charsPerScene/],
    [{ text: CHAPTER, charsPerScene: 240.5 }, /charsPerScene/],
    [{ text: CHAPTER, charsPerScene: "240" }, /charsPerScene/],
  ];
  for (const [body, pattern] of cases) {
    const res = await post("/split-lazy", body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.match(res.json.error, pattern);
  }
  assert.equal((await post("/split-lazy", "{not json")).status, 400);
  assert.equal((await post("/split-lazy", "[1, 2]")).status, 400);
  // The limits themselves are fine.
  assert.equal((await post("/split-lazy", { text: "x".repeat(100_000) })).status, 200);
  assert.equal((await post("/split-lazy", { text: CHAPTER, charsPerScene: 40 })).status, 200);
  assert.equal((await post("/split-lazy", { text: CHAPTER, charsPerScene: 2000 })).status, 200);
  // Brief 022: 2000 is no longer the ceiling — what a model's metadata gives is taken, up to 52 000.
  assert.equal((await post("/split-lazy", { text: CHAPTER, charsPerScene: 2001 })).status, 200);
  assert.equal((await post("/split-lazy", { text: CHAPTER, charsPerScene: 52000 })).status, 200);
});

test("POST /split-lazy reads no key: one that is sent along is not used, not answered and not logged", async (t) => {
  let llmCalls = 0;
  const { post, seen, logs } = await startServer(t, {
    llmFetch: (async () => {
      llmCalls += 1;
      throw new Error("the lazy path must not call an LLM");
    }) as typeof fetch,
  });
  const res = await post("/split-lazy", {
    text: CHAPTER,
    apiKey: LLM_KEY,
    llm: { apiKey: LLM_KEY, baseUrl: "https://llm.example/v1", model: "test-model" },
    mature: "adapt",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, lazySplit(CHAPTER));
  assert.equal(llmCalls, 0);
  await post("/split-lazy", JSON.stringify({ text: "", apiKey: LLM_KEY }));
  await post("/split-lazy", JSON.stringify({ text: CHAPTER, apiKey: LLM_KEY }).slice(0, -1)); // malformed, key inside
  for (const text of [...seen, ...logs]) {
    assert.equal(text.includes(LLM_KEY), false);
  }
});

test("/split-lazy is POST-only, and /split is what it was", async (t) => {
  const { base, post } = await startServer(t);
  const res = await fetch(`${base}/split-lazy`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST,OPTIONS");
  await res.arrayBuffer();
  // The LLM route still wants its `llm` object: lazy mode did not make it optional there.
  const smart = await post("/split", { text: CHAPTER });
  assert.equal(smart.status, 400);
  assert.match(smart.json.error, /llm/);
});

/** Stands in for ffmpeg: "stitches" by gluing the listed files together, byte for byte. */
const glue: FfmpegRunner = async (args) => {
  const listPath = args[args.indexOf("-i") + 1];
  const list = await readFile(listPath, "utf8");
  const names = [...list.matchAll(/^file '(.+)'$/gm)].map((match) => match[1]);
  const parts = await Promise.all(names.map((name) => readFile(path.join(path.dirname(listPath), name))));
  await writeFile(args[args.length - 1], Buffer.concat(parts));
};

test("a lazy plan goes through the existing flow unchanged: /split-lazy → /batches → poll → stitch, with no LLM key anywhere", async (t) => {
  const mock = new MockProvider({ pollsToSucceed: 1 });
  const submitted: string[] = [];
  const submit = mock.submit.bind(mock);
  mock.submit = async (request) => {
    submitted.push(request.prompt);
    return submit(request);
  };
  const { post, base } = await startServer(t, { providers: { higgsfield: () => mock }, ffmpeg: glue });
  const get = async (route: string) => {
    const res = await fetch(base + route);
    return { status: res.status, json: (await res.json()) as any };
  };

  const plan = (await post("/split-lazy", { text: CHAPTER, maxScenes: 20 })).json;
  assert.equal(plan.scenes.length, 20);
  // The scenes are handed on as they came: a prompt each, plus the clip length the settings would add.
  const scenes = plan.scenes.map((scene: { prompt: string }) => ({ prompt: scene.prompt, durationSec: 5 }));
  const created = await post("/batches", { provider: "higgsfield", apiKey: "id:secret", model: "mock/t2v", scenes });
  assert.equal(created.status, 201);
  assert.equal(created.json.scenes.length, 20);
  assert.deepEqual(submitted, plan.scenes.map((scene: { prompt: string }) => scene.prompt));

  const polled = await get(`/batches/${created.json.id}`);
  assert.equal(polled.json.status, "done");
  const stitched = await post(`/batches/${created.json.id}/stitch`, "");
  assert.equal(stitched.status, 200);
  assert.equal(stitched.json.scenes, 20);

  // The route's own ceiling is 24, but one batch takes 20: a full-size lazy plan is refused there
  // (the batch contract is not this brief's to change — the popup asks for 20; see the run report).
  const full = (await post("/split-lazy", { text: CHAPTER })).json;
  assert.equal(full.scenes.length, 24);
  const refused = await post("/batches", { provider: "higgsfield", apiKey: "id:secret", model: "mock/t2v", scenes: full.scenes.map((scene: { prompt: string }) => ({ prompt: scene.prompt })) });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /1 to 20 scenes/);
});
