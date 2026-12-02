/**
 * Picking the text to turn into a video from the page the user is reading.
 *
 * `pickText` is the pure rule (tested). `grabPageText` is the function the popup injects into
 * the active tab: `chrome.scripting` serializes it, so it cannot reference anything outside
 * its own body and repeats the rule inline. The tests re-evaluate its source in isolation and
 * hold it to `pickText`.
 */

/** Longest text handed to the prompt box. */
export const MAX_CHARS = 2000;

/**
 * The user's selection if there is one, else the article text, else the whole body.
 * Whitespace runs collapse to a single space; the result is cut at 2000 characters.
 */
export function pickText(selection, articleText, bodyText) {
  for (const candidate of [selection, articleText, bodyText]) {
    const clean = typeof candidate === "string" ? candidate.replace(/\s+/g, " ").trim() : "";
    if (clean !== "") {
      return truncate(clean);
    }
  }
  return "";
}

function truncate(clean) {
  if (clean.length <= MAX_CHARS) {
    return clean;
  }
  // Do not cut a surrogate pair in half.
  const code = clean.charCodeAt(MAX_CHARS - 1);
  return clean.slice(0, code >= 0xd800 && code <= 0xdbff ? MAX_CHARS - 1 : MAX_CHARS);
}

/**
 * Runs inside the page (via `chrome.scripting.executeScript({ func: grabPageText })`) and
 * returns the picked text. SELF-CONTAINED: no imports, no outer variables — keep it that way.
 */
export function grabPageText() {
  const limit = 2000;
  const selected = window.getSelection ? window.getSelection() : null;
  let article = "";
  // The longest <article> wins: listing pages and comment threads use the tag too.
  for (const element of document.querySelectorAll("article")) {
    const content = element.innerText || element.textContent || "";
    if (content.length > article.length) {
      article = content;
    }
  }
  const body = document.body ? document.body.innerText || document.body.textContent || "" : "";
  for (const candidate of [selected ? String(selected) : "", article, body]) {
    const clean = candidate.replace(/\s+/g, " ").trim();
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
