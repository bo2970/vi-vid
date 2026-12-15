/**
 * Picking the text to turn into a video from the page the user is reading.
 *
 * `pickText` and `pickContainer` are the pure rules (tested). `grabPageText` is the function
 * the popup injects into the active tab: `chrome.scripting` serializes it, so it cannot
 * reference anything outside its own body and repeats both rules inline. The tests
 * re-evaluate its source in isolation and hold it to the pure rules.
 */

/** The default `limit`: the short grab. The whole-chapter grab passes its own. */
export const MAX_CHARS = 2000;

/** Containers with less text than this are never the content. */
export const MIN_CONTAINER_CHARS = 200;

/**
 * The user's selection if there is one, else the article text, else the best text container,
 * else the whole body. Paragraphs survive: a line break stays a line break and a blank line
 * stays one blank line, while runs of spaces and tabs collapse to a single space (and vanish
 * next to a line break). The result is cut at `limit` characters (2000 unless the caller says
 * otherwise).
 */
export function pickText(selection, articleText, containerText, bodyText, limit = 2000) {
  for (const candidate of [selection, articleText, containerText, bodyText]) {
    const clean = typeof candidate === "string" ? tidy(candidate) : "";
    if (clean !== "") {
      return truncate(clean, limit);
    }
  }
  return "";
}

/** Normalize whitespace without losing the paragraph structure. */
function tidy(raw) {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * The text of the container that looks most like the content, for pages without `<article>`.
 * `candidates` is `{ text, linkText }[]`: an element's text and the combined text of the links
 * inside it.
 *
 * Candidates under 200 characters are ignored. The rest score `text.length − 10 × linkText.length`,
 * so navigation (mostly links) sinks and prose floats; only a score above 0 counts. Among the
 * candidates within 20% of the best score the one with the least text wins: a wrapper scores
 * about the same as the content it wraps, and the smaller of the two carries the least junk.
 * Returns `""` when nothing qualifies.
 */
export function pickContainer(candidates) {
  const scored = [];
  let best = 0;
  for (const candidate of candidates) {
    const text = typeof candidate?.text === "string" ? candidate.text : "";
    const linkText = typeof candidate?.linkText === "string" ? candidate.linkText : "";
    if (text.length < MIN_CONTAINER_CHARS) {
      continue;
    }
    const score = text.length - 10 * linkText.length;
    if (score > 0) {
      scored.push({ text, score });
      best = Math.max(best, score);
    }
  }
  let picked = "";
  for (const { text, score } of scored) {
    if (score >= best * 0.8 && (picked === "" || text.length < picked.length)) {
      picked = text;
    }
  }
  return picked;
}

function truncate(clean, limit) {
  if (clean.length <= limit) {
    return clean;
  }
  // Do not cut a surrogate pair in half.
  const code = clean.charCodeAt(limit - 1);
  return clean.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit);
}

/**
 * Runs inside the page (via `chrome.scripting.executeScript({ func: grabPageText, args: [limit] })`)
 * and returns the picked text, cut at `limit` characters. SELF-CONTAINED: no imports, no outer
 * variables (the default limit is a literal for that reason) — keep it that way.
 */
export function grabPageText(limit = 2000) {
  const minContainer = 200;
  // Every text read goes through here. `innerText` is "" when the page hides its content
  // (`visibility: hidden`), and the raw `textContent` fallback can carry `<style>` content:
  // never let it through — read it from a copy with the non-prose elements removed.
  const textOf = (element) => {
    const rendered = element.innerText;
    if (typeof rendered === "string" && rendered.trim() !== "") {
      return rendered;
    }
    if (typeof element.cloneNode !== "function") {
      // Not a real DOM node (every Element can clone): nothing to strip.
      return element.textContent || "";
    }
    const clone = element.cloneNode(true);
    for (const junk of clone.querySelectorAll("style, script, noscript, template")) {
      junk.remove();
    }
    return clone.textContent || "";
  };
  // In priority order. Each source is only read when the ones before it came up empty.
  const sources = [
    () => {
      const selected = window.getSelection ? window.getSelection() : null;
      return selected ? String(selected) : "";
    },
    () => {
      // The longest <article> wins: listing pages and comment threads use the tag too.
      let article = "";
      for (const element of document.querySelectorAll("article")) {
        const content = textOf(element);
        if (content.length > article.length) {
          article = content;
        }
      }
      return article;
    },
    () => {
      // `pickContainer`, inline: div-based pages keep their content in an unmarked container.
      const scored = [];
      let best = 0;
      for (const element of document.querySelectorAll("div, section, main, td")) {
        const text = textOf(element);
        if (text.length < minContainer) {
          continue;
        }
        let linkChars = 0;
        for (const link of element.querySelectorAll("a")) {
          linkChars += textOf(link).length;
        }
        const score = text.length - 10 * linkChars;
        if (score > 0) {
          scored.push({ text, score });
          best = Math.max(best, score);
        }
      }
      let picked = "";
      for (const { text, score } of scored) {
        if (score >= best * 0.8 && (picked === "" || text.length < picked.length)) {
          picked = text;
        }
      }
      return picked;
    },
    () => (document.body ? textOf(document.body) : ""),
  ];
  for (const source of sources) {
    // `tidy`, inline: keep line breaks and blank lines, collapse every other whitespace run.
    const clean = source()
      .replace(/\r\n?/g, "\n")
      .replace(/[^\S\n]+/g, " ")
      .replace(/ ?\n ?/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (clean === "") {
      continue;
    }
    if (clean.length <= limit) {
      return clean;
    }
    const code = clean.charCodeAt(limit - 1);
    return clean.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit);
  }
  return "";
}
