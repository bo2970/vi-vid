/**
 * Scene splitting: one OpenAI-compatible chat call turns a passage of prose into a scene plan
 * (an overall style plus one visual prompt per scene). The caller brings the LLM: base URL and
 * model arrive per request, with a key (BYOK) for a cloud service or without one for an LLM on
 * this machine (brief 014). Nothing of it is stored here.
 *
 * Also here: `createLlmUnloader`, which frees a local LLM's memory before local video
 * generation starts — one machine, one memory pool.
 */
import http from "node:http";

/**
 * Where and how to reach the caller's text LLM. `baseUrl` is the API root, e.g.
 * `https://api.openai.com/v1` or `http://127.0.0.1:11434/v1`. `apiKey` is `""` for an LLM that
 * takes none (a local one): the request then carries no `Authorization` header at all.
 */
export interface LlmConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

/**
 * Whether `value` is a URL on this machine: `localhost`, `127.0.0.0/8` or `[::1]`. Decided on
 * the host as written — a name that merely resolves to loopback does not count. This is what
 * lets a `/split` go without an API key: a local LLM server has none to check.
 */
export function isLoopbackUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  // `URL` has already normalized the host: lower case, `127.1` → `127.0.0.1`, `[0:0:0:0:0:0:0:1]` → `[::1]`.
  const host = url.hostname;
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** One recurring character of a plan (brief 025): a name the scenes refer to it by, and its look in a sentence. */
export interface PlanCharacter {
  name: string;
  description: string;
}

/** The most characters a plan lists: what one `POST /characters/images` takes. */
export const MAX_PLAN_CHARACTERS = 8;
/** The longest name a character may have; a longer "name" is not one, and the entry is left out. */
export const MAX_CHARACTER_NAME_CHARS = 80;
/** The longest description of a character; a longer one is cut to this. */
export const MAX_CHARACTER_DESCRIPTION_CHARS = 1000;

export interface Scene {
  title: string;
  prompt: string;
  /**
   * The plan's characters seen in this scene, by `PlanCharacter.name` — never a name the plan
   * does not list. Not there when there are none (or the plan lists no characters at all).
   */
  characters?: string[];
}

export interface ScenePlan {
  /** Overall look + recurring character descriptors; `""` when the model gave none. */
  style: string;
  scenes: Scene[];
  /** The recurring characters, at most `MAX_PLAN_CHARACTERS`. Not there when the model listed none. */
  characters?: PlanCharacter[];
}

/**
 * What the plan does with sex, nudity and graphic violence in the text. `"adapt"` tells the
 * model to imply or skip it; `"off"` gives no instruction at all (for backends that permit it).
 */
export type MatureMode = "adapt" | "off";

export interface SplitOptions {
  /** Scenes to ask for. Default: one per ~1200 characters, between 3 and 12. */
  targetScenes?: number;
  /** Mature-content handling. Default `"adapt"`. */
  mature?: MatureMode;
  /** Give up on the LLM after this long. Default 120 s. */
  timeoutMs?: number;
}

/** The rule `"adapt"` adds to the system prompt; `"off"` leaves it out. */
export const MATURE_RULE = `- Mature content: if the text describes sex, nudity, or graphic violence, do NOT depict it.
  Replace such passages with a tasteful implied moment (a door closing, lights going out, a
  fade to the next morning) or skip them; merge the result with neighbouring beats. Never
  write sexual acts, arousal, or nudity into a scene; keep every scene filmable.
`;

/**
 * The system prompt for a mode. The two modes differ by `MATURE_RULE` and nothing else.
 *
 * Brief 025: the plan is also asked for its recurring characters as a list, and for the names
 * of those seen in each scene — said in a rule, because the JSON example's last line is held to
 * what it was (`llm.test.ts`). `parseScenePlan` takes a reply with or without either.
 */
export function splitSystemPrompt(mature: MatureMode = "adapt"): string {
  return `You are a storyboard artist who turns prose into short cinematic video scenes.
Read the text and produce a scene plan for a short video adaptation. Rules:
- 3 to 12 scenes, following the requested count.
- Each scene: a short title (3-6 words) and ONE vivid English visual prompt, 1-2 sentences, describing
  people, action, setting, light and mood. Camera language welcome. No dialogue lines, no on-screen text.
- Keep recurring characters consistent: describe each one's key look once in "style", and
  repeat those key descriptors in every scene prompt where they appear.
- Also list the recurring characters (at most ${MAX_PLAN_CHARACTERS}) in "characters": a short unique name and a one-sentence
  look for each. Give every scene a "characters" array too: the names, exactly as listed, of those seen in it.
- Skip passages with nothing visual (inner monologue, exposition); merge small beats.
${mature === "off" ? "" : MATURE_RULE}Return ONLY a JSON object, no code fences, no commentary:
{"style": "<one paragraph: overall look + recurring character descriptors>", "characters": [{"name": "...", "description": "..."}, ...],
 "scenes": [{"title": "...", "prompt": "..."}, ...]}`;
}

/** The default (`"adapt"`) system prompt. */
export const SPLIT_SYSTEM_PROMPT = splitSystemPrompt();

export const SPLIT_TEMPERATURE = 0.4;
export const SPLIT_TIMEOUT_MS = 120_000;
/**
 * The same for an LLM on this machine: 10 min. The first call after an unload reads tens of GB
 * of weights back in, and a long chapter is tens of thousands of prompt tokens before the
 * first scene is written. NOT MEASURED on the Spark — a cautious guess.
 */
export const LOCAL_SPLIT_TIMEOUT_MS = 600_000;

/**
 * The `fetch` the LLM call goes through. Node's built-in `fetch` stops waiting for response
 * headers after 300 s, whatever deadline the caller set — and a chat completion that is not
 * streamed sends its headers only once the whole answer is written. A local model that loads
 * for minutes and then reads a long chapter runs into exactly that. So a plain-`http` LLM on
 * this machine is reached with `node:http`, which has no deadline of its own: the caller's
 * `signal` is the only one. Everything else (https, another machine) goes through `fetch` as
 * before, 300 s limit included.
 */
export const llmFetch: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!isLoopbackUrl(url) || new URL(url).protocol !== "http:") {
    return fetch(input, init);
  }
  return patientHttp(url, init ?? {});
};

/** One request over `node:http`, answered as a `Response` with the body already read. Redirects are not followed. */
function patientHttp(url: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const signal = init.signal ?? undefined;
    const fail = (err: unknown): void => reject(signal?.aborted ? (signal.reason ?? err) : err);
    if (signal?.aborted) {
      fail(new Error("aborted"));
      return;
    }
    const req = http.request(url, {
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers)),
      // A connection of its own: the shared agent closes idle sockets on a timer; this one has none.
      agent: false,
      signal,
    });
    req.on("error", fail);
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", fail);
      res.on("close", () => {
        if (!res.complete) {
          fail(new Error("the connection closed before the reply was complete"));
        }
      });
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) {
            headers.set(name, Array.isArray(value) ? value.join(", ") : value);
          }
        }
        try {
          // A `Response` cannot be built for every status, nor hold a body with 204/205/304.
          const bodyless = status === 204 || status === 205 || status === 304;
          resolve(new Response(bodyless ? null : Buffer.concat(chunks), { status, headers }));
        } catch {
          fail(new Error(`unusable HTTP status ${status}`));
        }
      });
    });
    req.end(typeof init.body === "string" ? init.body : undefined);
  });
}

const MIN_SCENES = 3;
const MAX_SCENES = 12;
const CHARS_PER_SCENE = 1200;
/** How much of an upstream error message is passed on. */
const MAX_UPSTREAM_MESSAGE = 300;

/** The scene count asked for when the caller does not pick one. */
export function defaultSceneCount(textLength: number): number {
  return Math.min(MAX_SCENES, Math.max(MIN_SCENES, Math.round(textLength / CHARS_PER_SCENE)));
}

/** The user message: the text, then the requested scene count. */
export function splitUserMessage(text: string, targetScenes?: number): string {
  return `${text}\n\nProduce about ${targetScenes ?? defaultSceneCount(text.length)} scenes.`;
}

/** What a chat call sends besides the model. */
interface ChatRequest {
  system: string;
  user: string;
  temperature: number;
  timeoutMs: number;
}

/** The part of a chat completion the caller looks at. */
interface ChatReply {
  /** `choices[0].message.content` as text; `undefined` when the answer carries none. */
  content: string | undefined;
}

/**
 * One chat call to the caller's LLM: `POST {baseUrl}/chat/completions`, never following a
 * redirect. Rejects with an `Error` whose message is safe to show — it never quotes the key —
 * when the call fails, times out, or answers with anything but a 2xx.
 */
async function chatCompletion(llm: LlmConfig, request: ChatRequest, fetchImpl: typeof fetch): Promise<ChatReply> {
  const { timeoutMs } = request;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status: number;
  let body: string;
  try {
    // The timer also covers reading the body: a reply that stalls halfway is a timeout too.
    const res = await fetchImpl(`${llm.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      // No key, no header: a local server has nothing to check, and `Bearer ` alone is malformed.
      headers:
        llm.apiKey === ""
          ? { "Content-Type": "application/json" }
          : { "Content-Type": "application/json", Authorization: `Bearer ${llm.apiKey}` },
      body: JSON.stringify({
        model: llm.model,
        temperature: request.temperature,
        messages: [
          { role: "system", content: request.system },
          { role: "user", content: request.user },
        ],
      }),
      // The caller picks the URL, so the request goes there and nowhere else: a redirect
      // could point it (as a GET, even) at any address this machine can reach.
      redirect: "manual",
      signal: controller.signal,
    });
    status = res.status;
    body = await res.text();
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`LLM request timed out after ${Math.round(timeoutMs / 1000)} s`);
    }
    const reason = err instanceof Error && err.message !== "" ? err.message : "no response";
    throw new Error(`LLM request failed: ${reason}`);
  } finally {
    clearTimeout(timer);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  if (status >= 300 && status <= 399) {
    throw new Error(`LLM request failed: HTTP ${status} (redirects are not followed — check the base URL)`);
  }
  if (status < 200 || status > 299) {
    // Only the upstream's own error message is passed on, never the raw body — and with the
    // key taken out before shortening, so a cut can never leave part of a key behind.
    // (Without a key there is nothing to take out — and splitting on "" would shred the message.)
    const message = upstreamError(parsed);
    const upstream = (llm.apiKey === "" ? message : message.split(llm.apiKey).join("[redacted]")).slice(0, MAX_UPSTREAM_MESSAGE);
    throw new Error(`LLM request failed: HTTP ${status}${upstream === "" ? "" : ` (${upstream})`}`);
  }
  const choices = asRecord(parsed)?.choices;
  const choice = Array.isArray(choices) ? asRecord(choices[0]) : undefined;
  return { content: contentText(asRecord(choice?.message)?.content) };
}

/**
 * Ask the LLM for a scene plan. Rejects with an `Error` whose message is safe to show —
 * it never quotes the key — when the call fails, times out, or the reply holds no usable plan.
 */
export async function splitScenes(
  text: string,
  llm: LlmConfig,
  fetchImpl: typeof fetch = llmFetch,
  options: SplitOptions = {},
): Promise<ScenePlan> {
  const reply = await chatCompletion(
    llm,
    {
      system: splitSystemPrompt(options.mature),
      user: splitUserMessage(text, options.targetScenes),
      temperature: SPLIT_TEMPERATURE,
      timeoutMs: options.timeoutMs ?? (isLoopbackUrl(llm.baseUrl) ? LOCAL_SPLIT_TIMEOUT_MS : SPLIT_TIMEOUT_MS),
    },
    fetchImpl,
  );
  if (reply.content === undefined) {
    throw new Error("LLM reply is not a chat completion");
  }
  return parseScenePlan(reply.content);
}

/**
 * Pull the scene plan out of a model reply. Tolerant of what models actually send: code
 * fences, prose around the JSON, scenes without a title. Throws when no plan can be found.
 */
export function parseScenePlan(reply: string): ScenePlan {
  for (const block of jsonBlocks(reply)) {
    let value: unknown;
    try {
      value = JSON.parse(block);
    } catch {
      continue;
    }
    const plan = asRecord(value);
    if (!plan || !Array.isArray(plan.scenes)) {
      continue;
    }
    const characters = planCharacters(plan.characters);
    const scenes: Scene[] = [];
    for (const entry of plan.scenes) {
      const scene = asRecord(entry);
      if (!scene || typeof scene.prompt !== "string" || scene.prompt.trim() === "") {
        continue;
      }
      const title = typeof scene.title === "string" ? scene.title.trim() : "";
      const prompt = scene.prompt.trim();
      const seen = sceneCharacters(scene.characters, prompt, characters);
      scenes.push({ title: title === "" ? `Scene ${scenes.length + 1}` : title, prompt, ...(seen.length > 0 ? { characters: seen } : {}) });
    }
    if (scenes.length > 0) {
      return { style: typeof plan.style === "string" ? plan.style.trim() : "", scenes, ...(characters.length > 0 ? { characters } : {}) };
    }
  }
  throw new Error("LLM reply has no usable scene plan");
}

/**
 * The `characters` of a plan as the model wrote them, held to what can be used: entries with a
 * name (white space collapsed, at most `MAX_CHARACTER_NAME_CHARS`) and a description (cut to
 * `MAX_CHARACTER_DESCRIPTION_CHARS`), a name once (whatever its case), and at most
 * `MAX_PLAN_CHARACTERS` of them. Anything else — no list, an entry that is not an object, a
 * field that is not text — is left out, never an error: the plan is still a plan.
 */
function planCharacters(value: unknown): PlanCharacter[] {
  const characters: PlanCharacter[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const character = asRecord(entry);
    const name = typeof character?.name === "string" ? character.name.replace(/\s+/g, " ").trim() : "";
    const description = typeof character?.description === "string" ? character.description.trim() : "";
    if (name === "" || name.length > MAX_CHARACTER_NAME_CHARS || description === "") {
      continue;
    }
    if (characters.some((listed) => listed.name.toLowerCase() === name.toLowerCase())) {
      continue;
    }
    characters.push({ name, description: description.slice(0, MAX_CHARACTER_DESCRIPTION_CHARS).trim() });
    if (characters.length === MAX_PLAN_CHARACTERS) {
      break;
    }
  }
  return characters;
}

/**
 * Which of the plan's `characters` are in a scene, by their listed names and in the scene's order.
 * - The scene says so itself (`"characters": [...]`): its names, each matched to a listed
 *   character whatever its case. A name the plan does not list is dropped — there is no look to
 *   go with it — and an empty list means nobody.
 * - The scene says nothing (an older reply, a model that skipped the field): the listed
 *   characters whose name stands in the scene's prompt as a word of its own.
 */
function sceneCharacters(value: unknown, prompt: string, characters: PlanCharacter[]): string[] {
  if (characters.length === 0) {
    return [];
  }
  if (!Array.isArray(value)) {
    return characters.filter((character) => mentions(prompt, character.name)).map((character) => character.name);
  }
  const seen: string[] = [];
  for (const entry of value) {
    const asked = typeof entry === "string" ? entry.replace(/\s+/g, " ").trim().toLowerCase() : "";
    const listed = characters.find((character) => character.name.toLowerCase() === asked);
    if (listed && !seen.includes(listed.name)) {
      seen.push(listed.name);
    }
  }
  return seen;
}

/**
 * Whether `name` stands in `text`, whatever its case. A name in ASCII has to be a word of its
 * own ("Li" is not in "Lighting"); any other script has no such word breaks to go by, and is
 * looked for as it is.
 */
function mentions(text: string, name: string): boolean {
  if (!/^[\x20-\x7e]+$/.test(name)) {
    return text.toLowerCase().includes(name.toLowerCase());
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/**
 * Every top-level `{...}` block of `text`, in order. Braces inside JSON strings do not count,
 * so prose and code fences around a block are simply skipped.
 */
function* jsonBlocks(text: string): Generator<string> {
  let from = 0;
  for (;;) {
    const start = text.indexOf("{", from);
    if (start === -1) {
      return;
    }
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (ch === "\\") {
          i += 1;
        } else if (ch === '"') {
          inString = false;
        }
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) {
      // Unbalanced from here (a stray brace in prose): try the next opening brace.
      from = start + 1;
    } else {
      yield text.slice(start, end + 1);
      from = end + 1;
    }
  }
}

// ---- Unloading a local LLM ------------------------------------------------------------------------

/** The local LLM the last keyless `/split` went to: where the unloader looks when it is told nothing else. */
export interface LocalLlmHint {
  baseUrl: string;
  model: string;
}

/** Frees the local LLM's memory. Resolves once it is out; rejects, with a message safe to show, when that cannot be confirmed. */
export type LlmUnloader = (hint?: LocalLlmHint) => Promise<void>;

export const OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434";

export interface LlmUnloadOptions {
  /**
   * How the LLM server is told to let go of its model.
   * - `"ollama"` (default): `GET {url}/api/ps` lists what is loaded, `POST {url}/api/generate
   *   {model, keep_alive: 0}` unloads each, and `/api/ps` is asked again until it is empty.
   * - `"post"`: one `POST {url}` with `body` as JSON; a 2xx answer counts as unloaded. For a
   *   server with its own unload route (llama.cpp's router mode, a script of yours).
   */
  kind?: "ollama" | "post";
  /**
   * `"ollama"`: the server root. Default: the root of the last keyless `/split`'s base URL
   * (its `/v1` dropped), else `http://127.0.0.1:11434`. `"post"`: the full URL, required.
   */
  url?: string;
  /** `"post"` only: the JSON body. Default `{}`. */
  body?: unknown;
  /** Injectable for hermetic tests. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Give up on one call after this long. Default 15 s. */
  timeoutMs?: number;
  /** `"ollama"`: how many times `/api/ps` is asked again while a model is still listed. Default 20. */
  settleChecks?: number;
  /** `"ollama"`: the pause between those checks. Default 500 ms. */
  settleDelayMs?: number;
}

/**
 * Build the hook a server runs before local video generation starts (`ServerOptions.llmUnload`).
 *
 * Why it exists: the DGX Spark has one memory pool for the LLM and the video model, and it
 * freezes instead of failing when the pool runs out. So "could not confirm the LLM is out" is
 * an error here, never a shrug: the caller refuses to start generating.
 */
export function createLlmUnloader(options: LlmUnloadOptions = {}): LlmUnloader {
  const kind = options.kind ?? "ollama";
  if (kind !== "ollama" && kind !== "post") {
    throw new Error('LLM unload: kind must be "ollama" or "post"');
  }
  const fixedUrl = options.url === undefined ? undefined : checkUnloadUrl(options.url);
  if (kind === "post" && fixedUrl === undefined) {
    throw new Error('LLM unload: kind "post" needs the URL to post to');
  }
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const settleChecks = Math.max(1, options.settleChecks ?? 20);
  const settleDelayMs = Math.max(0, options.settleDelayMs ?? 500);

  /** One call, body read as JSON (or `undefined`). Throws a message that names the URL. */
  async function call(method: "GET" | "POST", url: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const init: RequestInit = { method, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    let status: number;
    let text: string;
    try {
      const res = await doFetch(url, init);
      status = res.status;
      text = await res.text();
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      const reason = timedOut ? `no answer within ${Math.round(timeoutMs / 1000)} s` : err instanceof Error && err.message !== "" ? err.message : "no response";
      throw new Error(`${method} ${url} failed (${reason})`);
    }
    if (status < 200 || status > 299) {
      throw new Error(`${method} ${url} answered HTTP ${status}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status, json };
  }

  /** The models Ollama has in memory right now, by name. */
  async function loaded(root: string): Promise<string[]> {
    const { json } = await call("GET", `${root}/api/ps`);
    const models = asRecord(json)?.models;
    if (!Array.isArray(models)) {
      throw new Error(`GET ${root}/api/ps did not answer like Ollama (no "models" list) — for another LLM server set LLM_UNLOAD_KIND=post and LLM_UNLOAD_URL`);
    }
    const names: string[] = [];
    for (const entry of models) {
      const model = asRecord(entry);
      const name = typeof model?.name === "string" && model.name !== "" ? model.name : model?.model;
      if (typeof name !== "string" || name === "") {
        // Something is loaded and cannot be asked to leave: that is not "nothing loaded".
        throw new Error(`GET ${root}/api/ps lists a loaded model without a name — it cannot be unloaded by name; stop it yourself, or set LLM_UNLOAD_KIND=post and LLM_UNLOAD_URL`);
      }
      names.push(name);
    }
    return names;
  }

  return async (hint) => {
    if (kind === "post") {
      await call("POST", fixedUrl as string, options.body ?? {});
      return;
    }
    const root = fixedUrl ?? (hint ? ollamaRoot(hint.baseUrl) : undefined) ?? OLLAMA_DEFAULT_URL;
    let names = await loaded(root);
    if (names.length === 0) {
      return;
    }
    for (const model of names) {
      await call("POST", `${root}/api/generate`, { model, keep_alive: 0 });
    }
    // The answer to keep_alive: 0 comes before the memory is back: wait until the list is empty.
    for (let check = 0; check < settleChecks; check += 1) {
      names = await loaded(root);
      if (names.length === 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, settleDelayMs));
    }
    throw new Error(`${root} still has ${names.join(", ")} in memory after being asked to unload`);
  };
}

/** A plain http(s) URL for the unloader, trailing slashes dropped. Throws on anything else. */
function checkUnloadUrl(value: string): string {
  const trimmed = typeof value === "string" ? value.trim().replace(/\/+$/, "") : "";
  let url: URL | undefined;
  try {
    url = new URL(trimmed);
  } catch {
    url = undefined;
  }
  const plain = url !== undefined && url.username === "" && url.password === "" && !trimmed.includes("#");
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || !plain) {
    throw new Error("LLM unload: the URL must be an http:// or https:// URL without credentials or fragment");
  }
  return trimmed;
}

/** The server root behind an OpenAI-compatible base URL: `http://127.0.0.1:11434/v1` → `http://127.0.0.1:11434`. */
function ollamaRoot(baseUrl: string): string | undefined {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return undefined;
  }
}

/** A chat message's `content`, as text. */
function contentText(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  // Some compatible APIs answer with content parts instead of a plain string.
  if (Array.isArray(content)) {
    return content.map((part) => (typeof asRecord(part)?.text === "string" ? asRecord(part)?.text : "")).join("");
  }
  return undefined;
}

/** The message of an OpenAI-style error body (`{error: {message}}` or `{error: "..."}`). */
function upstreamError(body: unknown): string {
  const error = asRecord(body)?.error;
  const message = typeof error === "string" ? error : asRecord(error)?.message;
  return typeof message === "string" ? message.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
