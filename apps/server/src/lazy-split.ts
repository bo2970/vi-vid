/**
 * Lazy mode (brief 016): a scene plan made from the text alone — no LLM, no key, no call to
 * anywhere. The text is cut into chunks, and every chunk becomes a scene prompt as it stands,
 * followed by a fixed description of the shot. A chunk holds as much text as the caller allows
 * (`charsPerScene`) — since brief 022 each one is filled to that before the next opens, so how
 * many scenes a text makes follows from its length, not from a count.
 *
 * Nothing is rewritten and nothing is translated: what the text says, the prompt says. That
 * includes explicit passages — a video provider's own moderation may refuse such a clip.
 *
 * Everything here is synchronous and linear in the length of the text.
 */
import type { Scene, ScenePlan } from "./llm.ts";

/** The most scenes a lazy plan has, whatever is asked for: every scene is a paid clip. */
export const LAZY_MAX_SCENES = 24;
/** Characters of text per scene when the caller picks none: about what a 5-second clip can show of Chinese prose. */
export const LAZY_CHARS_PER_SCENE = 240;
/**
 * What `charsPerScene` may be set to. The ceiling is the longest prompt any model in Higgsfield's
 * published model documentation takes (52 000 characters): a caller that read a model's own
 * prompt limit (brief 022) may ask for scenes that fill it, and nothing larger means anything.
 */
export const LAZY_CHARS_PER_SCENE_RANGE = { min: 40, max: 52000 };

/** Appended to every chunk: the shot, the camera, the light — and no text in the frame. */
export const LAZY_SHOT_SUFFIX =
  "Cinematic 5-second shot of this moment: one continuous take, slow steady camera move, natural motivated lighting, " +
  "shallow depth of field. No subtitles, no captions, no on-screen text.";
/** What stands between a chunk and the shot description. */
const SHOT_GLUE = "\n\n";
/**
 * How much longer a scene's prompt is than its chunk of text: the blank line and the shot
 * description. A caller that must keep the whole prompt within a limit asks for
 * `limit - LAZY_PROMPT_OVERHEAD` characters per scene.
 */
export const LAZY_PROMPT_OVERHEAD = SHOT_GLUE.length + LAZY_SHOT_SUFFIX.length;

/** A chunk shorter than `charsPerScene / TINY_DIVISOR` is not closed before a sentence that has to be cut: it takes the start of it. */
const TINY_DIVISOR = 6;
/** Characters of a chunk that make its title. */
const TITLE_CHARS = 16;

export interface LazySplitOptions {
  /** Scenes at most. Default and ceiling: `LAZY_MAX_SCENES`. Text beyond the last scene is left out. */
  maxScenes?: number;
  /** Characters of text per scene at most. Default `LAZY_CHARS_PER_SCENE`. */
  charsPerScene?: number;
}

/**
 * The lazy scene plan of `text`, in the shape `/split` answers with. `style` is always `""`:
 * nobody read the text, so there is no overall look to describe. `scenes` is empty when the
 * text holds nothing but markup and white space.
 */
export function lazySplit(text: string, options: LazySplitOptions = {}): ScenePlan {
  const { min, max } = LAZY_CHARS_PER_SCENE_RANGE;
  const maxScenes = Math.min(LAZY_MAX_SCENES, Math.max(1, wholeNumber(options.maxScenes, LAZY_MAX_SCENES)));
  const charsPerScene = Math.min(max, Math.max(min, wholeNumber(options.charsPerScene, LAZY_CHARS_PER_SCENE)));
  const chunks = chunkText(text, charsPerScene, maxScenes);
  const scenes: Scene[] = chunks.map((chunk) => ({ title: chunkTitle(chunk), prompt: `${chunk}${SHOT_GLUE}${LAZY_SHOT_SUFFIX}` }));
  return { style: "", scenes };
}

/** `value` rounded down when it is a number at all, else `fallback`. */
function wholeNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
}

/**
 * Cut `text` into chunks of at most `charsPerScene` characters (UTF-16 units, like every other
 * length in this server), at most `maxChunks` of them — what is left of the text after the
 * last one is not returned.
 *
 * A chunk is filled before the next one opens (brief 022): it takes whole paragraphs while they
 * fit, then the sentences of the paragraph that does not, one by one, and closes only when the
 * very next sentence would not fit beside what it holds — or when the text ends. So a short
 * text is one chunk, a chunk is short only when the sentence after it is long, and a short run
 * of sentences is never left as a scene of its own when it fits the scene before it.
 *
 * Where a chunk ends:
 * 1. at a sentence boundary — after `。！？!?`, a full stop that ends a sentence, or a line
 *    break. A paragraph break (a blank line) is such a boundary and no more than that: it does
 *    not close a chunk that still has room for the next sentence;
 * 2. inside a sentence only when that sentence alone is longer than the limit: then after a
 *    comma or a space in the second half of the room there is, else at the limit itself. A
 *    chunk that is tiny (under a sixth of the limit) when such a sentence comes takes the start
 *    of it; any other is closed first, at its own sentence boundary.
 */
export function chunkText(text: string, charsPerScene: number = LAZY_CHARS_PER_SCENE, maxChunks: number = Number.POSITIVE_INFINITY): string[] {
  const limit = Math.max(2, wholeNumber(charsPerScene, LAZY_CHARS_PER_SCENE));
  const tiny = Math.floor(limit / TINY_DIVISOR);
  const chunks: string[] = [];
  let current = "";
  const full = (): boolean => chunks.length >= maxChunks;
  const close = (): void => {
    if (current !== "") {
      chunks.push(current);
      current = "";
    }
  };
  const fits = (glue: string, piece: string): boolean =>
    (current === "" ? piece.length : current.length + glue.length + piece.length) <= limit;
  const add = (glue: string, piece: string): void => {
    current = current === "" ? piece : current + glue + piece;
  };

  for (const paragraph of paragraphs(cleanText(text))) {
    if (full()) {
      break;
    }
    const whole = paragraph.map((sentence, index) => (index === 0 ? "" : sentence.glue) + sentence.text).join("");
    if (fits("\n", whole)) {
      add("\n", whole);
      continue;
    }
    // The paragraph does not fit whole: the chunk takes as many of its sentences as it has room for.
    for (const [index, sentence] of paragraph.entries()) {
      if (full()) {
        break;
      }
      const glue = index === 0 ? "\n" : sentence.glue;
      if (fits(glue, sentence.text)) {
        add(glue, sentence.text);
        continue;
      }
      if (sentence.text.length <= limit) {
        close(); // at the sentence boundary
        current = sentence.text;
        continue;
      }
      // A sentence longer than a whole chunk: there is no boundary to keep, so it is cut.
      let rest = sentence.text;
      if (current !== "" && current.length < tiny) {
        rest = current + glue + rest;
        current = "";
      } else {
        close();
      }
      while (rest.length > limit && !full()) {
        const at = cutPoint(rest, limit);
        chunks.push(rest.slice(0, at).trimEnd());
        rest = rest.slice(at).trimStart();
      }
      current = rest;
    }
  }
  if (!full()) {
    close();
  }
  return chunks;
}

/** A sentence of a paragraph, and what stood between it and the one before: nothing, a space, or a line break. */
interface Sentence {
  text: string;
  glue: "" | " " | "\n";
}

/** The paragraphs of cleaned text (blank lines part them), each as its sentences. Lazy, so a capped plan stops reading early. */
function* paragraphs(clean: string): Generator<Sentence[]> {
  let paragraph: Sentence[] = [];
  for (const line of clean.split("\n")) {
    if (line === "") {
      if (paragraph.length > 0) {
        yield paragraph;
        paragraph = [];
      }
      continue;
    }
    for (const [index, piece] of sentences(line).entries()) {
      const text = piece.trim();
      if (text !== "") {
        paragraph.push({ text, glue: index === 0 ? "\n" : piece.startsWith(" ") ? " " : "" });
      }
    }
  }
  if (paragraph.length > 0) {
    yield paragraph;
  }
}

const TERMINATORS = new Set(["。", "！", "？", "!", "?"]);
/** What may follow a sentence's last mark and still belongs to it: closing quotes and brackets. */
const CLOSERS = new Set(["」", "』", "”", "’", "）", ")", "】", "》", "〉", "]", '"', "'"]);

/** One line, cut after each sentence end. The pieces add up to the line exactly. */
function sentences(line: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  let i = 0;
  while (i < line.length) {
    if (!endsSentence(line, i)) {
      i += 1;
      continue;
    }
    let end = i + 1;
    // 「？！」, 「。」」, "...": the marks and closers right behind it go with it.
    while (end < line.length && (TERMINATORS.has(line[end]) || CLOSERS.has(line[end]) || line[end] === ".")) {
      end += 1;
    }
    pieces.push(line.slice(start, end));
    start = end;
    i = end;
  }
  if (start < line.length) {
    pieces.push(line.slice(start));
  }
  return pieces;
}

/** Whether the character at `i` ends a sentence. A full stop only does before a space, a closer, or the end: not in `3.14`. */
function endsSentence(line: string, i: number): boolean {
  const ch = line[i];
  if (TERMINATORS.has(ch)) {
    return true;
  }
  if (ch !== ".") {
    return false;
  }
  const next = line[i + 1];
  return next === undefined || next === " " || next === "." || CLOSERS.has(next);
}

const SOFT_BREAKS = new Set(["，", "、", "；", "：", ",", ";", ":", " "]);

/** Where to cut a sentence that has to be cut: `1..limit` characters in, never between the halves of a surrogate pair. */
function cutPoint(sentence: string, limit: number): number {
  for (let i = limit - 1; i >= Math.floor(limit / 2); i -= 1) {
    if (SOFT_BREAKS.has(sentence[i])) {
      return i + 1;
    }
  }
  const code = sentence.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

/** The first characters of a chunk's first line, as a title for the scene list. */
function chunkTitle(chunk: string): string {
  const line = chunk.split("\n", 1)[0];
  if (line.length <= TITLE_CHARS) {
    return line;
  }
  const code = line.charCodeAt(TITLE_CHARS - 1);
  return `${line.slice(0, code >= 0xd800 && code <= 0xdbff ? TITLE_CHARS - 1 : TITLE_CHARS)}…`;
}

// ---- Cleaning: what a web page leaves in pasted text ---------------------------------------------

/** Tags that end a line where they stand; every other tag just goes. */
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "br", "dd", "div", "dl", "dt", "figcaption", "figure", "footer",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table",
  "tbody", "td", "th", "thead", "tr", "ul",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  hellip: "…", mdash: "—", ndash: "–", middot: "·", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’",
};

/**
 * `text` without what HTML left in it: `<script>` and `<style>` blocks and comments with
 * their content, tags (a block-level one or `<br>` becomes a line break), character
 * references (`&nbsp;`, `&#x4e00;`) as the characters they stand for, zero-width characters
 * and control characters. Runs of spaces become one space and every line is trimmed, so a
 * blank line is an empty one. The words themselves are never touched.
 */
export function cleanText(text: string): string {
  let clean = text.replace(/\r\n?/g, "\n");
  if (clean.includes("<")) {
    clean = dropBlocks(clean);
    clean = clean.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^<>]*>/g, (_tag, name: string) => (BLOCK_TAGS.has(name.toLowerCase()) ? "\n" : ""));
  }
  if (clean.includes("&")) {
    clean = clean.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,15});/g, decodeEntity);
  }
  return clean
    .replace(/[​⁠﻿­]/g, "")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    .replace(/[ \t 　]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n");
}

/** The character a reference stands for; a name this module does not know stays as written. */
function decodeEntity(reference: string, body: string): string {
  if (body[0] !== "#") {
    return Object.hasOwn(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : reference;
  }
  const hex = body[1] === "x" || body[1] === "X";
  const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
  const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return valid ? String.fromCodePoint(code) : "";
}

/**
 * Remove `<script>…</script>`, `<style>…</style>` and `<!--…-->` with everything in them.
 * One pass: an opener whose closer never comes is left for the tag pass, and that kind of
 * closer is not looked for again — so text full of unclosed openers costs no more than any other.
 */
function dropBlocks(text: string): string {
  const closers: Record<string, RegExp | undefined> = {
    script: /<\/script\s*>/gi,
    style: /<\/style\s*>/gi,
    "!--": /-->/g,
  };
  const opener = /<(script|style)\b|<(!--)/gi;
  let out = "";
  let from = 0;
  for (let open = opener.exec(text); open !== null; open = opener.exec(text)) {
    const closer = closers[(open[1] ?? open[2]).toLowerCase()];
    if (!closer) {
      continue;
    }
    closer.lastIndex = opener.lastIndex;
    const close = closer.exec(text);
    if (!close) {
      closers[(open[1] ?? open[2]).toLowerCase()] = undefined;
      continue;
    }
    // A script or a style sheet stood between blocks of text; a comment may sit inside a sentence.
    out += text.slice(from, open.index) + (open[2] ? "" : "\n");
    from = closer.lastIndex;
    opener.lastIndex = from;
  }
  return out + text.slice(from);
}
