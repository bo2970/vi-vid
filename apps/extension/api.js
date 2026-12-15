/**
 * Client for the local ViVid generation server (`apps/server`). Pure logic: no DOM, no
 * `chrome.*`, no dependencies — the popup wires it up and the tests drive it with a fake fetch.
 */

/** Model suggestions per provider, same as the server's test page. The first one is the default. */
export const MODELS = {
  fal: ["fal-ai/kling-video/v3/pro/text-to-video", "minimax/h3-max/text-to-video"],
  pika: [
    "pika/pika-h3-flex/text-to-video",
    "pika/pika-2.5/text-to-video",
    "alibaba/wan3.0-video/text-to-video",
    "kling/kling-3.0/text-to-video",
  ],
};

export const DEFAULT_SERVER_URL = "http://127.0.0.1:8787";
export const DEFAULT_PROVIDER = "pika";

/** Consecutive failed polls that are tolerated; one more and `pollUntilDone` gives up. */
export const MAX_POLL_ERRORS = 5;
/** Extra polls after success, waiting for a late-settled cost. */
export const MAX_COST_POLLS = 10;

const DEFAULT_INTERVAL_MS = 3000;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The popup fields kept in `chrome.storage.local`: the element id is the storage key, so an
 * id in these lists is never renamed. `LEGACY_FIELDS` are the six that shipped before the
 * settings view existed — an older install has its keys and URLs stored under these names.
 */
export const LEGACY_FIELDS = ["serverUrl", "apiKey", "llmBaseUrl", "llmModel", "llmApiKey", "llmMature"];
/** Everything in the settings view. The provider comes before the model it picks the default of. */
export const SETTINGS_FIELDS = [...LEGACY_FIELDS, "provider", "model", "duration", "resolution", "defaultTargetLang"];
/** The draft in the main view: the text, 補充說明 and the 快速單支 switch. */
export const DRAFT_FIELDS = ["mainText", "notes", "quickSingle"];
export const PERSISTED = [...SETTINGS_FIELDS, ...DRAFT_FIELDS];

/** The languages `/translate` translates into, as `[code, label]`. The first one is the default. */
export const TARGET_LANGS = [
  ["zh-TW", "繁體中文"],
  ["zh-CN", "简体中文"],
  ["en", "English"],
  ["ja", "日本語"],
];
export const DEFAULT_TARGET_LANG = "zh-TW";

/** Characters per translation segment: under the server's 3000 per call, leaving the reply room. */
export const TRANSLATE_SEGMENT_CHARS = 2000;
/** Segments translated at the same time. */
export const TRANSLATE_CONCURRENCY = 3;
/** What a server without `/translate` (older than this popup) is answered with. */
export const UPDATE_SERVER_MESSAGE = "請更新 server：這個 server 還沒有翻譯功能（/translate）";

/**
 * The single clip's prompt: 本文 (the main text) stays primary; 補充說明 (optional) only adds
 * characteristics, appended as one block. Either may be empty; both empty gives `""`.
 */
export function composePrompt(mainText, notes) {
  const parts = [];
  const main = text(mainText).trim();
  const extra = text(notes).trim();
  if (main !== "") {
    parts.push(main);
  }
  if (extra !== "") {
    parts.push(`【補充說明】${extra}`);
  }
  return parts.join("\n\n");
}

/**
 * Map the popup's form fields onto the body of `POST /generate`, validating as it goes.
 * `fields` is `{ model, prompt, duration, resolution }` (strings as typed, or a number for
 * the duration). An empty duration or resolution is left out so the provider's default applies.
 * Throws an `Error` with a user-facing message when something is missing or malformed.
 */
export function buildGenerateBody(provider, apiKey, fields) {
  const input = fields ?? {};
  if (typeof provider !== "string" || !Object.hasOwn(MODELS, provider)) {
    throw new Error(`unknown provider (expected one of: ${Object.keys(MODELS).join(", ")})`);
  }
  const key = text(apiKey).trim();
  if (key === "") {
    throw new Error("API key is required");
  }
  const model = text(input.model).trim();
  if (model === "") {
    throw new Error("model is required");
  }
  const prompt = text(input.prompt).trim();
  if (prompt === "") {
    throw new Error("請輸入本文或補充說明");
  }

  const request = { model, prompt };
  const duration = text(input.duration).trim();
  if (duration !== "") {
    const seconds = Number(duration);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error("duration must be a positive number of seconds");
    }
    request.durationSec = seconds;
  }
  const resolution = text(input.resolution).trim();
  if (resolution !== "") {
    request.resolution = resolution;
  }
  return { provider, apiKey: key, request };
}

/** `POST {baseUrl}/generate`. Resolves to the new job, `{ id, provider, status, ... }`. */
export async function generate(baseUrl, body, fetchImpl = fetch) {
  const job = await call(fetchImpl, `${serverBase(baseUrl)}/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (typeof job.id !== "string" || job.id === "") {
    throw new Error("server did not return a job id");
  }
  return job;
}

/**
 * Poll `GET {baseUrl}/jobs/{id}` every `intervalMs` (default 3 s) until the job is terminal,
 * and resolve to the final job — `succeeded` or `failed`; a failed job is a result, not a throw.
 *
 * - `onUpdate(job)` is called with every job the server returns.
 * - Up to 5 consecutive poll errors are tolerated; the next one rejects with that error.
 * - Rejects when the job is still not terminal after `timeoutMs` (default 10 min).
 * - After success the job is polled up to 10 more times while it has no `costUsd`: some
 *   providers settle the cost a little after the clip is ready. Those extra polls never turn
 *   a success into an error.
 */
export async function pollUntilDone(baseUrl, id, fetchImpl = fetch, options = {}) {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const onUpdate = options.onUpdate;
  const url = `${serverBase(baseUrl)}/jobs/${encodeURIComponent(id)}`;
  const started = Date.now();
  let errors = 0;
  let costPolls = 0;
  let succeeded;

  for (;;) {
    if (succeeded) {
      if (typeof succeeded.costUsd === "number" || costPolls >= MAX_COST_POLLS) {
        return succeeded;
      }
      costPolls += 1;
    } else if (Date.now() - started >= timeoutMs) {
      throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for the video`);
    }
    await sleep(intervalMs);

    let job;
    try {
      job = await call(fetchImpl, url);
    } catch (err) {
      if (succeeded) {
        continue;
      }
      errors += 1;
      if (errors > MAX_POLL_ERRORS) {
        throw err;
      }
      continue;
    }
    errors = 0;
    if (onUpdate) {
      onUpdate(job);
    }
    if (job.status === "failed") {
      // A job that already succeeded keeps its result even if a later poll disagrees.
      if (succeeded) {
        return succeeded;
      }
      return job;
    }
    if (job.status === "succeeded") {
      succeeded = job;
    }
  }
}

/** `GET {baseUrl}/jobs/{id}`, once. Resolves to the job; rejects (with `.status`) when the server has none. */
export async function getJob(baseUrl, id, fetchImpl = fetch) {
  return call(fetchImpl, `${serverBase(baseUrl)}/jobs/${encodeURIComponent(id)}`);
}

/** Where the finished clip of job `id` is served. */
export function videoUrl(baseUrl, id) {
  return `${serverBase(baseUrl)}/jobs/${encodeURIComponent(id)}/video`;
}

/** `GET {baseUrl}/health`. Resolves to `{ ok, providers }`. */
export async function health(baseUrl, fetchImpl = fetch) {
  return call(fetchImpl, `${serverBase(baseUrl)}/health`);
}

const JSON_POST = { "Content-Type": "application/json", Accept: "application/json" };

/**
 * `POST {baseUrl}/split` with `{ text, llm: { apiKey, baseUrl, model }, mature? }`: one call to
 * the user's own text LLM. Resolves to the scene plan, `{ style, scenes: [{ title, prompt }] }`.
 */
export async function splitText(baseUrl, body, fetchImpl = fetch) {
  const plan = await call(fetchImpl, `${serverBase(baseUrl)}/split`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify(body),
  });
  if (!Array.isArray(plan.scenes)) {
    throw new Error("server did not return a scene plan");
  }
  return plan;
}

/**
 * `POST {baseUrl}/batches` with `{ provider, apiKey, model?, scenes: [{ prompt, durationSec?,
 * resolution? }] }`. Resolves to the new batch, `{ id, scenes: [{ id, status, error? }] }` —
 * the scenes in the order they were sent.
 */
export async function createBatch(baseUrl, body, fetchImpl = fetch) {
  const batch = await call(fetchImpl, `${serverBase(baseUrl)}/batches`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify(body),
  });
  if (typeof batch.id !== "string" || batch.id === "" || !Array.isArray(batch.scenes)) {
    throw new Error("server did not return a batch");
  }
  return batch;
}

/**
 * `GET {baseUrl}/batches/{id}`. Resolves to `{ id, status, scenes: [{ id, status, videoUrl?,
 * error?, costUsd? }], stitched }`; the server polls the unfinished scenes on the way.
 */
export async function getBatch(baseUrl, id, fetchImpl = fetch) {
  return call(fetchImpl, batchUrl(baseUrl, id));
}

/**
 * `POST {baseUrl}/batches/{id}/stitch`. Resolves to `{ ok, scenes, bytes }`; rejects with the
 * server's message while a scene is still generating, when none succeeded, or without ffmpeg.
 */
export async function stitchBatch(baseUrl, id, fetchImpl = fetch) {
  return call(fetchImpl, `${batchUrl(baseUrl, id)}/stitch`, { method: "POST", headers: { Accept: "application/json" } });
}

/**
 * `POST {baseUrl}/batches/{id}/scenes/{sceneId}` with `{ prompt? }`: generate that scene again.
 * Resolves to the scene, `{ id, status, error? }`. The server drops the stitched video.
 */
export async function regenerateScene(baseUrl, id, sceneId, body, fetchImpl = fetch) {
  return call(fetchImpl, `${batchUrl(baseUrl, id)}/scenes/${encodeURIComponent(sceneId)}`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify(body ?? {}),
  });
}

/** Where the stitched video of batch `id` is served; with `download`, as a save-as answer. */
export function batchVideoUrl(baseUrl, id, download = false) {
  return `${batchUrl(baseUrl, id)}/video${download ? "?download=1" : ""}`;
}

/** Pika's list price per second of video, in USD: 480p, and everything above it. */
const PIKA_USD_PER_SECOND = { "480p": 0.01, other: 0.02 };

/**
 * A rough price in USD for generating `scenes` (the plan's scene list; only its length
 * counts) at `durationSec` seconds each. pika: $0.01 per second at 480p, $0.02 at any other
 * resolution. Returns `undefined` when there is nothing to go by: fal's price depends on the
 * model, and an empty or malformed duration leaves the length to the provider.
 */
export function estimateCost(scenes, provider, durationSec, resolution) {
  if (provider !== "pika" || !Array.isArray(scenes)) {
    return undefined;
  }
  const duration = text(durationSec).trim();
  const seconds = duration === "" ? Number.NaN : Number(duration);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }
  const rate = text(resolution).trim() === "480p" ? PIKA_USD_PER_SECOND["480p"] : PIKA_USD_PER_SECOND.other;
  // Whole hundredths of a cent: 0.01 × 3 × 7 is 0.21, not 0.21000000000000002.
  return Math.round(rate * seconds * scenes.length * 10_000) / 10_000;
}

// ---- Translation: for reading and copying; the video is always made from the original text ----

/**
 * Cut `text` into segments of at most `limit` characters whose concatenation is exactly `text`.
 * A cut falls, in order of preference, after a blank line, after a line break, after the end
 * of a sentence, after whitespace — and only when none of those is to be had, mid-word, though
 * never inside a surrogate pair. A boundary in the first quarter of the window is passed over
 * for a later one of a lesser kind, so a heading does not become a segment of its own.
 */
export function segmentText(text, limit = TRANSLATE_SEGMENT_CHARS) {
  const source = typeof text === "string" ? text : "";
  // Two characters at least, so a surrogate pair always fits.
  const max = Number.isFinite(limit) ? Math.max(2, Math.floor(limit)) : TRANSLATE_SEGMENT_CHARS;
  const segments = [];
  let start = 0;
  while (source.length - start > max) {
    const end = start + cutPoint(source.slice(start, start + max));
    segments.push(source.slice(start, end));
    start = end;
  }
  if (start < source.length) {
    segments.push(source.slice(start));
  }
  return segments;
}

/** Boundaries, best first. Each pattern matches up to where the next segment would start. */
const BOUNDARIES = [
  /\n[^\S\n]*\n\s*/g, // a blank line
  /\n\s*/g, // a line break
  /(?:[。！？!?…]+["'」』”’）)\]]*|\.+["'”’)\]]*(?=\s))\s*/g, // the end of a sentence
  /\s+/g, // whitespace
];

/** Where to cut `window` (a full-length window with more text after it): 1 to `window.length`. */
function cutPoint(window) {
  let fallback = 0;
  for (const pattern of BOUNDARIES) {
    let last = 0;
    for (const match of window.matchAll(pattern)) {
      last = match.index + match[0].length;
    }
    if (last >= window.length / 4) {
      return last;
    }
    fallback = Math.max(fallback, last);
  }
  if (fallback > 0) {
    return fallback;
  }
  const code = window.charCodeAt(window.length - 1);
  return code >= 0xd800 && code <= 0xdbff ? window.length - 1 : window.length;
}

/**
 * `POST {baseUrl}/translate` with `{ text, llm: { apiKey, baseUrl, model }, targetLang }`: one
 * call to the user's own text LLM for one segment (the server takes 3000 characters).
 * Resolves to `{ text, costUsd? }`. Rejects with the server's message; a server that has no
 * `/translate` yet (404) is told apart with `UPDATE_SERVER_MESSAGE`.
 */
export async function translateText(baseUrl, body, fetchImpl = fetch) {
  let result;
  try {
    result = await call(fetchImpl, `${serverBase(baseUrl)}/translate`, {
      method: "POST",
      headers: JSON_POST,
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (err?.status === 404) {
      const outdated = new Error(UPDATE_SERVER_MESSAGE);
      outdated.status = 404;
      throw outdated;
    }
    throw err;
  }
  if (typeof result.text !== "string" || result.text.trim() === "") {
    throw new Error("server did not return a translation");
  }
  return result;
}

/**
 * A translation this much shorter than its source is probably not one (a model that answers
 * "I can't help with that" does so with a 200). Languages differ in length — English to
 * Chinese shrinks to about a third — so only a reply under 15% of a source of 200 characters
 * or more is called short.
 */
export function looksTooShort(source, translated) {
  const from = text(source).trim().length;
  return from >= 200 && text(translated).trim().length < from * 0.15;
}

/**
 * Translate `segments` (from `segmentText`) a few at a time. Never rejects: every segment ends
 * up as `{ status: "done", text, costUsd?, short? }` or `{ status: "failed", error }`, and the
 * array of those, in segment order, is what it resolves to.
 *
 * `options`: `llm` and `targetLang` for the server; `results` — an earlier outcome to continue
 * (segments already `done` are left alone); `only` — the indexes to (re)do, default every
 * segment not `done`; `concurrency` (default 3); `onUpdate(index, result, results)` — called
 * when a segment starts (`{ status: "running" }`) and when it ends.
 *
 * The whitespace around a segment never goes to the LLM: it is put back around the reply, so
 * paragraph breaks between segments survive. A segment of nothing but whitespace is its own
 * translation. When the server turns out to have no `/translate`, the segments not yet started
 * fail with the same message without being sent.
 */
export async function translateSegments(baseUrl, segments, options = {}, fetchImpl = fetch) {
  const { llm, targetLang, onUpdate } = options;
  const results = segments.map((_, index) => {
    const before = Array.isArray(options.results) ? options.results[index] : undefined;
    return before?.status === "done" || before?.status === "failed" ? before : { status: "pending" };
  });
  const wanted = Array.isArray(options.only)
    ? options.only
    : results.map((result, index) => (result.status === "done" ? -1 : index));
  const queue = wanted.filter(
    (index, at) => Number.isInteger(index) && index >= 0 && index < segments.length && wanted.indexOf(index) === at,
  );
  for (const index of queue) {
    results[index] = { status: "pending" };
  }
  const update = (index, result) => {
    results[index] = result;
    if (onUpdate) {
      onUpdate(index, result, results);
    }
  };
  let outdated = "";

  async function worker() {
    for (let index = queue.shift(); index !== undefined; index = queue.shift()) {
      if (outdated !== "") {
        update(index, { status: "failed", error: outdated });
        continue;
      }
      const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(segments[index]);
      if (core === "") {
        update(index, { status: "done", text: segments[index] });
        continue;
      }
      update(index, { status: "running" });
      try {
        const reply = await translateText(baseUrl, { text: core, llm, targetLang }, fetchImpl);
        const result = { status: "done", text: lead + reply.text.trim() + trail };
        if (typeof reply.costUsd === "number") {
          result.costUsd = reply.costUsd;
        }
        if (looksTooShort(core, reply.text)) {
          result.short = true;
        }
        update(index, result);
      } catch (err) {
        const error = err instanceof Error && err.message !== "" ? err.message : String(err);
        if (err?.status === 404) {
          outdated = error;
        }
        update(index, { status: "failed", error });
      }
    }
  }

  const lanes = Math.max(1, Math.min(Math.floor(options.concurrency ?? TRANSLATE_CONCURRENCY) || 1, queue.length));
  await Promise.all(Array.from({ length: lanes }, worker));
  return results;
}

/** How a translation stands: `{ total, done, failed, short, costUsd }` (`costUsd` only when reported). */
export function translationProgress(results) {
  const list = Array.isArray(results) ? results : [];
  const progress = { total: list.length, done: 0, failed: 0, short: 0 };
  for (const result of list) {
    if (result?.status === "done") {
      progress.done += 1;
      progress.short += result.short ? 1 : 0;
      if (typeof result.costUsd === "number") {
        progress.costUsd = (progress.costUsd ?? 0) + result.costUsd;
      }
    } else if (result?.status === "failed") {
      progress.failed += 1;
    }
  }
  return progress;
}

/**
 * The translation as one text, segments in order. A segment that is not translated (yet) is
 * marked where it belongs, so a partial translation cannot be mistaken for the whole.
 */
export function joinTranslation(results) {
  return (Array.isArray(results) ? results : [])
    .map((result, index) => (result?.status === "done" ? text(result.text) : `\n【第 ${index + 1} 段尚未翻譯】\n`))
    .join("");
}

// ---- Small rules for the settings view ------------------------------------------------------

/**
 * How a stored key is shown: `••••` and its last four characters — enough to tell two keys
 * apart. A key shorter than 12 characters shows no characters at all. `""` for no key.
 */
export function maskKey(key) {
  const value = text(key).trim();
  if (value === "") {
    return "";
  }
  return value.length < 12 ? "••••" : `••••${value.slice(-4)}`;
}

/**
 * The host of a server that is not this machine, or `""` for a local one (`127.0.0.1`,
 * `localhost`, `[::1]`). The keys are sent to that host, so the popup keeps it in sight.
 * A URL that cannot be parsed is returned as typed: whatever it is, it is not local.
 */
export function remoteHost(serverUrl) {
  const typed = text(serverUrl).trim();
  if (typed === "") {
    return "";
  }
  let url;
  try {
    url = new URL(typed);
  } catch {
    return typed;
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  return local ? "" : url.host || typed;
}

/** The first `limit` characters of `value`, never ending on half a surrogate pair. */
export function clipText(value, limit) {
  const source = text(value);
  if (source.length <= limit) {
    return source;
  }
  const code = source.charCodeAt(limit - 1);
  return source.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit);
}

function batchUrl(baseUrl, id) {
  return `${serverBase(baseUrl)}/batches/${encodeURIComponent(id)}`;
}

/** Validate a server URL (http/https only) and strip trailing slashes. */
function serverBase(baseUrl) {
  const trimmed = text(baseUrl).trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) {
    throw new Error("server URL must start with http:// or https://");
  }
  return trimmed;
}

/**
 * Resolves to the JSON object; rejects with the server's `error` message on a non-2xx answer
 * (the error carries the HTTP status as `.status`).
 */
async function call(fetchImpl, url, init) {
  const res = await fetchImpl(url, init);
  let body;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  const object = body !== null && typeof body === "object" && !Array.isArray(body) ? body : undefined;
  if (!res.ok) {
    const failure = new Error(typeof object?.error === "string" && object.error !== "" ? object.error : `HTTP ${res.status}`);
    failure.status = res.status;
    throw failure;
  }
  if (!object) {
    throw new Error("server returned something that is not a JSON object");
  }
  return object;
}

function text(value) {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
