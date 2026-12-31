/**
 * Client for the local ViVid generation server (`apps/server`). Pure logic: no DOM, no
 * `chrome.*`, no dependencies — the popup wires it up and the tests drive it with a fake fetch.
 *
 * Since brief 018 the popup is Higgsfield-only: it builds requests for that one provider
 * (`buildGenerateBody`, or `buildLoginGenerateBody` when the server holds a Higgsfield login —
 * brief 019). Since brief 020 the same wiring runs in a full page (`app.html`) with the popup as
 * its launcher, and the login has tools of its own: a model to choose, a quote in credits, a
 * character reference image. Since brief 024 the scene plan is a storyboard with a character
 * bible to review; since brief 026 it is written by a small model the extension runs in the
 * browser itself (WebGPU: `createStoryboardHost` in the offscreen document, `webgpuStoryboard`
 * in the panel — no install, no key, no server LLM), and a text LLM on this machine
 * (`storyboardLlm` + `splitText`, `POST /split`) is the advanced choice. The rules and route clients of what the panel does not offer — pika, fal,
 * local generation (ComfyUI), a cloud text LLM with its key, the mechanical cut (`/split-lazy`),
 * models by Hugging Face link — are kept in this file, like their adapters and server routes,
 * but `popup.js` imports none of them (a test holds it to that).
 */

/** The models of every provider the server takes. The popup uses one: `HIGGSFIELD_MODEL`. */
export const MODELS = {
  fal: ["fal-ai/kling-video/v3/pro/text-to-video", "minimax/h3-max/text-to-video"],
  pika: [
    "pika/pika-h3-flex/text-to-video",
    "pika/pika-2.5/text-to-video",
    "alibaba/wan3.0-video/text-to-video",
    "kling/kling-3.0/text-to-video",
  ],
  // Local generation on the server's own machine (ComfyUI, Wan2.2 TI2V-5B): the one built-in workflow.
  comfy: ["wan2.2-ti2v-5b"],
  // Higgsfield API: one endpoint, Wan 3.0 text-to-video.
  higgsfield: ["alibaba/wan-3.0/text-to-video"],
};

export const DEFAULT_SERVER_URL = "http://127.0.0.1:8787";
/** The one provider of the popup. There is no setting for it, so nothing stored can change it. */
export const DEFAULT_PROVIDER = "higgsfield";

/**
 * Providers that generate on the server's own machine instead of calling a paid API: no video
 * API key, no charge — and minutes per clip, one clip at a time.
 */
export const LOCAL_PROVIDERS = ["comfy"];

export function isLocal(provider) {
  return typeof provider === "string" && LOCAL_PROVIDERS.includes(provider);
}

// ---- Higgsfield API (Wan 3.0): a credential of its own, billed by Higgsfield ---------------------

export const HIGGSFIELD = "higgsfield";
/**
 * What the server calls a job it generated with the account login instead of a credential
 * (through Higgsfield's MCP server). Never a provider the popup asks for: it always sends
 * `higgsfield`, and the server answers with this when the login was what it used.
 */
export const HIGGSFIELD_LOGIN = "higgsfield-mcp";
/** The one model of the Higgsfield API: every request of the popup names it. */
export const HIGGSFIELD_MODEL = MODELS.higgsfield[0];
/**
 * What Wan 3.0 text-to-video takes, and the clip length the popup starts from — the same
 * numbers as `packages/providers/src/higgsfield.ts` (a test keeps the two in step).
 */
export const HIGGSFIELD_LIMITS = {
  minDurationSec: 2,
  maxDurationSec: 30,
  defaultDurationSec: 5,
  resolutions: ["480p", "720p", "1080p"],
};
/** Neither the API nor the account login reports a cost in USD per clip, and the popup invents none. */
export const HIGGSFIELD_COST_NOTE = "費用以 Higgsfield 帳單為準";
/** What a generation says when there is nothing to generate with: no login on the server, no credential in the settings. */
export const NEED_LOGIN_OR_KEY = "請先登入 Higgsfield，或輸入 API key（keyId:secret）";

// ---- Clip length: measured from the text, per scene (brief 023) ----------------------------------

/**
 * Characters of prompt per second of clip. The rate of the setting this replaces: a scene of 240
 * characters at the old default of 5 s (a test keeps the three numbers in step).
 */
export const CHARS_PER_SECOND = 48;

/**
 * How long the clip of a prompt of `chars` characters is, in whole seconds: one second per
 * `CHARS_PER_SECOND` characters, rounded up, and never outside what Higgsfield takes
 * (`HIGGSFIELD_LIMITS`: 2–30 s) — a short line still gets 2 s, a long scene stops at 30.
 * `undefined` when `chars` is no count at all (not a number, not finite, negative): nothing is
 * made up, and a request built with it leaves the length to the adapter's default.
 */
export function durationForChars(chars) {
  if (typeof chars !== "number" || !Number.isFinite(chars) || chars < 0) {
    return undefined;
  }
  const { minDurationSec, maxDurationSec } = HIGGSFIELD_LIMITS;
  return Math.min(maxDurationSec, Math.max(minDurationSec, Math.ceil(chars / CHARS_PER_SECOND)));
}

/** What stands under 每段秒數（自動） while there is no plan to go by — the same words as app.html (a test keeps the two in step). */
export const DURATION_NOTE = `依每段字數決定，${HIGGSFIELD_LIMITS.minDurationSec}–${HIGGSFIELD_LIMITS.maxDurationSec} 秒`;

/**
 * The note under 每段秒數（自動）: `DURATION_NOTE`, and — once `scenes` carry a `duration` each
 * (a plan was made) — the shortest and the longest of them, 「目前的分鏡：每段 4–9 秒」, or the
 * one length when they are all the same. Scenes without a measured duration are not counted.
 */
export function describeDurations(scenes) {
  const seconds = (Array.isArray(scenes) ? scenes : []).map((scene) => scene?.duration).filter((value) => typeof value === "number" && Number.isFinite(value));
  if (seconds.length === 0) {
    return DURATION_NOTE;
  }
  const shortest = Math.min(...seconds);
  const longest = Math.max(...seconds);
  return `${DURATION_NOTE}。目前的分鏡：每段 ${shortest === longest ? shortest : `${shortest}–${longest}`} 秒`;
}

/**
 * The settings field (and storage key) that holds a provider's credential: Higgsfield has its
 * own, one string `keyId:secret`; the other cloud providers share `apiKey`; a local one has none (`""`).
 */
export function keyFieldFor(provider) {
  if (isLocal(provider)) {
    return "";
  }
  return provider === HIGGSFIELD ? "higgsfieldKey" : "apiKey";
}

/** What the popup shows in the place of a price for a provider that reports none, or `""`. */
export function costNote(provider) {
  return provider === HIGGSFIELD || provider === HIGGSFIELD_LOGIN ? HIGGSFIELD_COST_NOTE : "";
}

/**
 * Whether `value` has the shape of a Higgsfield credential: a key id, a colon, a key secret —
 * visible ASCII, no spaces. The same rule as the adapter's `parseHiggsfieldCredential` (a test
 * keeps the two in step), so a typo is caught before anything is sent.
 */
export function isHiggsfieldKey(value) {
  return /^[\x21-\x39\x3b-\x7e]+:[\x21-\x7e]+$/.test(text(value).trim());
}

// ---- The text LLM: on this machine (no key) or a cloud service (BYOK) ---------------------------

/**
 * The local text LLM (brief 014): an Ollama-compatible server on this machine. No API key.
 * The model is the owner's default for scene splitting, Qwen4-35B-A3B at 3 bits, as a GGUF
 * Ollama pulls from Hugging Face. NOT VERIFIED to load in Ollama — any model id the local
 * server knows can be typed in its place (`ollama list` shows them).
 */
export const LOCAL_LLM_BASE_URL = "http://127.0.0.1:11434/v1";
export const LOCAL_LLM_MODEL = "hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL";
/** The cloud option, as before: OpenRouter, with the user's own key. */
export const CLOUD_LLM_BASE_URL = "https://openrouter.ai/api/v1";
export const CLOUD_LLM_MODEL = "deepseek/deepseek-chat";

/**
 * Whether `value` is a URL on this machine: `localhost`, `127.0.0.0/8` or `[::1]`, by the host
 * as written. The same rule as the server's (`apps/server/src/llm.ts`; a test keeps the two in
 * step): an LLM there needs no API key.
 */
export function isLoopbackUrl(value) {
  let url;
  try {
    url = new URL(text(value).trim());
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  const host = url.hostname;
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * The LLM fields of an install that has stored nothing for them. A fresh install is local —
 * zero keys. One that already holds an LLM key was set up for the cloud before the local
 * default existed, and stays there: `saved` is what `chrome.storage.local` returned.
 */
export function llmDefaults(saved) {
  const stored = (key) => (typeof saved?.[key] === "string" ? saved[key].trim() : "");
  const baseUrl = stored("llmBaseUrl") || (stored("llmApiKey") === "" ? LOCAL_LLM_BASE_URL : CLOUD_LLM_BASE_URL);
  const model = stored("llmModel") || (isLoopbackUrl(baseUrl) ? LOCAL_LLM_MODEL : CLOUD_LLM_MODEL);
  return { baseUrl, model };
}

/**
 * The `llm` object of `POST /split`, from the settings as typed. An empty base URL or model
 * means what `llmDefaults` says for these settings — the same rule the popup restores by, so
 * an emptied field is the same LLM now and on the next open.
 *
 * - On this machine (`isLoopbackUrl`): `{ baseUrl, model }` — no key is needed, and none is
 *   sent: a key stored for a cloud service stays home.
 * - Anywhere else: `{ apiKey, baseUrl, model }`, and a missing key throws an `Error` whose
 *   `needsKey` is `true`, so the popup can open the settings on that field.
 */
export function buildLlm(apiKey, baseUrl, model) {
  const llm = llmDefaults({ llmApiKey: text(apiKey), llmBaseUrl: text(baseUrl), llmModel: text(model) });
  if (isLoopbackUrl(llm.baseUrl)) {
    return llm;
  }
  const key = text(apiKey).trim();
  if (key === "") {
    const failure = new Error("this text LLM is not on this machine: it needs an API key");
    failure.needsKey = true;
    throw failure;
  }
  return { apiKey: key, ...llm };
}

// ---- 分鏡：本機 LLM (brief 024): a storyboard with a character bible, and no key -----------------

/**
 * The model the storyboard asks the local LLM server for when the settings name none: a small
 * instruct model, as Ollama names it. NOT VERIFIED on the owner's machine — the field takes any
 * id the local server knows (`ollama list` shows them), and the model has to be there already.
 * (`LOCAL_LLM_MODEL` above is the 35B default of the Spark track: not small.)
 */
export const STORYBOARD_LLM_MODEL = "qwen2.5:7b-instruct";
/**
 * What a storyboard does with sex, nudity and graphic violence in the text: the LLM implies or
 * skips it (the server's `"adapt"`). Higgsfield's moderation refuses such a clip anyway, and
 * there is no switch for it in the panel.
 */
export const STORYBOARD_MATURE = "adapt";
/** Where the two fields are, as the panel names the place. */
export const STORYBOARD_SETTINGS = "「設定」裡的「分鏡：本機 LLM」";
/** What stands under 製作影片 (整章) before there is a plan: who is asked, and that it costs nothing. */
export const STORYBOARD_NOTE = "產生分鏡會請這台機器上的 LLM 讀全文（不需要 key，也不花錢）；影片要等你按下「開始生成」才開始計費。";
/** The status line while the LLM is working: a chapter takes a while, a model that has to load takes longer. */
export const STORYBOARD_WAITING = "產生分鏡中…（LLM 正在讀全文、整理角色設定；第一次載入模型可能要幾分鐘）";

/**
 * The `llm` object of `POST /split` for a storyboard, from the two settings as typed:
 * `{ baseUrl, model, apiKey: "" }`. An empty field means the default (`LOCAL_LLM_BASE_URL`,
 * `STORYBOARD_LLM_MODEL`) — what the panel shows again on its next open.
 *
 * The LLM has to be on this machine (`isLoopbackUrl`): anything else throws, before a request
 * is made, an `Error` whose `storyboard` is `true` and whose message names the host — never the
 * whole of what was typed. The key is always the empty string: this function takes none, so
 * nothing stored or typed can go out as one.
 */
export function storyboardLlm(baseUrl, model) {
  const base = text(baseUrl).trim() || LOCAL_LLM_BASE_URL;
  if (!isLoopbackUrl(base)) {
    let host = "";
    try {
      host = new URL(base).host;
    } catch {
      host = "";
    }
    const failure = new Error(
      `分鏡的 LLM 必須在這台機器上：Base URL 只接受 http://127.0.0.1 或 http://localhost（${host === "" ? "目前填的不是網址" : `目前填的是 ${host}`}）`,
    );
    failure.storyboard = true;
    throw failure;
  }
  return { baseUrl: base, model: text(model).trim() || STORYBOARD_LLM_MODEL, apiKey: "" };
}

/**
 * What the panel says when no storyboard came of 製作影片: the reason as it is, and where to
 * fix it. `err` is what `storyboardLlm` or `splitText` threw.
 * - The LLM's own trouble — a Base URL that is not this machine, or an answer of the server
 *   (it carries the HTTP status: the LLM is down, timed out, sent no usable plan, the model is
 *   not there): the pointer is to the two fields.
 * - Anything else is the ViVid server's own trouble — no answer at all, a Server URL that is
 *   not one, a 2xx that is not a plan: the pointer is to the Server URL.
 * Either way it says that nothing was cut mechanically in its place: there is no fallback.
 */
export function storyboardProblem(err) {
  const why = err instanceof Error && err.message !== "" ? err.message : String(err);
  const ofTheLlm = err?.storyboard === true || typeof err?.status === "number";
  const where = ofTheLlm
    ? `請到${STORYBOARD_SETTINGS}確認 Base URL（必須在這台機器上）和 Model，並確認那個模型已經在執行。`
    : "ViVid server 沒有正常回應：請到「設定」確認 Server URL，並確認 server 正在執行。";
  return `沒有產生分鏡：${why}\n${where}ViVid 不會改用機械切段。`;
}

/**
 * What follows 「分鏡好了…」 once a storyboard is on screen: to read the character bible first —
 * or, when the LLM gave none (`style` is empty), to check the scenes for it by hand.
 */
export function storyboardReview(style) {
  return text(style).trim() === ""
    ? "這次 LLM 沒有回傳角色設定：請展開「分鏡」，確認各段對同一個人物的描述一致。"
    : "請先看過上面的「角色設定」：每一段的 prompt 都會重複這些描述。";
}

// ---- 分鏡引擎 (brief 026): the browser's own model by default; the LLM on this machine is the advanced choice ----

/** 瀏覽器 WebGPU: a small model run by the extension itself (`createStoryboardHost`). No install, no key, no server LLM. */
export const SPLIT_ENGINE_WEBGPU = "webgpu";
/** 本機 LLM（進階）: the storyboard of brief 024 — `POST /split` with the two fields of the settings. */
export const SPLIT_ENGINE_LOCAL = "local";
/** The values of `#splitEngine`; the first one is what a fresh install starts with. */
export const SPLIT_ENGINES = [SPLIT_ENGINE_WEBGPU, SPLIT_ENGINE_LOCAL];
/** Where the choice is, as the panel names the place. */
export const SPLIT_ENGINE_SETTINGS = "「設定」裡的「分鏡引擎」";

/** The engine a value of `#splitEngine` (or of storage) means: the local LLM only when it says exactly that, the browser otherwise. */
export function splitEngineFor(value) {
  return value === SPLIT_ENGINE_LOCAL ? SPLIT_ENGINE_LOCAL : SPLIT_ENGINE_WEBGPU;
}

/**
 * The model the browser runs, by its id in the vendored WebLLM (`vendor/web-llm`, whose
 * `prebuiltAppConfig` lists it — a test checks): Qwen2.5 1.5B Instruct, 4-bit weights, f16.
 * About 1 GB to download on first use and about 1.6 GB of GPU memory at the default context.
 * It needs WebGPU's `shader-f16`. NOT RUN by the coding agent: no download, no generation.
 */
export const WEBGPU_MODEL = "Qwen2.5-1.5B-Instruct-q4f16_1-MLC";
/**
 * The context windows (tokens) the model is loaded with, smallest first: the one a text needs is
 * the first it fits in (`storyboardBudget`). WebLLM's default for this model is 4096 — a chapter
 * does not fit in that — and the model itself reads at most 32768. A larger window costs GPU
 * memory (about 28 KB a token for this model: ~0.9 GB at 32768), so none is taken before a
 * text asks for it.
 */
export const WEBGPU_CONTEXT_WINDOWS = [4096, 8192, 16384, 32768];
/** The same temperature the server asks an LLM for a scene plan with. */
export const WEBGPU_TEMPERATURE = 0.4;
/** A second, short turn for models that answered in prose: turn their own reply into the plan JSON. */
export const WEBGPU_REPAIR_SYSTEM =
  "Convert the assistant reply below into ONLY the requested JSON object. " +
  "Keep the storyboard it describes; do not refuse, do not explain, no code fences. " +
  "Use exactly these keys: style (string), characters (array of {name, description}), " +
  "scenes (array of {title, prompt, characters}):";
/** A shape pass for a plan that parsed but ignored the schema — common with a 1.5B model. */
export const WEBGPU_ENRICH_SYSTEM =
  "Rewrite the storyboard JSON below as a film-ready plan. Return ONLY JSON with keys " +
  "style, characters, scenes. `style` must be a non-empty paragraph naming every recurring " +
  "character's exact look. `characters` must list EVERY recurring person (at most 8) as " +
  "{name, description}, each description a concrete look (hair, clothes, age, distinguishing " +
  "detail), and no two people may share a name. Each scene's `prompt` must be ONE concrete " +
  "visual shot written in the SAME language as the source text: who is present, what they do, " +
  "the place, the light and the camera. Repeat the exact character descriptions for everyone " +
  "seen in the scene, and list their names in `characters`. Every scene must also carry " +
  "`source`: a short verbatim excerpt from the original text that this shot covers. " +
  "Never write dialogue, never just summarize the plot, no code fences:";

/** A parsed plan needs another pass when the character bible the image flow needs is missing. */
export function storyboardNeedsEnrichment(plan) {
  if (typeof plan?.style !== "string" || plan.style.trim() === "") {
    return true;
  }
  return !Array.isArray(plan.characters) || plan.characters.length === 0;
}

/** Characters written between two "still writing" notes to the panel. */
const WRITE_PROGRESS_CHARS = 80;
/** How much of an engine's own message is passed on. */
const MAX_ENGINE_MESSAGE = 300;

const MIN_SCENES = 3;
const MAX_SCENES = 20;
const CHARS_PER_SCENE = 1200;

/** The scene count asked for: one per ~1200 characters, between 3 and 20 — the browser asks for the whole text (the server's `/split` still tops out at 12). */
export function storyboardSceneCount(textLength) {
  return Math.min(MAX_SCENES, Math.max(MIN_SCENES, Math.round(textLength / CHARS_PER_SCENE)));
}

/**
 * The system prompt of the browser's storyboard: the server's own (`splitSystemPrompt("adapt")`
 * in `apps/server/src/llm.ts`), rule for rule and word for word — the character bible in
 * `style`, its descriptors repeated in every scene, the listed characters, the 18+ rule, a JSON
 * object and nothing else. One line differs, the last: the example scene shows its
 * `"characters"` array, because a small model copies the example sooner than it follows a rule.
 * A test holds every other line to the server's.
 */
export function webgpuSystemPrompt() {
  return `You are a storyboard artist who turns prose into short cinematic video scenes.
Read the text and produce a scene plan for a short video adaptation. Rules:
- 3 to 20 scenes, following the requested count: about one scene per 1200 characters, covering the whole text.
- Each scene: a short title (3-6 words) and ONE vivid English visual prompt, 1-2 sentences, describing
  people, action, setting, light and mood. Camera language welcome. No dialogue lines, no on-screen text.
- Keep recurring characters consistent: describe each one's key look once in "style", and
  repeat those key descriptors in every scene prompt where they appear.
- Also list the recurring characters (at most ${MAX_CAST}) in "characters": a short unique name and a one-sentence
  look for each. Give every scene a "characters" array too: the names, exactly as listed, of those seen in it.
- Skip passages with nothing visual (inner monologue, exposition); merge small beats.
- Mature content: if the text describes sex, nudity, or graphic violence, do NOT depict it.
  Replace such passages with a tasteful implied moment (a door closing, lights going out, a
  fade to the next morning) or skip them; merge the result with neighbouring beats. Never
  write sexual acts, arousal, or nudity into a scene; keep every scene filmable.
Return ONLY a JSON object, no code fences, no commentary:
{"style": "<one paragraph: overall look + recurring character descriptors>", "characters": [{"name": "...", "description": "..."}, ...],
 "scenes": [{"title": "...", "prompt": "...", "characters": ["<name>", ...], "source": "<a short verbatim excerpt from the text>"}, ...]}`;
}

/** The user message: the text, then the requested scene count — as the server writes it (`splitUserMessage`). */
export function webgpuUserMessage(mainText) {
  const source = text(mainText);
  return `${source}\n\nProduce about ${storyboardSceneCount(source.length)} scenes.`;
}

/**
 * Tokens a text is counted as, without the model's tokenizer (it lives in the engine, and the
 * window is chosen before the engine is loaded): one for every character outside ASCII (a CJK
 * character is about one token for Qwen), one for every three ASCII characters. Meant to err on
 * the high side; when it still falls short the engine says so and the next window is tried.
 */
export function estimateTokens(value) {
  let wide = 0;
  let narrow = 0;
  for (const character of text(value)) {
    if (character.codePointAt(0) > 0x7f) {
      wide += 1;
    } else {
      narrow += 1;
    }
  }
  return wide + Math.ceil(narrow / 3);
}

/**
 * What one storyboard of `mainText` asks of the model: the two messages, the room kept for the
 * answer (`replyTokens`, also the `max_tokens` of the request: a style paragraph, the character
 * list, and about 200 tokens a scene), the tokens all of it is counted as (`tokens`), and the
 * context window that holds them — `window`, the first of `WEBGPU_CONTEXT_WINDOWS` that is large
 * enough, or `undefined` when even the largest is not: the text is too long for this model.
 */
export function storyboardBudget(mainText) {
  const system = webgpuSystemPrompt();
  const user = webgpuUserMessage(mainText);
  const replyTokens = 700 + 200 * storyboardSceneCount(text(mainText).length);
  const tokens = estimateTokens(system) + estimateTokens(user) + replyTokens + 64;
  return { system, user, replyTokens, tokens, window: WEBGPU_CONTEXT_WINDOWS.find((size) => size >= tokens) };
}

/**
 * Pull the scene plan out of the model's reply — the server's `parseScenePlan`, ported (a test
 * feeds both the same replies): tolerant of code fences, prose around the JSON, scenes without a
 * title, characters that are not usable. `{ style, scenes: [{ title, prompt, characters? }],
 * characters? }`, the shape `POST /split` answers. Throws when no plan can be found.
 */
export function parseStoryboard(reply) {
  for (const block of jsonBlocks(text(reply))) {
    let plan;
    try {
      plan = JSON.parse(block);
    } catch {
      continue;
    }
    if (!isRecord(plan) || !Array.isArray(plan.scenes)) {
      continue;
    }
    const characters = listedCharacters(plan.characters);
    const scenes = [];
    for (const scene of plan.scenes) {
      if (!isRecord(scene) || typeof scene.prompt !== "string" || scene.prompt.trim() === "") {
        continue;
      }
      const title = typeof scene.title === "string" ? scene.title.trim() : "";
      const prompt = scene.prompt.trim();
      const seen = seenCharacters(scene.characters, prompt, characters);
      const source = typeof scene.source === "string" ? scene.source.trim().slice(0, 2000) : "";
      scenes.push({ title: title === "" ? `Scene ${scenes.length + 1}` : title, prompt, ...(source === "" ? {} : { source }), ...(seen.length > 0 ? { characters: seen } : {}) });
    }
    if (scenes.length > 0) {
      return { style: typeof plan.style === "string" ? plan.style.trim() : "", scenes, ...(characters.length > 0 ? { characters } : {}) };
    }
  }
  throw new Error("模型的回覆裡沒有可用的分鏡");
}

/** The `characters` of a reply, held to what can be used: a name and a look each, a name once (whatever its case), at most `MAX_CAST`. */
function listedCharacters(value) {
  const characters = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const name = isRecord(entry) && typeof entry.name === "string" ? entry.name.replace(/\s+/g, " ").trim() : "";
    const description = isRecord(entry) && typeof entry.description === "string" ? entry.description.trim() : "";
    if (name === "" || name.length > MAX_CAST_NAME_CHARS || description === "") {
      continue;
    }
    if (characters.some((listed) => listed.name.toLowerCase() === name.toLowerCase())) {
      continue;
    }
    characters.push({ name, description: description.slice(0, MAX_CAST_DESCRIPTION_CHARS).trim() });
    if (characters.length === MAX_CAST) {
      break;
    }
  }
  return characters;
}

/**
 * Which of the listed characters are in a scene: the names the scene gives (matched whatever
 * their case; one the plan does not list is dropped) — or, when it gives no list, those whose
 * name stands in its prompt.
 */
function seenCharacters(value, prompt, characters) {
  if (characters.length === 0) {
    return [];
  }
  if (!Array.isArray(value)) {
    return characters.filter((character) => mentionsName(prompt, character.name)).map((character) => character.name);
  }
  const seen = [];
  for (const entry of value) {
    const asked = typeof entry === "string" ? entry.replace(/\s+/g, " ").trim().toLowerCase() : "";
    const listed = characters.find((character) => character.name.toLowerCase() === asked);
    if (listed && !seen.includes(listed.name)) {
      seen.push(listed.name);
    }
  }
  return seen;
}

/** Whether `name` stands in `source`, whatever its case: an ASCII name as a word of its own, any other script as it is. */
function mentionsName(source, name) {
  if (!/^[\x20-\x7e]+$/.test(name)) {
    return source.toLowerCase().includes(name.toLowerCase());
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(source);
}

/** Every top-level `{...}` block of `source`, in order. Braces inside JSON strings do not count. */
function* jsonBlocks(source) {
  let from = 0;
  for (;;) {
    const start = source.indexOf("{", from);
    if (start === -1) {
      return;
    }
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let i = start; i < source.length; i += 1) {
      const ch = source[i];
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
      from = start + 1; // unbalanced from here (a stray brace in prose): try the next opening brace
    } else {
      yield source.slice(start, end + 1);
      from = end + 1;
    }
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The messages between the panel and the document the engine runs in, over `chrome.runtime.sendMessage`.
/** `target` of a request to the engine's document; it answers nothing else. */
export const STORYBOARD_HOST = "vivid-storyboard-host";
/** `target` of what that document tells the panel while it works. */
export const STORYBOARD_PANEL = "vivid-storyboard-panel";
/** `{ target: STORYBOARD_HOST, type: STORYBOARD_REQUEST, id, text }` → `{ ok: true, plan }` or `{ ok: false, code, error }`. */
export const STORYBOARD_REQUEST = "storyboard";
/** `{ target: STORYBOARD_PANEL, type: STORYBOARD_PROGRESS, id, phase, … }` — see `describeStoryboardProgress`. */
export const STORYBOARD_PROGRESS = "storyboard-progress";

/** The extension page the engine runs in: an offscreen document, so the model stays loaded while the panel is closed. */
export const OFFSCREEN_PAGE = "offscreen.html";
/**
 * Why Chrome is asked for that document. `chrome.offscreen`'s reasons (checked against
 * developer.chrome.com on 2026-12-30) name no reason for WebGPU or for running a model; this is
 * the one projects that compute off the page use, and — like every reason but AUDIO_PLAYBACK —
 * it sets no lifetime limit on the document.
 */
export const OFFSCREEN_REASON = "WORKERS";
export const OFFSCREEN_JUSTIFICATION = "Runs the storyboard model (WebLLM on WebGPU and WebAssembly) off the side panel, so it stays loaded while the panel is closed.";

/** An `Error` of the browser engine: `webgpu` is `true`, `code` says which kind — what `webgpuProblem` goes by. */
function engineFailure(code, message) {
  const failure = new Error(message);
  failure.webgpu = true;
  failure.code = code;
  return failure;
}

/** What went wrong, in the engine's own words, cut short. */
function engineReason(err) {
  const why = err instanceof Error && err.message !== "" ? err.message : typeof err === "string" && err !== "" ? err : "no reason given";
  return why.length > MAX_ENGINE_MESSAGE ? `${why.slice(0, MAX_ENGINE_MESSAGE)}…` : why;
}

/** WebLLM's own errors that mean "this browser or this GPU cannot run it", by name. */
const UNSUPPORTED_ERRORS = ["WebGPUNotAvailableError", "WebGPUNotFoundError", "ShaderF16SupportError", "FeatureSupportError"];

/**
 * The engine's side of the storyboard, as the offscreen document runs it (`offscreen.js`). Pure:
 * everything of the browser is handed in, so a test runs it with a fake engine.
 * - `gpu()` → `navigator.gpu` (or `undefined`);
 * - `loadFactory()` → resolves to WebLLM's `CreateMLCEngine` (the vendored bundle is only read
 *   when a storyboard is first asked for);
 * - `send(message)` → `chrome.runtime.sendMessage`, for the progress notes to the panel.
 *
 * `onMessage` is the listener for `chrome.runtime.onMessage`: it takes a `STORYBOARD_REQUEST`
 * addressed to `STORYBOARD_HOST`, keeps the channel open and answers `{ ok: true, plan }` or
 * `{ ok: false, code, error }` — it never throws, and never answers a message that is not its
 * own. `run` is the same without the channel.
 *
 * One storyboard at a time; the engine stays loaded between them, and is loaded again only when
 * a text needs a larger context window than the one it has. The model is said to be ready
 * (`phase: "ready"`) only after `CreateMLCEngine` has resolved.
 */
export function createStoryboardHost({ gpu, loadFactory, send }) {
  /** The engine in memory and the context window it was loaded with. */
  let loaded;
  let busy = false;

  const tell = (id, event) => {
    try {
      // Nobody listening (the panel was closed) is not an error: the work goes on.
      Promise.resolve(send({ target: STORYBOARD_PANEL, type: STORYBOARD_PROGRESS, id, ...event })).catch(() => {});
    } catch {
      // The same, for a `send` that throws at once.
    }
  };

  /** Stop before anything is downloaded when this browser cannot run the model at all. */
  async function checkGpu() {
    const api = gpu();
    if (!api || typeof api.requestAdapter !== "function") {
      throw engineFailure("webgpu-unsupported", "這個瀏覽器沒有 WebGPU（navigator.gpu 不存在）");
    }
    let adapter;
    try {
      adapter = await api.requestAdapter();
    } catch (err) {
      throw engineFailure("webgpu-unsupported", `WebGPU 找不到可用的顯示卡（${engineReason(err)}）`);
    }
    if (!adapter) {
      throw engineFailure("webgpu-unsupported", "WebGPU 找不到可用的顯示卡（requestAdapter 沒有回傳任何 adapter）");
    }
    if (typeof adapter.features?.has === "function" && !adapter.features.has("shader-f16")) {
      throw engineFailure("webgpu-unsupported", "這台電腦的 WebGPU 不支援 shader-f16，這個模型需要它");
    }
  }

  /** The engine, loaded with a context window of at least `window` tokens. */
  async function engineWith(window, id) {
    if (loaded && loaded.window >= window) {
      return loaded.engine;
    }
    if (loaded) {
      const old = loaded;
      loaded = undefined;
      try {
        await old.engine.unload();
      } catch {
        // It is being replaced either way.
      }
    }
    tell(id, { phase: "load", progress: 0, text: "" });
    try {
      const create = await loadFactory();
      const engine = await create(
        WEBGPU_MODEL,
        {
          initProgressCallback: (report) => {
            const progress = typeof report?.progress === "number" && report.progress >= 0 ? Math.min(1, report.progress) : 0;
            tell(id, { phase: "load", progress, text: text(report?.text).slice(0, MAX_ENGINE_MESSAGE) });
          },
        },
        { context_window_size: window },
      );
      loaded = { engine, window };
    } catch (err) {
      throw engineFailure(UNSUPPORTED_ERRORS.includes(err?.name) ? "webgpu-unsupported" : "load-failed", engineReason(err));
    }
    tell(id, { phase: "ready" });
    return loaded.engine;
  }

  /** One chat completion, streamed so the panel can be told it is alive. Resolves to the reply and why it ended. */
  async function write(engine, id, budget) {
    const stream = await engine.chat.completions.create({
      messages: [
        { role: "system", content: budget.system },
        { role: "user", content: budget.user },
      ],
      temperature: WEBGPU_TEMPERATURE,
      max_tokens: budget.replyTokens,
      // No `response_format: {type:"json_object"}` here: WebLLM's grammar matcher throws
      // "Cannot pass non-string to std::string" with some q4f16 models. The system prompt asks
      // for JSON and the tolerant parser below accepts fences and prose around the object.
      stream: true,
    });
    let content = "";
    let finish = "";
    let told = 0;
    for await (const chunk of stream) {
      const choice = chunk?.choices?.[0];
      if (typeof choice?.delta?.content === "string") {
        content += choice.delta.content;
      }
      if (typeof choice?.finish_reason === "string") {
        finish = choice.finish_reason;
      }
      if (content.length - told >= WRITE_PROGRESS_CHARS) {
        told = content.length;
        tell(id, { phase: "write", chars: told });
      }
    }
    return { content, finish };
  }

  async function storyboard(id, mainText) {
    await checkGpu();
    const budget = storyboardBudget(mainText);
    const tooLong = () =>
      engineFailure("too-long", `文字太長：這段文字大約要 ${budget.tokens} tokens，瀏覽器裡的模型一次最多讀 ${WEBGPU_CONTEXT_WINDOWS.at(-1)} tokens`);
    let size = budget.window;
    if (size === undefined) {
      throw tooLong();
    }
    let reply;
    let activeEngine;
    for (;;) {
      const engine = activeEngine = await engineWith(size, id);
      tell(id, { phase: "read" });
      try {
        reply = await write(engine, id, budget);
        break;
      } catch (err) {
        if (err?.name !== "ContextWindowSizeExceededError") {
          throw engineFailure("generation-failed", engineReason(err));
        }
        // The count was too low for this text: the next window up, if there is one.
        const held = loaded?.window ?? size;
        size = WEBGPU_CONTEXT_WINDOWS.find((larger) => larger > held);
        if (size === undefined) {
          throw tooLong();
        }
      }
    }
    let plan;
    try {
      plan = parseStoryboard(reply.content);
    } catch (first) {
      if (reply.finish === "length") {
        throw engineFailure("no-plan", "模型的回覆寫到長度上限就停了，分鏡不完整");
      }
      // A small model often answers in prose despite the JSON instruction. Ask it once, with its
      // own words in hand, to turn that answer into the plan object — no install, no key, no cost.
      if (reply.content.trim() !== "") {
        try {
          tell(id, { phase: "write", chars: reply.content.length });
          const fixed = await write(activeEngine, id, {
            system: WEBGPU_REPAIR_SYSTEM,
            user: reply.content.slice(0, 3000),
            replyTokens: budget.replyTokens,
          });
          plan = parseStoryboard(fixed.content);
        } catch {
          // The repair did not help; fall through to the diagnostic error below.
        }
      }
      if (plan === undefined) {
        const excerpt = reply.content.replace(/\s+/g, " ").trim().slice(0, 240);
        throw engineFailure("no-plan", `${engineReason(first)}${excerpt === "" ? "" : `；模型回覆片段：${excerpt}`}`);
      }
    }
    // A plan can parse yet ignore the schema: empty style/characters, or Chinese prose where
    // visual prompts were asked for. One more short turn rewrites the same beats into the shape
    // the character-image flow needs. Keep the original if the rewrite does not improve it.
    if (storyboardNeedsEnrichment(plan)) {
      try {
        tell(id, { phase: "write", chars: reply.content.length });
        const enriched = await write(activeEngine, id, {
          system: WEBGPU_ENRICH_SYSTEM,
          user: `原文：\n${mainText}\n\n分鏡 JSON：\n${JSON.stringify(plan).slice(0, 3000)}`,
          replyTokens: budget.replyTokens,
        });
        const better = parseStoryboard(enriched.content);
        if (!storyboardNeedsEnrichment(better)) {
          plan = better;
        }
      } catch {
        // The first plan stays: a Chinese summary is still a usable, editable storyboard.
      }
    }
    return plan;
  }

  async function run(message) {
    const id = typeof message?.id === "string" ? message.id : "";
    if (message?.type !== STORYBOARD_REQUEST || typeof message.text !== "string" || message.text.trim() === "") {
      return { ok: false, code: "bad-request", error: "分鏡引擎收到的不是一份文字" };
    }
    if (busy) {
      return { ok: false, code: "busy", error: "上一份分鏡還在產生中" };
    }
    busy = true;
    try {
      return { ok: true, plan: await storyboard(id, message.text) };
    } catch (err) {
      return { ok: false, code: typeof err?.code === "string" ? err.code : "generation-failed", error: engineReason(err) };
    } finally {
      busy = false;
    }
  }

  return {
    run,
    onMessage(message, _sender, sendResponse) {
      if (message?.target !== STORYBOARD_HOST) {
        return false; // not for this document: the channel is left alone
      }
      run(message).then(sendResponse);
      return true; // the answer comes later
    },
  };
}

/**
 * The panel's side: ask the engine's document for the storyboard of `mainText`. `ensureHost()`
 * makes sure that document is open, `send(message)` is `chrome.runtime.sendMessage`, and `id`
 * marks this request's progress notes. Resolves to the plan, `{ style, scenes, characters? }` —
 * what `splitText` resolves to. Rejects with an `Error` whose `webgpu` is `true` and whose
 * `code` says what failed (`webgpuProblem` turns it into what the panel shows).
 */
export async function webgpuStoryboard(mainText, { ensureHost, send, id }) {
  let answer;
  try {
    await ensureHost();
    answer = await send({ target: STORYBOARD_HOST, type: STORYBOARD_REQUEST, id, text: text(mainText) });
  } catch (err) {
    throw err?.webgpu === true ? err : engineFailure("host", `分鏡引擎沒有啟動（${engineReason(err)}）`);
  }
  if (answer?.ok === true && Array.isArray(answer.plan?.scenes)) {
    return answer.plan;
  }
  if (answer?.ok === false && typeof answer.error === "string") {
    throw engineFailure(typeof answer.code === "string" ? answer.code : "generation-failed", answer.error);
  }
  throw engineFailure("host", "分鏡引擎沒有回應");
}

/** An `Error` for the panel's own half of the engine (`ensureHost`): this Chrome cannot open the engine's document. */
export function webgpuHostProblem(message) {
  return engineFailure("host", message);
}

/**
 * What the panel says when the browser engine gave no storyboard: the reason as it is, what to
 * do about it, and where the other engine is. `err` is what `webgpuStoryboard` threw. Whatever
 * the reason, nothing was cut mechanically in its place: there is no fallback.
 */
export function webgpuProblem(err) {
  const why = err instanceof Error && err.message !== "" ? err.message : String(err);
  const other = `到${SPLIT_ENGINE_SETTINGS}改選「本機 LLM（進階）」`;
  let where;
  switch (err?.code) {
    case "webgpu-unsupported":
      where = `這台電腦的瀏覽器不能用 WebGPU 產生分鏡：請${other}。`;
      break;
    case "load-failed":
    case "host":
      where = `瀏覽器裡的模型沒有載入成功：第一次使用要下載約 1 GB，請確認網路和磁碟空間後再按一次「製作影片」；也可以${other}。`;
      break;
    case "too-long":
      where = `請縮短文字後再按一次「製作影片」；較長的文字可以${other}。`;
      break;
    default:
      where = `可以再按一次「製作影片」重試；也可以${other}。`;
  }
  return `沒有產生分鏡：${why}\n${where}ViVid 不會改用機械切段。`;
}

/** What stands under 製作影片 (整章) before there is a plan, for the chosen engine. */
export function storyboardNote(engine) {
  return splitEngineFor(engine) === SPLIT_ENGINE_LOCAL ? STORYBOARD_NOTE : WEBGPU_NOTE;
}

/** The status line as a storyboard is asked for, for the chosen engine. */
export function storyboardWaiting(engine) {
  return splitEngineFor(engine) === SPLIT_ENGINE_LOCAL ? STORYBOARD_WAITING : WEBGPU_WAITING;
}

export const WEBGPU_NOTE =
  "產生分鏡會由瀏覽器裡的小模型讀全文（WebGPU：免安裝、不需要 key，也不花錢）；第一次使用要下載約 1 GB 的模型，之後存在瀏覽器裡。影片要等你按下「開始生成」才開始計費。";
export const WEBGPU_WAITING = "產生分鏡中…（正在準備瀏覽器裡的模型；第一次使用要下載約 1 GB，下載完之前模型還不能用）";

/**
 * The status line for one progress note of the engine — `message` is what arrived over
 * `chrome.runtime.onMessage`, `id` the request the panel is waiting for. `""` for anything that
 * is not a note about that request: nothing is shown for it.
 * - `load`: the model is being downloaded or read from the browser's cache — a percentage and
 *   WebLLM's own line. Never "ready": that is a note of its own, sent once the engine exists.
 * - `ready`, `read`: the model is loaded and is reading the text.
 * - `write`: it is writing the plan, and how much it has written.
 */
export function describeStoryboardProgress(message, id) {
  if (message?.target !== STORYBOARD_PANEL || message.type !== STORYBOARD_PROGRESS || message.id !== id) {
    return "";
  }
  switch (message.phase) {
    case "load": {
      const percent = Math.round((typeof message.progress === "number" && message.progress > 0 ? Math.min(1, message.progress) : 0) * 100);
      const detail = text(message.text).trim().slice(0, MAX_ENGINE_MESSAGE);
      return `載入瀏覽器裡的模型中… ${percent}%（第一次使用要下載約 1 GB；模型還沒準備好）${detail === "" ? "" : `\n${detail}`}`;
    }
    case "ready":
      return "模型已載入，正在讀全文、整理角色設定…";
    case "read":
      return "模型正在讀全文、整理角色設定…（文字越長越久）";
    case "write":
      return `模型正在寫分鏡…（已寫出 ${typeof message.chars === "number" ? message.chars : 0} 個字元）`;
    default:
      return "";
  }
}

// ---- 分鏡方式: lazy (no LLM, no key) or the user's own LLM ----------------------------------------
// (Not used by the panel since brief 024: the owner rejected the mechanical cut. Kept, like `/split-lazy`.)

/** 懶人: the server cuts the text into scenes itself (`POST /split-lazy`). No LLM, no key. */
export const SPLIT_LAZY = "lazy";
/** 智慧: one call to the user's own text LLM (`POST /split`), as before. */
export const SPLIT_LLM = "llm";
/** The values of the 分鏡方式 setting; the first one is what a fresh install starts with. */
export const SPLIT_MODES = [SPLIT_LAZY, SPLIT_LLM];
/**
 * Scenes in a lazy plan: what one `/batches` takes (the server's own cap for `/split-lazy` is
 * higher, 24 — a plan that long could not be generated in one go).
 */
export const LAZY_PLAN_SCENES = 20;
/** Characters of text per lazy scene — the server's default, repeated here for what the popup says about it. */
export const LAZY_CHARS_PER_SCENE = 240;
/** What the server takes as `charsPerScene` — its range, repeated here so that nothing it would refuse is sent. */
export const LAZY_CHARS_PER_SCENE_RANGE = { min: 40, max: 52000 };
/**
 * How much longer a lazy scene's prompt is than its text: the server appends a blank line and a
 * fixed shot description to every scene (its `LAZY_PROMPT_OVERHEAD`, repeated here). A scene
 * that must fit a model's prompt limit may hold that many characters fewer.
 */
export const LAZY_PROMPT_OVERHEAD = 185;

/**
 * (Not used by the popup since brief 018: it has no such setting.)
 * The 分鏡方式 of an install: what it stored, else lazy for a fresh install and the LLM for one
 * that has stored anything at all — it was set up before lazy mode existed, and keeps the LLM
 * it has until the user switches. `saved` is what `chrome.storage.local` returned.
 */
export function splitModeFor(saved) {
  const entries = saved !== null && typeof saved === "object" ? saved : {};
  if (SPLIT_MODES.includes(entries.splitMode)) {
    return entries.splitMode;
  }
  const used = Object.entries(entries).some(([key, value]) => key !== "splitMode" && value !== undefined && value !== null && value !== "");
  return used ? SPLIT_LLM : SPLIT_LAZY;
}

/**
 * Characters of text per scene for a model whose prompt may be `promptMax` characters long:
 * what is left of the limit once the shot description is appended (`LAZY_PROMPT_OVERHEAD`), so
 * the finished prompt is never over it — rounded down, and never more than the server takes.
 * `undefined` when there is no usable limit: none reported, not a number, or one so small that
 * no scene fits beside the shot description. The server then keeps its own default.
 */
export function sceneCharsFor(promptMax) {
  if (typeof promptMax !== "number" || !Number.isFinite(promptMax)) {
    return undefined;
  }
  const chars = Math.floor(promptMax) - LAZY_PROMPT_OVERHEAD;
  const { min, max } = LAZY_CHARS_PER_SCENE_RANGE;
  return chars < min ? undefined : Math.min(chars, max);
}

/**
 * The body of `POST /split-lazy`: the text and a scene count — and, when the model that will
 * generate reports the longest prompt it takes (`promptMax`, from `promptMaxFor`), how much text
 * a scene may hold to fill it (`charsPerScene`, from `sceneCharsFor`). Without such a limit the
 * field is not there at all and the server cuts as it always did. No LLM settings are read
 * here, so no key can go out with it, whatever is stored. One scene more than a plan holds is
 * asked for: if it comes back, the text went on past the plan (`splitLazy`).
 */
export function buildLazySplitBody(mainText, promptMax = undefined) {
  if (text(mainText).trim() === "") {
    throw new Error("請先抓取或貼上文字");
  }
  const charsPerScene = sceneCharsFor(promptMax);
  return { text: text(mainText), maxScenes: LAZY_PLAN_SCENES + 1, ...(charsPerScene === undefined ? {} : { charsPerScene }) };
}

/** Consecutive failed polls that are tolerated; one more and `pollUntilDone` gives up. */
export const MAX_POLL_ERRORS = 5;
/** Extra polls after success, waiting for a late-settled cost. */
export const MAX_COST_POLLS = 10;

const DEFAULT_INTERVAL_MS = 3000;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The popup fields kept in `chrome.storage.local`: the element id is the storage key, so an
 * id in these lists is never renamed. The settings are the server, the Higgsfield credential,
 * the two things a clip can be asked for, — for a generation by login — the model and whether
 * the character reference image goes along, and — since brief 024 — where the local text LLM
 * of the storyboard is and which model it is asked for (`llmBaseUrl`, `llmModel`: the names
 * they had before brief 018 retired them; no key goes with them). Since brief 026 `splitEngine`
 * says which engine writes the storyboard: nothing stored means the browser's (`splitEngineFor`).
 * Since brief 023 `duration` is a setting in name only: the clip length is measured from each
 * scene's text (`durationForChars`), the element of that id is a read-only display, and the
 * popup neither restores nor saves it. The id and the key keep their place in this list.
 */
export const SETTINGS_FIELDS = ["serverUrl", "higgsfieldKey", "duration", "resolution", "higgsfieldModel", "useCharacter", "splitEngine", "llmBaseUrl", "llmModel"];
/** The draft in the main view: the text, 補充說明 and the 快速單支 switch. */
export const DRAFT_FIELDS = ["mainText", "notes", "quickSingle"];
export const PERSISTED = [...SETTINGS_FIELDS, ...DRAFT_FIELDS];
/**
 * Storage keys an earlier version wrote and the popup no longer reads. It deletes them on
 * opening, so nothing of a removed feature stays behind — least of all a key in plain text
 * with no field left to show or clear it.
 * - brief 010: the translation card's draft and target language.
 * - brief 018 (Higgsfield only): the provider and model that were chosen, 分鏡方式, the text
 *   LLM's key and 18+ handling, and the video key pika and fal shared.
 * (Brief 018 also retired `llmBaseUrl` and `llmModel`. Brief 024 made them settings again —
 * the local LLM of the storyboard — so they are no longer here. The LLM's key stays retired:
 * the storyboard takes none.)
 */
export const RETIRED_KEYS = [
  "translationDraft",
  "defaultTargetLang",
  "provider",
  "model",
  "splitMode",
  "apiKey",
  "llmApiKey",
  "llmMature",
];

/**
 * What the stored settings of an install mean to the Higgsfield-only popup: `saved` is what
 * `chrome.storage.local` returned, the answer holds the `PERSISTED` fields worth restoring and
 * nothing else. A retired key is not looked at, whatever it says — an install left on the local
 * provider, on another model or on a cloud LLM's key opens without them. The storyboard's LLM
 * address and model come back as they were typed (what is wrong with one is said when a plan is
 * asked for — `storyboardLlm` — never swapped for another silently). A clip length or resolution
 * chosen for another provider is kept only where Wan 3.0 takes it (`HIGGSFIELD_LIMITS`);
 * otherwise the popup's default stands.
 */
export function usableSettings(saved) {
  const entries = saved !== null && typeof saved === "object" ? saved : {};
  const kept = {};
  for (const key of PERSISTED) {
    const value = entries[key];
    if (typeof value !== "string" || value === "") {
      continue;
    }
    if (key === "duration") {
      const seconds = Number(value);
      if (!(seconds >= HIGGSFIELD_LIMITS.minDurationSec && seconds <= HIGGSFIELD_LIMITS.maxDurationSec)) {
        continue;
      }
    }
    if (key === "resolution" && !HIGGSFIELD_LIMITS.resolutions.includes(value)) {
      continue;
    }
    if (key === "higgsfieldModel" && !isModelId(value)) {
      continue;
    }
    if (key === "splitEngine" && !SPLIT_ENGINES.includes(value)) {
      continue; // not an engine there is: the page's default stands
    }
    kept[key] = value;
  }
  return kept;
}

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
 * What a generation goes out with: the Higgsfield login the server holds, or the credential of
 * the settings. `status` is what `authStatus` resolved to just now (`undefined` when the server
 * could not be asked — an older one, or one on another machine); `apiKey` is the credential
 * field as typed.
 *
 * - Logged in: `{ login: true }`. The credential is not part of the answer, so a key that is
 *   still saved from before cannot go out in the login's place — to use it, log out.
 * - Not logged in, a credential typed: `{ login: false, apiKey }`.
 * - Neither: throws an `Error` saying `NEED_LOGIN_OR_KEY`, whose `needsCredential` is `true`,
 *   so the popup can open the settings instead of sending anything.
 */
export function generationAuth(status, apiKey) {
  if (status?.authenticated === true) {
    return { login: true };
  }
  const key = text(apiKey).trim();
  if (key === "") {
    const failure = new Error(NEED_LOGIN_OR_KEY);
    failure.needsCredential = true;
    throw failure;
  }
  return { login: false, apiKey: key };
}

/**
 * The `request` of a generation, from the popup's form fields, validating as it goes. The model
 * is always `HIGGSFIELD_MODEL`. `fields` is `{ prompt, duration, resolution }` (strings as
 * typed, or a number for the duration); anything else in it is ignored. An empty duration or
 * resolution is left out so the adapter's default applies; a duration outside 2–30 s or a
 * resolution Wan 3.0 does not have stops here, before anything is sent.
 */
function buildRequest(fields) {
  const input = fields ?? {};
  const prompt = text(input.prompt).trim();
  if (prompt === "") {
    throw new Error("請輸入本文或補充說明");
  }

  const request = { model: HIGGSFIELD_MODEL, prompt };
  const duration = text(input.duration).trim();
  if (duration !== "") {
    const seconds = Number(duration);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error("duration must be a positive number of seconds");
    }
    if (seconds < HIGGSFIELD_LIMITS.minDurationSec || seconds > HIGGSFIELD_LIMITS.maxDurationSec) {
      throw new Error(`Higgsfield（Wan 3.0）每段秒數必須在 ${HIGGSFIELD_LIMITS.minDurationSec} 到 ${HIGGSFIELD_LIMITS.maxDurationSec} 秒之間`);
    }
    request.durationSec = seconds;
  }
  const resolution = text(input.resolution).trim();
  if (resolution !== "") {
    if (!HIGGSFIELD_LIMITS.resolutions.includes(resolution)) {
      throw new Error(`Higgsfield（Wan 3.0）的解析度只有 ${HIGGSFIELD_LIMITS.resolutions.join("、")}`);
    }
    request.resolution = resolution;
  }
  return request;
}

/**
 * Map the popup's form fields onto the body of `POST /generate` for a generation by credential,
 * validating as it goes. The provider is always Higgsfield and the model always
 * `HIGGSFIELD_MODEL`: neither is an argument, so nothing typed or stored can send a request
 * anywhere else. `apiKey` is the Higgsfield credential, `keyId:secret`, and is always part of
 * the body — this function has no keyless path (a generation by login is built by
 * `buildLoginGenerateBody`). `fields` is read as `buildRequest` reads it.
 * Throws an `Error` with a user-facing message when something is missing or malformed; the
 * message never quotes the key.
 */
export function buildGenerateBody(apiKey, fields) {
  const key = text(apiKey).trim();
  if (key === "") {
    throw new Error("API key is required");
  }
  if (!isHiggsfieldKey(key)) {
    throw new Error("Higgsfield 憑證格式不對：應為 keyId:secret（key id、冒號、key secret，中間沒有空白）");
  }
  return { provider: HIGGSFIELD, apiKey: key, request: buildRequest(fields) };
}

/**
 * The body of `POST /generate` for a generation by the Higgsfield login the server holds:
 * `{ provider, request }` — the same provider and the same validated request as
 * `buildGenerateBody`, and no `apiKey` field at all. Takes no credential, so none can be in it.
 * The server generates through the account (it has no resolution to set); without a login
 * there, it refuses the request. What only a login can be told goes in `account`, and only
 * when it is not the default (`accountChoice`): `fields.accountModel` and `fields.characterImage`.
 */
export function buildLoginGenerateBody(fields) {
  const body = { provider: HIGGSFIELD, request: buildRequest(fields) };
  const account = accountChoice(fields);
  return account === undefined ? body : { ...body, account };
}

/** The body for `auth` (what `generationAuth` answered): by login, or by the credential it holds. */
export function buildBodyFor(auth, fields) {
  return auth?.login === true ? buildLoginGenerateBody(fields) : buildGenerateBody(auth?.apiKey, fields);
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
 *   a success into an error. `options.maxCostPolls` changes the 10 — `0` for a provider that
 *   never reports a cost.
 */
export async function pollUntilDone(baseUrl, id, fetchImpl = fetch, options = {}) {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const onUpdate = options.onUpdate;
  const maxCostPolls = options.maxCostPolls ?? MAX_COST_POLLS;
  const url = `${serverBase(baseUrl)}/jobs/${encodeURIComponent(id)}`;
  const started = Date.now();
  let errors = 0;
  let costPolls = 0;
  let succeeded;

  for (;;) {
    if (succeeded) {
      if (typeof succeeded.costUsd === "number" || costPolls >= maxCostPolls) {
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
 * `POST {baseUrl}/split` with `{ text, llm: { baseUrl, model, apiKey? }, mature? }`: one call to
 * a text LLM. The panel's storyboard sends `storyboardLlm`'s object — this machine, `apiKey: ""`;
 * `buildLlm` makes the object for a cloud LLM with its key, which the panel does not offer.
 * Resolves to the scene plan, `{ style, scenes: [{ title, prompt, characters? }], characters? }`:
 * `style` is the overall look and the recurring characters' descriptors — the character bible the
 * panel shows; `characters` (brief 025) lists them, `[{ name, description }]`, and a scene's
 * `characters` names those seen in it. Both are there only when the LLM gave them.
 */
export async function splitText(baseUrl, body, fetchImpl = fetch) {
  return postPlan(`${serverBase(baseUrl)}/split`, body, fetchImpl);
}

/**
 * `POST {baseUrl}/split-lazy` with the body of `buildLazySplitBody`: the server cuts the text
 * into scenes itself — no LLM is called and no key is sent. Resolves to `{ style, scenes,
 * truncated }`: the plan, held to `LAZY_PLAN_SCENES` scenes, and whether the text went on
 * after the last of them (the rest of it is in no scene).
 */
export async function splitLazy(baseUrl, body, fetchImpl = fetch) {
  const plan = await postPlan(`${serverBase(baseUrl)}/split-lazy`, body, fetchImpl);
  return {
    style: typeof plan.style === "string" ? plan.style : "",
    scenes: plan.scenes.slice(0, LAZY_PLAN_SCENES),
    truncated: plan.scenes.length > LAZY_PLAN_SCENES,
  };
}

async function postPlan(url, body, fetchImpl) {
  const plan = await call(fetchImpl, url, { method: "POST", headers: JSON_POST, body: JSON.stringify(body) });
  if (!Array.isArray(plan.scenes)) {
    throw new Error("server did not return a scene plan");
  }
  return plan;
}

/**
 * `POST {baseUrl}/batches` with `{ provider, apiKey?, model?, scenes: [{ prompt, durationSec?,
 * resolution?, characters? }] }` — no `apiKey` for a batch by login, and `characters` (the names
 * of those in the scene that have an image: `sceneCast`) only for one. Resolves to the new batch, `{ id, scenes: [{ id, status, error? }] }` —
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
 * `POST {baseUrl}/batches/{id}/scenes/{sceneId}` with `{ prompt?, durationSec? }`: generate that
 * scene again. Resolves to the scene, `{ id, status, error? }`. The server drops the stitched video.
 * `durationSec` is what the popup measured from the prompt as it is now (brief 023). The server
 * of v16 reads the prompt only and gives the new clip the length the scene was first sent with:
 * the field is there for a server that takes it.
 */
export async function regenerateScene(baseUrl, id, sceneId, body, fetchImpl = fetch) {
  return call(fetchImpl, `${batchUrl(baseUrl, id)}/scenes/${encodeURIComponent(sceneId)}`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify(body ?? {}),
  });
}

/**
 * `DELETE {baseUrl}/batches/{id}/scenes/{sceneId}`: remove that scene from the batch. With a
 * local provider a scene that has not started is dropped from the queue as well.
 */
export async function deleteScene(baseUrl, id, sceneId, fetchImpl = fetch) {
  return call(fetchImpl, `${batchUrl(baseUrl, id)}/scenes/${encodeURIComponent(sceneId)}`, {
    method: "DELETE",
    headers: { Accept: "application/json" },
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
 * model, Higgsfield's is whatever its bill says (`costNote`), and an empty or malformed
 * duration leaves the length to the provider.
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

// ---- Local generation: time, not money --------------------------------------------------------

/**
 * Warm wall time of one clip on a DGX Spark at 1280×704 — the two benchmark figures frozen by
 * brief 013, the same ones as `packages/providers/src/comfy.ts` (a test keeps the two in step).
 * Not measured by this project: everything derived from them is an estimate (估計).
 */
export const LOCAL_BENCHMARK = {
  fps: 24,
  maxFrames: 121,
  points: [
    { frames: 49, seconds: 330 },
    { frames: 121, seconds: 848 },
  ],
};

/** Beyond three times the estimate, the popup waits this much longer: the first clip also loads the model. */
const LOCAL_WAIT_SLACK_MS = 30 * 60 * 1000;

/**
 * How long generating `scenes` (the plan's scene list; only its length counts) locally is
 * expected to take, at `durationSec` seconds each: `{ label: "估計", clips, frames, clipSec,
 * perClipSec, totalSec }`. A clip is at most 121 frames (5 s); an empty duration means that
 * full length. `undefined` for a provider that is not local, or a malformed duration.
 */
export function estimateTime(scenes, provider, durationSec) {
  if (!isLocal(provider) || !Array.isArray(scenes)) {
    return undefined;
  }
  const { fps, maxFrames, points } = LOCAL_BENCHMARK;
  const duration = text(durationSec).trim();
  let frames = maxFrames;
  if (duration !== "") {
    const seconds = Number(duration);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return undefined;
    }
    // Wan makes 4k+1 frames.
    frames = Math.min(maxFrames, Math.max(5, Math.round((seconds * fps) / 4) * 4 + 1));
  }
  // The line through the two benchmark points; below the first, a straight scale-down of it.
  const [low, high] = points;
  const perClipSec =
    frames <= low.frames
      ? Math.round((low.seconds * frames) / low.frames)
      : Math.round(low.seconds + ((frames - low.frames) * (high.seconds - low.seconds)) / (high.frames - low.frames));
  return {
    label: "估計",
    clips: scenes.length,
    frames,
    clipSec: (frames - 1) / fps,
    perClipSec,
    totalSec: perClipSec * scenes.length,
  };
}

/** Seconds as 「14 分鐘」 or 「1 小時 25 分鐘」, to the nearest minute (anything above zero is at least one). */
export function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "0 分鐘";
  }
  const minutes = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) {
    return `${minutes} 分鐘`;
  }
  return rest === 0 ? `${hours} 小時` : `${hours} 小時 ${rest} 分鐘`;
}

/**
 * What the confirm step shows for a local plan instead of a price:
 * 「本機・$0・預估時間（估計）：6 段 × 約 14 分鐘 ≈ 1 小時 25 分鐘」. `""` without an estimate.
 */
export function describeTime(estimate) {
  if (!estimate) {
    return "";
  }
  const each = formatDuration(estimate.perClipSec);
  return `本機・$0・預估時間（${estimate.label}）：${estimate.clips} 段 × 約 ${each} ≈ ${formatDuration(estimate.totalSec)}`;
}

/**
 * How long the popup keeps waiting before it says so: `defaultMs` for a cloud job; for a
 * local one three times the estimate plus half an hour, and never less than `defaultMs`.
 */
export function waitBudgetMs(estimate, defaultMs) {
  if (!estimate) {
    return defaultMs;
  }
  return Math.max(defaultMs, estimate.totalSec * 3 * 1000 + LOCAL_WAIT_SLACK_MS);
}

// ---- Local models: loaded by Hugging Face link --------------------------------------------------

/**
 * `GET {baseUrl}/models`. Resolves to `{ configured, modelsDir?, families: [{ id, label, repos,
 * totalBytes, installed?, files? }], download }` — what the server can run locally, which of it
 * is on disk, and the download that is running (or how the last one ended; `null` for none).
 */
export async function listModels(baseUrl, fetchImpl = fetch) {
  const info = await call(fetchImpl, `${serverBase(baseUrl)}/models`);
  if (!Array.isArray(info.families)) {
    throw new Error("server did not return a model list");
  }
  return info;
}

/**
 * `POST {baseUrl}/models/download` with `{ url }` — a Hugging Face model link. Resolves to the
 * download, `{ id, model, status, receivedBytes, totalBytes, … }`: `downloading`, or `done`
 * at once when the model was already there. Rejects with the server's message for a link that
 * is not one, a model that is not supported, or a server without a models directory.
 */
export async function downloadModel(baseUrl, url, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/models/download`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify({ url: text(url).trim() }),
  });
  const download = answer.download;
  if (download === null || typeof download !== "object" || typeof download.status !== "string") {
    throw new Error("server did not return a download");
  }
  return download;
}

/** `DELETE {baseUrl}/models/download`: stop the running download. Resolves to `{ ok, cancelled, download }`. */
export async function cancelModelDownload(baseUrl, fetchImpl = fetch) {
  return call(fetchImpl, `${serverBase(baseUrl)}/models/download`, { method: "DELETE", headers: { Accept: "application/json" } });
}

/** Bytes as 「18.1 GB」 / 「620 MB」 (decimal units, like Hugging Face's own file sizes). */
export function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "0 MB";
  }
  if (bytes >= 1e9) {
    return `${(bytes / 1e9).toFixed(1)} GB`;
  }
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/**
 * One line for a download as the server reports it: progress with speed and time left while it
 * runs (the time is an estimate, and says so), then how it ended. `""` for no download.
 */
export function describeDownload(download) {
  if (download === null || typeof download !== "object") {
    return "";
  }
  const received = formatBytes(download.receivedBytes);
  const total = formatBytes(download.totalBytes);
  if (download.status === "downloading") {
    const percent = download.totalBytes > 0 ? Math.min(100, Math.floor((download.receivedBytes / download.totalBytes) * 100)) : 0;
    let line = `下載中：${received} / ${total}（${percent}%）`;
    if (typeof download.bytesPerSec === "number" && download.bytesPerSec > 0) {
      line += `・${formatBytes(download.bytesPerSec)}/s`;
    }
    if (typeof download.etaSec === "number") {
      line += `・剩餘約 ${formatDuration(download.etaSec)}（估計）`;
    }
    return line;
  }
  if (download.status === "done") {
    return download.totalBytes > 0 ? `下載完成：${total}` : "模型已經在這台機器上，沒有重新下載";
  }
  if (download.status === "cancelled") {
    return `已取消：已下載的 ${received} 留在磁碟上，再按「下載」會從那裡接續`;
  }
  if (download.status === "failed") {
    return `下載失敗：${text(download.error) || "no error reported"}（已下載的部分會保留，再按「下載」接續）`;
  }
  return "";
}

/**
 * What the settings say about the local models, one line per family: installed (and so usable),
 * or what is missing. `info` is the answer of `listModels`.
 */
export function describeModels(info) {
  const families = Array.isArray(info?.families) ? info.families : [];
  const lines = [];
  if (info?.configured !== true) {
    lines.push("這個 server 沒有設定模型資料夾（COMFY_MODELS_DIR），不能從這裡下載模型。");
  }
  for (const family of families) {
    if (family === null || typeof family !== "object") {
      continue;
    }
    const size = formatBytes(family.totalBytes);
    if (info?.configured !== true) {
      lines.push(`${family.id}：支援（約 ${size}）`);
    } else if (family.installed === true) {
      lines.push(`${family.id}：已安裝，可以使用`);
    } else {
      const files = Array.isArray(family.files) ? family.files : [];
      const missing = files.filter((file) => file?.present !== true).length;
      lines.push(`${family.id}：尚未安裝（缺 ${missing} / ${files.length} 個檔案，整組約 ${size}）`);
    }
  }
  return lines.join("\n");
}

// ---- Higgsfield account: a login the server holds ------------------------------------------------

/** How often the settings look again while a login is under way in another tab. */
export const AUTH_POLL_MS = 2000;
/** How long they keep looking: as long as the server keeps a login's state. */
export const AUTH_WAIT_MS = 10 * 60 * 1000;

/**
 * `GET {baseUrl}/auth/start`. Resolves to `{ url, state }`: the authorization page to open in
 * a tab, and the state of this login. The URL comes from the server and is opened as it is, so
 * it is held to `https://` here — nothing else is ever handed to `chrome.tabs.create`.
 */
export async function startLogin(baseUrl, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/auth/start`);
  let url;
  try {
    url = new URL(text(answer.url));
  } catch {
    url = undefined;
  }
  if (url?.protocol !== "https:" || typeof answer.state !== "string" || answer.state === "") {
    throw new Error("server did not return a login URL");
  }
  return { url: url.href, state: answer.state };
}

/**
 * `GET {baseUrl}/auth/status`. Resolves to `{ authenticated, expiresAt? }` — whether the server
 * holds a Higgsfield login, and until when its current token lasts. The tokens themselves never
 * come to the browser: there is no field for one.
 */
export async function authStatus(baseUrl, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/auth/status`);
  const status = { authenticated: answer.authenticated === true };
  if (status.authenticated && typeof answer.expiresAt === "string") {
    status.expiresAt = answer.expiresAt;
  }
  return status;
}

/** `POST {baseUrl}/auth/logout`. Resolves to `{ ok, revoked }`: the server has forgotten the login, and whether Higgsfield revoked it. */
export async function logout(baseUrl, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/auth/logout`, { method: "POST", headers: { Accept: "application/json" } });
  return { ok: answer.ok === true, revoked: answer.revoked === true };
}

/**
 * Why a login started on `serverUrl` could not finish, or `""`. The authorization page sends
 * the browser back to the `redirect_uri` inside `loginUrl` — one fixed address on this machine.
 * When the server in use is not the one listening there (another port, another machine), the
 * redirect would land on nothing: better said before a tab is opened than found out after.
 */
export function loginRedirectProblem(serverUrl, loginUrl) {
  let redirect;
  let server;
  try {
    redirect = new URL(new URL(text(loginUrl)).searchParams.get("redirect_uri") ?? "");
    server = new URL(text(serverUrl).trim());
  } catch {
    return ""; // nothing to compare: the server knows its own redirect
  }
  const port = (url) => url.port || (url.protocol === "https:" ? "443" : "80");
  const same = redirect.protocol === server.protocol && port(redirect) === port(server) && isLoopbackUrl(redirect.href) && isLoopbackUrl(server.href);
  return same ? "" : `帳號登入完成後，瀏覽器會回到 ${redirect.origin}，但目前的 Server URL 是 ${server.origin}：登入只支援在這台機器上、以 ${redirect.origin} 執行的 server。`;
}

/** The account line of the settings: 「已登入」 with how long the current token lasts, or 「尚未登入」. */
export function describeAccount(status, now = Date.now()) {
  if (status?.authenticated !== true) {
    return "尚未登入";
  }
  const until = typeof status.expiresAt === "string" ? Date.parse(status.expiresAt) : Number.NaN;
  if (!Number.isFinite(until) || until <= now) {
    return "已登入";
  }
  return `已登入（目前的 token 約 ${formatDuration((until - now) / 1000)}後到期）`;
}

// ---- The tools of the Higgsfield login (brief 020): model, credits, character image ---------------

/** The model of a generation by login when none is chosen: Higgsfield picks. Never sent — it is the server's default. */
export const ACCOUNT_MODEL_AUTO = "auto";
/** The largest character reference image: 10 MB — the server's limit, checked here before anything is sent. */
export const MAX_CHARACTER_BYTES = 10 * 1024 * 1024;

/** A model id as the server takes one: visible ASCII, no spaces, at most 100 characters. */
export function isModelId(value) {
  return typeof value === "string" && /^[\x21-\x7e]{1,100}$/.test(value);
}

/**
 * The `account` of a body that generates (or quotes) with the login, from the form fields:
 * `{ model?, image? }`, or `undefined` when there is nothing to say — the model is `auto` (or
 * empty) and the character image is off. So a request with the defaults is exactly what it was
 * before there was anything to choose. A model id that is not one throws, before anything is sent.
 */
export function accountChoice(fields) {
  const model = text(fields?.accountModel).trim();
  const account = {};
  if (model !== "" && model !== ACCOUNT_MODEL_AUTO) {
    if (!isModelId(model)) {
      throw new Error("模型代號格式不對：請在設定重新選擇模型");
    }
    account.model = model;
  }
  if (fields?.characterImage === true) {
    account.image = true;
  }
  return Object.keys(account).length === 0 ? undefined : account;
}

/** A prompt limit as a model reports one: a number of characters, 1 or more. */
function isPromptMax(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 1;
}

/**
 * `GET {baseUrl}/mcp/models`. Resolves to the video models the logged-in account can generate
 * with, `[{ id, purpose }]` — what the server read from Higgsfield, held to ids that are ids.
 * A model that reports the longest prompt it takes also has `promptMax` (characters, whole).
 * Rejects (with `.status`: 401 without a login, 404 from a server that has no such route).
 */
export async function accountModels(baseUrl, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/mcp/models`);
  if (!Array.isArray(answer.models)) {
    throw new Error("server did not return a model list");
  }
  const models = [];
  for (const entry of answer.models) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (isModelId(id) && !models.some((model) => model.id === id)) {
      models.push({
        id,
        purpose: typeof entry.purpose === "string" ? entry.purpose.trim() : "",
        ...(isPromptMax(entry.promptMax) ? { promptMax: Math.floor(entry.promptMax) } : {}),
      });
    }
  }
  return models;
}

/**
 * The longest prompt the model that will generate takes, from the account's own list
 * (`accountModels`) — or `undefined` when nothing says so, and then nothing is assumed.
 * - A model that was chosen: its own `promptMax`. A model that is not in the list has none.
 * - `auto` (or nothing chosen): Higgsfield picks the model, so there is no one model to ask.
 *   If the list has an entry for the default itself (`auto`), its limit; otherwise the smallest
 *   limit any listed model reports — a prompt that fits it fits whichever of them is picked.
 */
export function promptMaxFor(models, chosen) {
  const listed = (Array.isArray(models) ? models : []).filter((model) => isModelId(model?.id));
  const limit = (model) => (isPromptMax(model?.promptMax) ? Math.floor(model.promptMax) : undefined);
  const id = text(chosen).trim();
  if (id !== "" && id !== ACCOUNT_MODEL_AUTO) {
    return limit(listed.find((model) => model.id === id));
  }
  const ofDefault = limit(listed.find((model) => model.id === ACCOUNT_MODEL_AUTO));
  if (ofDefault !== undefined) {
    return ofDefault;
  }
  const limits = listed.map(limit).filter((value) => value !== undefined);
  return limits.length === 0 ? undefined : Math.min(...limits);
}

/**
 * The options of the model dropdown, `[{ value, label }]`: `auto` first, then every model as
 * 「id — purpose」. A `chosen` id that is not in the list stays an option of its own, marked —
 * the list may simply not be loaded yet — so what was chosen is never silently swapped for another.
 */
export function modelOptions(models, chosen) {
  const options = [{ value: ACCOUNT_MODEL_AUTO, label: `${ACCOUNT_MODEL_AUTO}（由 Higgsfield 自動選擇）` }];
  for (const model of Array.isArray(models) ? models : []) {
    if (isModelId(model?.id) && !options.some((option) => option.value === model.id)) {
      const purpose = text(model.purpose).trim();
      options.push({ value: model.id, label: purpose === "" ? model.id : `${model.id} — ${purpose}` });
    }
  }
  const kept = text(chosen).trim();
  if (isModelId(kept) && !options.some((option) => option.value === kept)) {
    options.push({ value: kept, label: `${kept}（不在目前的清單裡）` });
  }
  return options;
}

/**
 * The body of `POST /quote` for a plan: `{ scenes: [{ prompt, durationSec?, characters? }], account? }` —
 * the scenes as `POST /batches` would get them (validated the same way), and no credential:
 * a quote is the login's. `fields` is `{ duration, accountModel, characterImage }`. A scene
 * that carries a `duration` of its own (brief 023: measured from its text) is quoted at that
 * length; `fields.duration` is only for a scene that has none.
 */
export function buildQuoteBody(scenes, fields) {
  const list = Array.isArray(scenes) ? scenes : [];
  if (list.length === 0) {
    throw new Error("沒有分鏡可以預估");
  }
  const body = {
    scenes: list.map((scene) => {
      const { prompt, durationSec } = buildRequest({ prompt: scene?.prompt, duration: scene?.duration ?? fields?.duration });
      // Brief 025: the characters of the scene that have an image, by name — what the batch will send as well.
      return { prompt, ...(durationSec === undefined ? {} : { durationSec }), ...sceneCast(scene) };
    }),
  };
  const account = accountChoice(fields);
  return account === undefined ? body : { ...body, account };
}

/**
 * `POST {baseUrl}/quote` with the body of `buildQuoteBody`. Resolves to `{ credits, scenes }`:
 * what Higgsfield says the plan would cost, in its credits. Nothing is generated by asking.
 */
export async function quoteCredits(baseUrl, body, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/quote`, { method: "POST", headers: JSON_POST, body: JSON.stringify(body) });
  if (!isCredits(answer.credits)) {
    throw new Error("server did not return a quote");
  }
  return { credits: answer.credits, scenes: answer.scenes };
}

/** `GET {baseUrl}/credits`. Resolves to the credits the logged-in account has left, a number. */
export async function creditBalance(baseUrl, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/credits`);
  if (!isCredits(answer.credits)) {
    throw new Error("server did not return a balance");
  }
  return answer.credits;
}

function isCredits(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Credits as Higgsfield counts them, to two decimals at most: never a currency, never a `$`. */
function formatCredits(value) {
  return String(Math.round(value * 100) / 100);
}

/**
 * The line next to 開始生成 for a plan that will be generated by login: 「預計 X credits／剩餘 Y」.
 * Either figure may be missing (`undefined`) and is then left out; with neither, `""`. A
 * balance below the quote adds a warning — the user may still start: nothing is bought, and
 * nothing is held back.
 */
export function describeCredits(quote, balance) {
  const parts = [];
  if (isCredits(quote)) {
    parts.push(`預計 ${formatCredits(quote)} credits`);
  }
  if (isCredits(balance)) {
    parts.push(`剩餘 ${formatCredits(balance)}`);
  }
  if (parts.length === 0) {
    return "";
  }
  const short = isCredits(quote) && isCredits(balance) && balance < quote;
  return parts.join("／") + (short ? "（餘額低於預計用量：仍然可以開始生成，但 Higgsfield 可能拒絕超出的片段；ViVid 不會替你加購）" : "");
}

/**
 * Why `file` cannot be the character reference image, or `""`: it has to be an image
 * (`image/*`) of at most 10 MB. Checked before anything is sent; the server checks again.
 */
export function characterProblem(file) {
  if (file === null || typeof file !== "object") {
    return "請選擇一張圖片";
  }
  if (!/^image\/[a-z0-9][a-z0-9.+-]*$/i.test(text(file.type))) {
    return "角色參考圖必須是圖片檔（image/*）";
  }
  if (!(typeof file.size === "number" && file.size > 0)) {
    return "這個圖片檔是空的";
  }
  if (file.size > MAX_CHARACTER_BYTES) {
    return `圖片太大：上限 ${MAX_CHARACTER_BYTES / (1024 * 1024)} MB`;
  }
  return "";
}

function characterOf(answer) {
  return answer.present === true ? { present: true, type: text(answer.type), bytes: typeof answer.bytes === "number" ? answer.bytes : 0 } : { present: false };
}

/** `GET {baseUrl}/character`. Resolves to `{ present, type?, bytes? }`: whether the server holds a character reference image for the login. */
export async function characterStatus(baseUrl, fetchImpl = fetch) {
  return characterOf(await call(fetchImpl, `${serverBase(baseUrl)}/character`));
}

/**
 * `POST {baseUrl}/character` with the image as the body. The server hands it to Higgsfield and
 * keeps the media id it gets back, in memory, for as long as the login lasts — the browser gets
 * neither the id nor a URL. Throws (`characterProblem`) before sending what is not an image or is too large.
 */
export async function uploadCharacter(baseUrl, file, fetchImpl = fetch) {
  const problem = characterProblem(file);
  if (problem !== "") {
    throw new Error(problem);
  }
  return characterOf(await call(fetchImpl, `${serverBase(baseUrl)}/character`, { method: "POST", headers: { "Content-Type": file.type, Accept: "application/json" }, body: file }));
}

/** `DELETE {baseUrl}/character`: the server forgets the character reference image. */
export async function removeCharacter(baseUrl, fetchImpl = fetch) {
  return characterOf(await call(fetchImpl, `${serverBase(baseUrl)}/character`, { method: "DELETE", headers: { Accept: "application/json" } }));
}

/** The line under the upload field: 「已上傳（image/png，1.2 MB）」 (KB below one MB) or 「尚未上傳」. */
export function describeCharacter(status) {
  if (status?.present !== true) {
    return "尚未上傳";
  }
  const size = status.bytes < 1e6 ? `${Math.max(1, Math.round(status.bytes / 1e3))} KB` : formatBytes(status.bytes);
  return `已上傳（${text(status.type) || "image"}，${size}）`;
}

// ---- 角色圖 (brief 025): one image per character of a storyboard, made by Higgsfield ----------------

/** The most characters a plan lists: what the server takes in one request for their images. */
export const MAX_CAST = 8;
/** The server's limits on a character's name and description, repeated here so that nothing it would refuse is sent. */
const MAX_CAST_NAME_CHARS = 80;
const MAX_CAST_DESCRIPTION_CHARS = 1000;
/** What the settings open with when 產生角色圖 is pressed without a login: the images are the account's to make. */
export const CAST_NEEDS_LOGIN = "產生角色圖需要先登入 Higgsfield：角色圖是用登入的帳號產生的（會花那個帳號的 credits）。用 API 憑證生成時沒有角色圖。";
/** What the block says when images the panel had made are no longer at the server. */
export const CAST_GONE = "之前產生的角色圖已經不在 server 上（登出、重新登入或 server 重新啟動後就會清掉）。可以重新產生，或直接開始生成：各段只用文字描述角色。";

/**
 * The characters of a plan — `value` is the `characters` of what `POST /split` answered, or of
 * a plan that was stored — as `[{ name, description }]`: entries with a name (at most 80
 * characters) and a description (cut to 1000), each name once, at most `MAX_CAST`. Anything
 * else is left out; no list at all is `[]` — a plan of before brief 025, or an LLM that gave none.
 */
export function planCharacters(value) {
  const characters = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const name = typeof entry?.name === "string" ? entry.name.replace(/\s+/g, " ").trim() : "";
    const description = typeof entry?.description === "string" ? entry.description.trim() : "";
    if (name === "" || name.length > MAX_CAST_NAME_CHARS || description === "" || characters.some((listed) => listed.name === name)) {
      continue;
    }
    characters.push({ name, description: description.slice(0, MAX_CAST_DESCRIPTION_CHARS).trim() });
    if (characters.length === MAX_CAST) {
      break;
    }
  }
  return characters;
}

/**
 * The characters seen in one scene — `value` is the scene's `characters` — held to the names the
 * plan lists (`characters`, from `planCharacters`), each once, in the scene's order. `[]` when
 * the scene names none, or names only what the plan does not list.
 */
export function sceneCharacters(value, characters) {
  const listed = (Array.isArray(characters) ? characters : []).map((character) => character?.name);
  const seen = [];
  for (const entry of Array.isArray(value) ? value : []) {
    if (typeof entry === "string" && listed.includes(entry) && !seen.includes(entry)) {
      seen.push(entry);
    }
  }
  return seen;
}

/**
 * Whether `value` is an image address the panel may show: a plain `https:` URL, with no
 * credentials in it. The server only passes such a one on; the panel checks again before it
 * becomes the `src` of a thumbnail.
 */
export function isImageUrl(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\s\x00-\x1f\x7f]/.test(value)) {
    return false;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "";
}

/**
 * The plan's characters as the panel lists them: `[{ name, description, scenes, imageUrl }]`.
 * `scenes` are the numbers (from 1) of the scenes that name the character; `imageUrl` is the
 * image the server holds for it — `""` unless this plan had one made (`made`, the names) and the
 * server still has it (`held`, a `Map` of name → address).
 */
export function castPlan(characters, scenes, made, held) {
  const list = Array.isArray(scenes) ? scenes : [];
  const ours = Array.isArray(made) ? made : [];
  return planCharacters(characters).map(({ name, description }) => {
    const imageUrl = ours.includes(name) && held instanceof Map ? held.get(name) : "";
    return {
      name,
      description,
      scenes: list.flatMap((scene, index) => (Array.isArray(scene?.characters) && scene.characters.includes(name) ? [index + 1] : [])),
      imageUrl: isImageUrl(imageUrl) ? imageUrl : "",
    };
  });
}

/** Under a character's description: the scenes it is seen in — or that it is in none, and so gets no image. */
export function describeCastScenes(entry) {
  const scenes = Array.isArray(entry?.scenes) ? entry.scenes : [];
  return scenes.length === 0 ? "沒有出現在任何一段：不會產生角色圖" : `出現在第 ${scenes.join("、")} 段`;
}

/**
 * The 產生角色圖 button for a plan's characters (`entries`, from `castPlan`): its label and whom
 * it would have images made for. Only a character seen in at least one scene gets an image —
 * one that is in no scene would be paid for and used nowhere.
 * - Some of them have no image yet: 「產生角色圖（N）」, for those N.
 * - All of them have one: 「重新產生角色圖（N）」, for all N again.
 * - None is seen in any scene: no button (`hidden`).
 */
export function castButton(entries) {
  const needed = (Array.isArray(entries) ? entries : []).filter((entry) => entry.scenes.length > 0);
  const missing = needed.filter((entry) => entry.imageUrl === "");
  const wanted = (missing.length > 0 ? missing : needed).map(({ name, description }) => ({ name, description }));
  return {
    hidden: needed.length === 0,
    label: missing.length > 0 || needed.length === 0 ? `產生角色圖（${missing.length}）` : `重新產生角色圖（${needed.length}）`,
    wanted,
  };
}

/**
 * What a scene adds to its entry in `POST /batches` or `POST /quote` when it is generated by
 * login: `{ characters: [name, …] }` for the characters of the scene that have an image
 * (`scene.cast`, kept by the panel) — or `{}`, so a scene without one is exactly what it was
 * before. Names only: the server holds the images, and takes nothing else for them.
 */
export function sceneCast(scene) {
  const names = (Array.isArray(scene?.cast) ? scene.cast : []).filter((name) => typeof name === "string" && name !== "");
  return names.length === 0 ? {} : { characters: names };
}

/**
 * `POST {baseUrl}/characters/images` for one character, `{ name, description }`: the server has
 * Higgsfield make its reference image with the login — this spends the account's credits — and
 * keeps it under the name. Resolves to `{ name, imageUrl }`: the image's address, for a
 * thumbnail; whatever else the server answers is not kept here. Rejects with the reason when no
 * image came of it (with `.status`: 401 without a login, 404 from a server that has no such route).
 */
export async function makeCharacterImage(baseUrl, character, fetchImpl = fetch) {
  const [asked] = planCharacters([character]);
  if (!asked) {
    throw new Error("這個角色沒有名字或描述");
  }
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/characters/images`, { method: "POST", headers: JSON_POST, body: JSON.stringify({ characters: [asked] }) });
  const made = (Array.isArray(answer.characters) ? answer.characters : []).find((entry) => entry?.name === asked.name);
  if (typeof made?.error === "string" && made.error !== "") {
    throw new Error(made.error);
  }
  if (!isImageUrl(made?.imageUrl)) {
    throw new Error("server did not return an image for this character");
  }
  return { name: asked.name, imageUrl: made.imageUrl };
}

/**
 * `GET {baseUrl}/characters/images`. Resolves to the character images the server holds for the
 * login, `[{ name, imageUrl }]` — held to entries with a name and an address that may be shown.
 * Rejects (with `.status`: 401 without a login, 404 from a server that has no such route).
 */
export async function heldCharacterImages(baseUrl, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/characters/images`);
  if (!Array.isArray(answer.characters)) {
    throw new Error("server did not return the character images");
  }
  const held = [];
  for (const entry of answer.characters) {
    if (typeof entry?.name === "string" && entry.name !== "" && isImageUrl(entry.imageUrl) && !held.some((listed) => listed.name === entry.name)) {
      held.push({ name: entry.name, imageUrl: entry.imageUrl });
    }
  }
  return held;
}

/** The line under the button once 產生角色圖 has run: how many were made, and for whom none came of it — with the reason. */
export function describeCastResult(made, failed) {
  const failures = Array.isArray(failed) ? failed : [];
  const done = made > 0 ? `已產生 ${made} 張角色圖：生成影片時，角色出現的段落會帶上他的圖。` : "";
  if (failures.length === 0) {
    return done;
  }
  const why = failures.map(({ name, error }) => `${name}：${error}`).join("\n");
  return `${done}${done === "" ? "" : "\n"}${failures.length} 個角色沒有產生圖（可以再按一次，只會重做沒有圖的）：\n${why}`;
}

// ---- Higgsfield Studio (brief 027): the whole text handed over, its breakdown reviewed, applied on request ----

/** The longest text Higgsfield Studio takes as a script (`update_project_script`): 500 000 characters. The server refuses more. */
export const STUDIO_MAX_CHARS = 500000;
/** How often the panel asks how the breakdown stands, and for how long before it stops asking. */
export const STUDIO_POLL_MS = 3000;
export const STUDIO_WAIT_MS = 60 * 60 * 1000;
/**
 * What the Studio panel keeps in `chrome.storage.local` under the id of its element: where the
 * server is, and the text. Nothing else of the panel is a setting — it has no credential field,
 * no model, no engine, no clip length (the settings of the panels before it stay in storage, unread).
 */
export const STUDIO_FIELDS = ["serverUrl", "mainText"];
/**
 * What the Studio panel deletes from `chrome.storage.local` on opening: every key an earlier
 * version retired (`RETIRED_KEYS` — among them the keys pika, fal and a cloud LLM once had), and
 * the Higgsfield API credential. The Studio path goes by the login alone, and the panel has no
 * field left to show that credential or clear it: a secret in plain text is not left behind where
 * nothing can reach it. (The settings that are no secret — an engine, an LLM's address, a
 * resolution, a plan — are left as they are, unread.)
 */
export const STUDIO_RETIRED_KEYS = [...RETIRED_KEYS, "higgsfieldKey"];
/** The longest project name the panel makes from a text. */
export const STUDIO_NAME_CHARS = 60;
/** Said in the settings when 交給 Higgsfield Studio is pressed without a login. */
export const STUDIO_NEEDS_LOGIN = "交給 Higgsfield Studio 需要先登入 Higgsfield：專案會建立在登入的帳號裡。";
/** Said when the server no longer holds the project the panel remembers (it forgets them on logout, on a new login and on restart). */
export const STUDIO_GONE = "這個 Studio 專案已經不在 server 的記錄裡（登出、重新登入或 server 重新啟動後就會清掉）。專案本身還在 Higgsfield：可以按「在 Studio 開啟」繼續，或重新交給 Higgsfield Studio 建立新的專案。";
/** What the panel shows of a preview at most: this many lines, each value cut to this many characters. */
const STUDIO_PREVIEW_LINES = 40;
const STUDIO_PREVIEW_VALUE_CHARS = 120;
const STUDIO_PREVIEW_NAMES = 8;

/** Why `mainText` cannot be handed to Studio, or `""`: there is none, or it is longer than Studio takes. */
export function studioTextProblem(mainText) {
  const value = text(mainText);
  if (value.trim() === "") {
    return "請先抓取或貼上文字";
  }
  return value.length > STUDIO_MAX_CHARS ? `文字有 ${value.length} 字，超過 Higgsfield Studio 的上限 ${STUDIO_MAX_CHARS} 字` : "";
}

/**
 * The name of the Studio project made for `mainText`: its first line that is not empty, on one
 * line, cut to `STUDIO_NAME_CHARS` — usually the chapter's title. `""` for a text with no such
 * line (the server then names the project itself). Nothing but that line: no summary, no guess.
 */
export function studioProjectName(mainText) {
  const line = text(mainText).split(/\r?\n/).map((candidate) => candidate.replace(/\s+/g, " ").trim()).find((candidate) => candidate !== "");
  return line === undefined ? "" : clipText(line, STUDIO_NAME_CHARS).trim();
}

/** Whether `value` is a Studio address the panel may open in a tab: a plain `https:` URL, held to what an image's address is held to. */
export function isStudioUrl(value) {
  return isImageUrl(value);
}

/**
 * `POST {baseUrl}/studio/start` with the whole text — `{ text, name? }`, the text exactly as it
 * is in the panel: not trimmed, not cut, with nothing added. The server makes a Studio project
 * in the account that is logged in, writes the text into it and starts Higgsfield's breakdown.
 * Resolves to `{ projectId, breakdownId, studioUrl }` (`studioUrl` is `""` when the server gave
 * none that may be opened). Rejects with the reason (`.status`: 401 without a login, 404 from a
 * server that has no such route, 413 for a text that is too long).
 */
export async function studioStart(baseUrl, mainText, fetchImpl = fetch) {
  const problem = studioTextProblem(mainText);
  if (problem !== "") {
    throw new Error(problem);
  }
  const name = studioProjectName(mainText);
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/studio/start`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify({ text: mainText, ...(name === "" ? {} : { name }) }),
  });
  if (typeof answer.projectId !== "string" || answer.projectId === "") {
    throw new Error("server did not return a Studio project");
  }
  return {
    projectId: answer.projectId,
    breakdownId: typeof answer.breakdownId === "string" ? answer.breakdownId : "",
    studioUrl: isStudioUrl(answer.studioUrl) ? answer.studioUrl : "",
  };
}

/**
 * `GET {baseUrl}/studio/status?project=<id>`. Resolves to how Higgsfield's breakdown of the
 * project stands: `{ status, characters: [{ name, description }], episodes: [{ key, ordinal,
 * title }], breakdownId, error }` — held to texts and numbers, whatever the server sent. The
 * status is Higgsfield's word: `ready`, `failed`, or anything else while it is being made.
 */
export async function studioStatus(baseUrl, projectId, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/studio/status?project=${encodeURIComponent(text(projectId))}`);
  if (typeof answer.status !== "string" || answer.status === "") {
    throw new Error("server did not return the breakdown's status");
  }
  const characters = [];
  for (const entry of Array.isArray(answer.characters) ? answer.characters : []) {
    if (typeof entry?.name === "string" && entry.name.trim() !== "") {
      characters.push({ name: entry.name.trim(), description: typeof entry.description === "string" ? entry.description.trim() : "" });
    }
  }
  const episodes = [];
  for (const entry of Array.isArray(answer.episodes) ? answer.episodes : []) {
    const key = text(entry?.key).trim();
    const title = typeof entry?.title === "string" ? entry.title.trim() : "";
    if (key !== "" || title !== "") {
      episodes.push({ key, ordinal: typeof entry.ordinal === "number" && Number.isFinite(entry.ordinal) ? entry.ordinal : episodes.length + 1, title });
    }
  }
  return {
    status: answer.status,
    characters,
    episodes,
    breakdownId: typeof answer.breakdownId === "string" ? answer.breakdownId : "",
    error: typeof answer.error === "string" ? answer.error : "",
  };
}

/**
 * `POST {baseUrl}/studio/apply` with `{ projectId, breakdownId }` — and `confirm: true` only when
 * `confirm` is exactly `true`. Without it the server reads what applying would create and applies
 * nothing: `{ applied: false, preview }`. With it the server reads that again and then applies:
 * `{ applied: true, preview, studioUrl }`. There is no other way to apply, and none that does not
 * say `confirm: true`. For a project that was loaded the server asks Higgsfield's state first,
 * and applies nothing a second time: `{ applied: true, already: true, … }` (brief 029).
 */
export async function studioApply(baseUrl, { projectId, breakdownId, confirm } = {}, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/studio/apply`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify({ projectId: text(projectId), breakdownId: text(breakdownId), ...(confirm === true ? { confirm: true } : {}) }),
  });
  return {
    applied: answer.applied === true,
    preview: isRecord(answer.preview) ? answer.preview : {},
    studioUrl: isStudioUrl(answer.studioUrl) ? answer.studioUrl : "",
    // Brief 029: the server sent no apply, because Higgsfield's state shows the project applied already.
    ...(answer.already === true ? { already: true } : {}),
  };
}

/**
 * Whether `value` is an id of Higgsfield's that the panel may hand back to the server — a
 * project's folder, as the picker read it: letters, digits and `. _ : -`, at most 128 characters,
 * which is what the server's `/studio/adopt` takes. Anything else is not sent at all.
 */
export function isStudioId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

/**
 * `POST {baseUrl}/studio/adopt`: register a project that exists at Higgsfield with the server —
 * one it held before it restarted, or one picked from the list — by its id and address. Since
 * brief 029 the folder the list named for it (`defaultFolderId`) goes with it when it is a plain
 * id: it is where the server places the project's clips. Without one the field is left out —
 * a folder is never made up. A read at Higgsfield: nothing is written, applied or generated.
 */
export async function studioAdopt(baseUrl, { projectId, studioUrl, defaultFolderId } = {}, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/studio/adopt`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify({ projectId: text(projectId), studioUrl: isStudioUrl(studioUrl) ? studioUrl : "", ...(isStudioId(defaultFolderId) ? { defaultFolderId } : {}) }),
  });
  return {
    projectId: text(answer.projectId),
    breakdownId: text(answer.breakdownId),
    status: text(answer.status) || "pending",
    studioUrl: isStudioUrl(answer.studioUrl) ? answer.studioUrl : studioUrl,
  };
}

/**
 * The account's Studio projects, for the panel's 其他專案… picker. Read-only. Each is `{ projectId,
 * name, studioUrl, defaultFolderId }`; `defaultFolderId` (brief 029) is the folder Higgsfield's
 * list names for the project — a plain id, or `""` when it names none.
 */
export async function studioProjects(baseUrl, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/studio/projects`);
  const projects = Array.isArray(answer.projects) ? answer.projects : [];
  return projects
    .map((project) => ({
      projectId: text(project?.projectId),
      name: text(project?.name),
      studioUrl: isStudioUrl(project?.studioUrl) ? project.studioUrl : "",
      defaultFolderId: isStudioId(project?.defaultFolderId) ? project.defaultFolderId : "",
    }))
    .filter((project) => project.projectId !== "");
}

/** Ask Higgsfield to supersede a stuck breakdown of the last project; the script already on the server is reused. */
export async function studioRestart(baseUrl, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/studio/restart`, { method: "POST", headers: JSON_POST, body: "{}" });
  return { breakdownId: text(answer.breakdownId), status: text(answer.status) || "pending" };
}

/** Where a breakdown is: `"ready"`, `"failed"`, or `"working"` for every other word Higgsfield has for it. */
export function studioPhase(status) {
  return status === "ready" || status === "failed" ? status : "working";
}

/**
 * The status line of ② for a breakdown as `studioStatus` reported it; `seconds` is how long the
 * panel has waited. Ready says what there is to review and where the videos are made — here, never.
 */
export function describeStudioStatus(breakdown, seconds = 0) {
  const phase = studioPhase(breakdown?.status);
  if (phase === "failed") {
    return `Higgsfield 的分鏡失敗了：${text(breakdown.error) || "Higgsfield 沒有說明原因"}。可以修改文字後重新交給 Higgsfield Studio（會建立新的專案）。`;
  }
  if (phase === "ready") {
    const characters = Array.isArray(breakdown.characters) ? breakdown.characters.length : 0;
    const episodes = Array.isArray(breakdown.episodes) ? breakdown.episodes.length : 0;
    return `Higgsfield 的分鏡好了：${characters} 個角色、${episodes} 集。請看過下面的角色和分集；要採用就按「套用分鏡」，然後在 Studio 開啟——影片的生成和下載都在 Higgsfield 的 Studio 裡進行。`;
  }
  return `Higgsfield 正在讀全文、整理角色和分集…（${text(breakdown?.status) || "pending"}，已等 ${Math.max(0, Math.round(seconds))} 秒）。這時 Studio 裡還不會出現內容，是正常的。`;
}

/** One episode as the panel lists it: its number, its title — or its key, for one that has no title. */
export function describeStudioEpisode(episode) {
  const title = text(episode?.title) || text(episode?.key);
  return `${text(episode?.ordinal)}. ${title}`;
}

/**
 * What applying would create, as text for the owner to read before 確認套用: the preview Higgsfield
 * answered with, laid out as it is — a list as its length and the names in it, a value as itself —
 * and not interpreted: ViVid does not know that answer's fields, and guesses none. At most
 * `STUDIO_PREVIEW_LINES` lines; an answer with nothing in it says so.
 */
export function describeStudioPreview(preview) {
  const lines = [];
  let cut = false;
  const nameOf = (entry) => (typeof entry === "string" ? entry : [entry?.name, entry?.title, entry?.key].find((value) => typeof value === "string" && value.trim() !== "") ?? "");
  const add = (line) => {
    if (lines.length < STUDIO_PREVIEW_LINES) {
      lines.push(line);
    } else {
      cut = true;
    }
  };
  const walk = (value, label, depth) => {
    const pad = "　".repeat(depth);
    if (Array.isArray(value)) {
      const names = value.map(nameOf).map((name) => clipText(name.replace(/\s+/g, " ").trim(), 40)).filter((name) => name !== "");
      const listed = names.length === 0 ? "" : `（${names.slice(0, STUDIO_PREVIEW_NAMES).join("、")}${names.length > STUDIO_PREVIEW_NAMES ? "…" : ""}）`;
      add(`${pad}${label}：${value.length} 項${listed}`);
    } else if (isRecord(value)) {
      if (depth >= 3) {
        return;
      }
      if (label !== "") {
        add(`${pad}${label}：`);
      }
      for (const [key, entry] of Object.entries(value)) {
        walk(entry, key, label === "" ? depth : depth + 1);
      }
    } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const shown = String(value).replace(/\s+/g, " ").trim();
      add(`${pad}${label}：${shown.length > STUDIO_PREVIEW_VALUE_CHARS ? `${clipText(shown, STUDIO_PREVIEW_VALUE_CHARS)}…` : shown}`);
    }
  };
  walk(isRecord(preview) ? preview : {}, "", 0);
  if (lines.length === 0) {
    return "Higgsfield 沒有列出套用後會建立的內容。";
  }
  return `${lines.join("\n")}${cut ? "\n…（其餘省略）" : ""}`;
}

// ---- One click (brief 028): one press from the text to clips that play in the panel --------------

/** The stages of one press of 一鍵產出影片, in order. */
export const ONE_CLICK_STAGES = ["create", "analyze", "apply", "generate", "done"];
/** Said in the settings when 一鍵產出影片 is pressed without a login. */
export const ONE_CLICK_NEEDS_LOGIN = "一鍵產出影片需要先登入 Higgsfield：專案和影片都會建立在登入的帳號裡。";
/** Said in the line of a press whose clips the server already held (`resumed`): nothing was generated a second time (brief 029). */
export const ONE_CLICK_RESUMED = "沿用已經開始的影片，沒有再產出一次";
/** Said in the lines of a press whose apply the server did not send, because Higgsfield's state already shows one (`already`) — brief 029. */
export const ONE_CLICK_ALREADY_APPLIED = "分鏡已經套用過，沒有再套用一次";
/** What every line about a loaded project that could not be rendered says: the press did not fall back to the text of ①. */
const LOADED_UNTOUCHED = "沒有建立新專案，也沒有送出上面的文字";
/** Said when the server no longer holds the clips the panel was following (it forgets them on logout, on a new login and on restart). */
export const ONE_CLICK_GONE = "server 已經不記得這次產出的影片（登出、重新登入或 server 重新啟動後就會清掉）。已經開始的影片還是會在 Higgsfield 的專案資料夾裡完成，可以到「進階」按「在 Studio 開啟」去看。";

/** A render as the server answers it, held to texts and numbers — and a clip's address to a plain https one, or none. */
function readRender(answer) {
  const clips = [];
  for (const entry of Array.isArray(answer.clips) ? answer.clips : []) {
    if (!isRecord(entry)) {
      continue;
    }
    const status = ["queued", "running", "succeeded", "failed"].includes(entry.status) ? entry.status : "failed";
    // An address that is not a plain https one is not kept at all: nothing of it can reach the page.
    const url = status === "succeeded" && isStudioUrl(entry.url) ? entry.url : "";
    const failed = status === "failed" || (status === "succeeded" && url === "");
    const promptMax = typeof entry.promptMax === "number" && Number.isInteger(entry.promptMax) && entry.promptMax > 0 ? entry.promptMax : 0;
    clips.push({
      index: typeof entry.index === "number" && Number.isFinite(entry.index) ? entry.index : clips.length,
      jobId: text(entry.jobId),
      // A clip the server calls finished without an address that may be shown is not one that can be played.
      status: status === "succeeded" && url === "" ? "failed" : status,
      url,
      error: typeof entry.error === "string" ? entry.error : "",
      episode: typeof entry.episode === "number" && Number.isFinite(entry.episode) ? entry.episode : clips.length + 1,
      title: typeof entry.title === "string" ? entry.title.trim() : "",
      promptSource: ["episode", "script", "title"].includes(entry.promptSource) ? entry.promptSource : "",
      // Brief 031: the prompt a failed clip was sent with — a text, held to its limit — and how long an edit of it may be.
      // Only from a server that sends one: without it there is nothing to correct, and no retry is offered.
      ...(failed && typeof entry.prompt === "string" ? { prompt: clipText(entry.prompt, promptMax || RETRY_PROMPT_CAP), promptMax } : {}),
      ...(entry.edited === true ? { edited: true } : {}),
    });
  }
  const ended = clips.every((clip) => clip.status === "succeeded" || clip.status === "failed");
  return {
    // Worked out from the clips themselves: a server's word for the whole is not taken over them.
    status: !ended ? "running" : clips.some((clip) => clip.status === "succeeded") ? "done" : "failed",
    clips,
    episodes: typeof answer.episodes === "number" && Number.isFinite(answer.episodes) ? answer.episodes : clips.length,
    skipped: typeof answer.skipped === "number" && Number.isFinite(answer.skipped) && answer.skipped > 0 ? Math.floor(answer.skipped) : 0,
    // Brief 029: the server already held these clips — this request started none.
    ...(answer.resumed === true ? { resumed: true } : {}),
    // Brief 030: which breakdown these clips are of — what a merge of them is asked for by. Not there when the server names none.
    ...(typeof answer.breakdownId === "string" && answer.breakdownId !== "" ? { breakdownId: answer.breakdownId } : {}),
  };
}

/**
 * `POST {baseUrl}/studio/render` with `{ projectId, breakdownId }` and nothing else — no prompt,
 * no model, no scene: the server writes the prompts from Higgsfield's own breakdown and starts
 * the clips, once. Resolves to `{ status, clips: [{ index, jobId, status, url, error, episode,
 * title, promptSource }], episodes, skipped }`; `url` is a plain https address or `""`. With
 * `resumed: true` when the server answered with clips it already held for the breakdown, and
 * started none (brief 029).
 */
export async function studioRender(baseUrl, { projectId, breakdownId } = {}, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/studio/render`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify({ projectId: text(projectId), breakdownId: text(breakdownId) }),
  });
  if (!Array.isArray(answer.clips) || answer.clips.length === 0) {
    throw new Error("server did not return any clip");
  }
  return readRender(answer);
}

/** `GET {baseUrl}/studio/render?project=<id>`: how the clips stand now, read as `studioRender` reads them. Nothing is generated by asking. */
export async function studioRenderStatus(baseUrl, projectId, fetchImpl = fetch) {
  const answer = await call(fetchImpl, `${serverBase(baseUrl)}/studio/render?project=${encodeURIComponent(text(projectId))}`);
  if (!Array.isArray(answer.clips)) {
    throw new Error("server did not return the clips");
  }
  return readRender(answer);
}

// ---- Brief 030: the clips of one press, merged into one film ------------------------------------

/** Said under the line of a finished press while the server downloads the clips and puts them together. */
export const STITCH_WORKING = "正在合併…";
/** The link under the merged film. */
export const STITCH_LINK = "下載合併影片";
/** The fewest finished clips that are merged: one clip is its own film already. */
export const STITCH_MIN_CLIPS = 2;
/** The server's word for a machine without ffmpeg (`code` of its refusal). */
export const STITCH_NEEDS_FFMPEG = "ffmpeg_missing";

/** Whether the clips of `render` are to be merged: every clip has ended, and at least two of them succeeded. */
export function shouldStitch(render) {
  const clips = Array.isArray(render?.clips) ? render.clips : [];
  return render?.status === "done" && clips.filter((clip) => clip?.status === "succeeded").length >= STITCH_MIN_CLIPS;
}

/** Where the server serves the merged film of a project's breakdown: a path of the ViVid server, made here from the two ids — never an address taken from an answer. */
function stitchedVideoPath(projectId, breakdownId) {
  return `/studio/render/video?project=${encodeURIComponent(text(projectId))}&breakdown=${encodeURIComponent(text(breakdownId))}`;
}

/**
 * `POST {baseUrl}/studio/render/stitch` with `{ projectId, breakdownId }` and nothing else: the
 * server downloads the clips that succeeded, in episode order, and merges them with ffmpeg on its
 * own machine. Nothing is generated or bought by it, however often it is asked. Resolves to
 * `{ videoUrl, bytes, clips }` — `videoUrl` is the ViVid server's own
 * `/studio/render/video?project=…&breakdown=…`; an answer that names any other address (a CDN's,
 * another project's) is not a merged film and rejects. With `resumed: true` when the server
 * already held the film. Rejects with the server's reason (`.status`; `.code` is
 * `"ffmpeg_missing"` when its machine has no ffmpeg).
 */
export async function studioStitch(baseUrl, { projectId, breakdownId } = {}, fetchImpl = fetch) {
  const base = serverBase(baseUrl);
  if (text(projectId) === "" || text(breakdownId) === "") {
    // Nothing is asked for clips that cannot be named: an older server does not say which breakdown a render is of.
    throw new Error("server did not say which breakdown these clips are of");
  }
  const answer = await call(fetchImpl, `${base}/studio/render/stitch`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify({ projectId: text(projectId), breakdownId: text(breakdownId) }),
  });
  const path = stitchedVideoPath(projectId, breakdownId);
  if (answer.status !== "done" || answer.videoUrl !== path) {
    throw new Error("server did not return a merged video of its own");
  }
  return {
    videoUrl: `${base}${path}`,
    bytes: typeof answer.bytes === "number" && Number.isFinite(answer.bytes) && answer.bytes > 0 ? answer.bytes : 0,
    clips: typeof answer.clips === "number" && Number.isFinite(answer.clips) && answer.clips > 0 ? Math.floor(answer.clips) : 0,
    ...(answer.resumed === true ? { resumed: true } : {}),
  };
}

/**
 * `GET {baseUrl}/studio/render/video?project=…&breakdown=…`: the merged film itself, read whole
 * into a `Blob` of `video/mp4`. The panel plays and saves these bytes — so a player and a link
 * are only ever shown for a film that exists. Rejects for an answer that is not an MP4 with
 * something in it, with the server's reason when it gives one.
 */
export async function studioStitchedVideo(baseUrl, { projectId, breakdownId } = {}, fetchImpl = fetch) {
  const res = await fetchImpl(`${serverBase(baseUrl)}${stitchedVideoPath(projectId, breakdownId)}`);
  if (!res.ok) {
    let reason = "";
    try {
      reason = text((await res.json())?.error);
    } catch {
      // No JSON in the refusal: the status says it.
    }
    const failure = new Error(reason || `HTTP ${res.status}`);
    failure.status = res.status;
    throw failure;
  }
  if (!/^video\/mp4\b/i.test(text(res.headers?.get?.("content-type")))) {
    throw new Error("server did not return an MP4");
  }
  const film = await res.blob();
  if (!(film.size > 0)) {
    throw new Error("server returned an empty video");
  }
  return new Blob([film], { type: "video/mp4" });
}

/** The name the merged film is saved under: `vivid-<project id>.mp4`, with only what is safe in a file name taken from the id. */
export function stitchedFileName(projectId) {
  const safe = text(projectId).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return `vivid-${safe || "video"}.mp4`;
}

/** The label of the fold the clips' own rows go under once their film is shown. */
export function describeClipFold(count) {
  return `個別影片（${typeof count === "number" && count > 0 ? Math.floor(count) : 0} 支）`;
}

/** Said under the line of a finished press once the merged film is on the page: how many clips are in it, and how large it is. */
export function describeStitchDone(stitched) {
  const clips = typeof stitched?.clips === "number" && stitched.clips > 0 ? `${Math.floor(stitched.clips)} 支，` : "";
  return `已合併成一支影片（${clips}${formatBytes(stitched?.bytes)}）：在下面播放，或按「${STITCH_LINK}」。每一支個別的影片收在下面的「個別影片」裡。`;
}

/**
 * Said under the line of a finished press when its clips could not be merged — never in place of
 * that line: the clips were made, and are still there one by one. A machine without ffmpeg is
 * said as that, with what to do about it; anything else in the server's own words.
 */
export function describeStitchFailure(err) {
  const kept = "下面每一支影片還是可以個別播放和下載";
  const again = "重新開啟這個面板會再合併一次，不會重新產出影片，也不會再花費 credits";
  if (err?.code === STITCH_NEEDS_FFMPEG) {
    return `沒有合併成一支影片：server 那台電腦找不到 ffmpeg（合併影片要靠它）。${kept}。在那台電腦裝好 ffmpeg（macOS：brew install ffmpeg）之後，${again}；如果要重新啟動 server 才找得到 ffmpeg，server 會忘記這批影片，那就只能個別下載。`;
  }
  const reason = err instanceof Error && err.message !== "" ? err.message : text(err) || "沒有說明原因";
  return `沒有合併成一支影片：${reason}。${kept}。${again}。`;
}

// ---- Brief 031: a failed clip, sent again with the prompt the owner corrected -------------------

/** The button in the row of a failed clip. */
export const RETRY_BUTTON = "修改後重試這一集";
/** Said under that button, always: what a retry does, what it leaves alone, and that it costs. */
export const RETRY_NOTE = "可以修改上面的 prompt 再送一次：只會重新產出這一集，其他已經完成的影片不會重做，也不會建立新專案。每重試一次都會花費 Higgsfield credits，費用以 Higgsfield 帳單為準。";
/** Said in the row between the press and the server's answer. */
export const RETRY_SENDING = "正在把這一集重新送給 Higgsfield…（只有這一集）";
/** Said where the merged film was, once a clip that was sent again has succeeded: that film is without it. */
export const RETRY_STALE = "已修改，請重新合併";
/** The button under it: the merge of brief 030, asked for again. */
export const RETRY_REMERGE = "重新合併";
/** Said under that button. */
export const RETRY_STALE_NOTE = "重試成功的那一集不在先前合併的影片裡，所以那支影片已經移除。按「重新合併」會把現在完成的每一支影片重新合併成一支：不會重新產出影片，也不會花費 credits。";
/** Said in the line of a finished press that has a clip to correct: where to look. */
export const RETRY_HINT = "失敗的那幾集可以在下面修改 prompt 後重試（只重做那一集，每次重試都會花費 credits）。";
/** The longest prompt the panel keeps of a server that names no limit: a text field, not a store. */
export const RETRY_PROMPT_CAP = 20000;

/** Whether `clip` is one to offer a retry for: it failed, has no address — and the server sent the prompt it was made from (a server of before brief 031 sends none, and has no route to send it back to). */
export function canRetry(clip) {
  return clip?.status === "failed" && text(clip.url) === "" && typeof clip.prompt === "string";
}

/** Why `prompt` cannot be sent for a retry, or `""` when it can: nothing in it, or longer than the server takes (`max`; 0: the server did not say). */
export function retryPromptProblem(prompt, max = 0) {
  const written = text(prompt).trim();
  if (written === "") {
    return "請先在上面寫這一集的 prompt，再按重試。沒有送出，也沒有花費。";
  }
  return max > 0 && written.length > max ? `prompt 太長：現在 ${written.length} 字，這次最多 ${max} 字。請縮短後再按重試。沒有送出，也沒有花費。` : "";
}

/**
 * `POST {baseUrl}/studio/render/retry` with `{ projectId, breakdownId, index, prompt }` and
 * nothing else — no model, no folder, no address: the server sends that one failed clip to
 * Higgsfield again with the corrected prompt, into the project's own folder. This spends the
 * account's credits; it is asked once per press. Resolves to the render as `studioRender`
 * reads it — the clip is `queued` again when Higgsfield took it, still `failed` (with the new
 * reason) when it refused. Rejects — before anything is asked — for clips that cannot be named
 * or a prompt with nothing in it; else with the server's reason (`.status`).
 */
export async function studioRetry(baseUrl, { projectId, breakdownId, index, prompt } = {}, fetchImpl = fetch) {
  const base = serverBase(baseUrl);
  if (text(projectId) === "" || text(breakdownId) === "") {
    throw new Error("server did not say which breakdown these clips are of");
  }
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
    throw new Error("this clip has no index to name it by");
  }
  if (text(prompt).trim() === "") {
    throw new Error("the prompt is empty");
  }
  const answer = await call(fetchImpl, `${base}/studio/render/retry`, {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify({ projectId: text(projectId), breakdownId: text(breakdownId), index, prompt: text(prompt) }),
  });
  if (!Array.isArray(answer.clips) || answer.clips.length === 0) {
    throw new Error("server did not return any clip");
  }
  return readRender(answer);
}

/** Said in the row of a clip whose retry the server did not take: its reason, and that the prompt can be corrected again. */
export function describeRetryFailure(err) {
  const reason = err instanceof Error && err.message !== "" ? err.message : text(err) || "沒有說明原因";
  return `重試沒有送出成功：${reason}。可以修改 prompt 後再按一次。`;
}

/** The status line once the clips that were sent again have ended: the counts as they are now. */
export function describeRetryEnd(render) {
  return `重試結束（${describeClipCounts(render)}）`;
}

/** Which clips of `render` succeeded, by their jobs, in order: two renders with the same answer here have the same film. */
export function finishedClipsKey(render) {
  return JSON.stringify((Array.isArray(render?.clips) ? render.clips : []).filter((clip) => clip?.status === "succeeded").map((clip) => [clip.index, clip.jobId]));
}

/** Minutes and seconds for a wait: 「45 秒」, 「3 分 05 秒」. */
function waited(seconds) {
  const total = Math.max(0, Math.round(typeof seconds === "number" && Number.isFinite(seconds) ? seconds : 0));
  return total < 60 ? `${total} 秒` : `${Math.floor(total / 60)} 分 ${String(total % 60).padStart(2, "0")} 秒`;
}

/**
 * The status line of 一鍵產出影片: which of the five stages the press is in (`ONE_CLICK_STAGES`), how
 * long it has taken, and what that stage has to say (`detail`: Higgsfield's word for the
 * analysis, the counts of the clips). Every line starts with the stage's number, so where it is
 * can be told at a glance.
 *
 * Brief 029, for a press on a project that was loaded: `load` stands in for stages 1 and 2 —
 * the project is used as it is, none is made and no text is sent (`detail` is its name).
 */
export function describeOneClickStage(stage, seconds = 0, detail = "") {
  const extra = text(detail) === "" ? "" : `（${text(detail)}）`;
  const took = `已經 ${waited(seconds)}`;
  switch (stage) {
    case "create":
      return `1/5 建立專案：把全文交給 Higgsfield…（${took}）`;
    case "load":
      return `1/5 使用已載入的專案${quotedName(detail)}：不建立新專案，也不送出上面的文字…（${took}）`;
    case "analyze":
      return `2/5 Higgsfield analyzing：Higgsfield 正在讀全文、整理角色和分集${extra}…（${took}）。這一步通常要幾分鐘。`;
    case "apply":
      return `3/5 套用：把 Higgsfield 整理好的分鏡套用到專案…（${took}）`;
    case "generate":
      return `4/5 generating：Higgsfield 正在產出影片${extra}…（${took}）`;
    case "done":
      return `5/5 完成${extra}（共 ${waited(seconds)}）`;
    default:
      return "";
  }
}

/** What went wrong, and in which stage — so a press that stops says where it stopped. */
export function describeOneClickFailure(stage, reason) {
  const where = { create: "1/5 建立專案", load: "1/5 使用已載入的專案", analyze: "2/5 Higgsfield analyzing", apply: "3/5 套用", generate: "4/5 generating" }[stage] ?? "一鍵產出影片";
  return `${where} 失敗：${text(reason) || "沒有說明原因"}`;
}

/** A project's name as the lines show it: on one line, cut to `STUDIO_NAME_CHARS`, in 「」 — or `""` for none. The same in every line that names it. */
function quotedName(name) {
  const shown = typeof name === "string" ? clipText(name.replace(/\s+/g, " ").trim(), STUDIO_NAME_CHARS).trim() : "";
  return shown === "" ? "" : `「${shown}」`;
}

/**
 * The note above 一鍵產出影片 while a project is loaded (brief 029) — it stands in for the note of a
 * new project: which project, what the press does with it, what it does not do, and the way back.
 * `name` is the project's name as the picker listed it; a panel that was reopened has none to show.
 */
export function describeLoadedNote(name) {
  return (
    `已載入 Studio 專案${quotedName(name)}：現在按「一鍵產出影片」會直接用這個專案——套用它的分鏡（已經套用過就不再套用），再照它的分集產出影片，會花費 credits。` +
    "不會建立新專案，也不會送出上面的文字。這個專案已經開始過的影片，在 server 重新啟動之前不會再產出一次。" +
    "要改用上面的文字建立新的專案，請到「進階」按「改用上面的文字」。"
  );
}

/**
 * Why a loaded project cannot be rendered by this press, or `""` when it can: its breakdown
 * (`studioStatus`'s answer) failed at Higgsfield, is still being made, or is ready with no id to
 * name it by. Every one of them says that nothing was made or sent in its stead, and where in
 * 進階 to go from here (brief 029).
 */
export function describeLoadedProblem(breakdown, breakdownId) {
  const phase = studioPhase(breakdown?.status);
  if (phase === "failed") {
    return `這個專案的分鏡在 Higgsfield 失敗了：${text(breakdown.error) || "Higgsfield 沒有說明原因"}。${LOADED_UNTOUCHED}：請到「進階」按「其他專案…」改選別的專案，或按「改用上面的文字」後用文字建立新的專案`;
  }
  if (phase !== "ready") {
    return `這個專案的分鏡還沒整理好（Higgsfield 的狀態：${text(breakdown?.status) || "pending"}）。${LOADED_UNTOUCHED}：請到「進階」看進度，整理好之後再按一次；一直沒有進展的話，可以在「進階」按「重新分析」`;
  }
  return text(breakdownId) === "" ? `Higgsfield 沒有說這個專案整理好的分鏡是哪一份。${LOADED_UNTOUCHED}：請到「進階」按「其他專案…」重新載入這個專案` : "";
}

/** A loaded project the server no longer holds and could not take back (`reason`: what the server said) — brief 029. */
export function describeLoadedGone(reason) {
  return `server 已經不記得這個專案，也接不回來（${text(reason) || "沒有說明原因"}）。${LOADED_UNTOUCHED}：請到「進階」按「其他專案…」重新載入，或按「改用上面的文字」`;
}

/** A project that was loaded on another server than the one in the settings now (`base`: that server) — brief 029. */
export function describeLoadedElsewhere(base) {
  return `這個專案是在另一個 server（${text(base)}）載入的。${LOADED_UNTOUCHED}：請到「進階」按「其他專案…」在現在這個 server 重新載入，或按「改用上面的文字」`;
}

/** The counts of a render's clips, for the status line: how many are done, still being made, and failed — and how many episodes got none. */
export function describeClipCounts(render) {
  const clips = Array.isArray(render?.clips) ? render.clips : [];
  const count = (status) => clips.filter((clip) => clip.status === status).length;
  const failed = count("failed");
  const skipped = typeof render?.skipped === "number" && render.skipped > 0 ? `；另外 ${render.skipped} 集超過一次 ${clips.length} 支的上限，沒有產出` : "";
  return `${clips.length} 支影片：${count("succeeded")} 支完成${failed > 0 ? `、${failed} 支失敗` : ""}${count("queued") + count("running") > 0 ? `、${count("queued") + count("running")} 支製作中` : ""}${skipped}`;
}

/**
 * What a finished press says: the counts — and, when Higgsfield's breakdown gave an episode a
 * title and nothing more, how many of the finished clips were made from a title and the
 * characters alone. Said, because such a clip can only be as specific as its title.
 */
export function describeOneClickResult(render) {
  // (Brief 031: a clip made from a prompt the owner corrected is not one made from a title alone, whatever it was first written from.)
  const thin = (Array.isArray(render?.clips) ? render.clips : []).filter((clip) => clip.status === "succeeded" && clip.promptSource === "title" && clip.edited !== true).length;
  return `${describeClipCounts(render)}${thin > 0 ? `；其中 ${thin} 支的 prompt 只有 Higgsfield 給的集名和角色描述（Higgsfield 沒有給這幾集的內容）` : ""}`;
}

/** One clip as the panel lists it: its episode's number and title, and how it stands — with the reason when it failed. */
export function describeClip(clip) {
  const head = `${text(clip?.episode)}. ${text(clip?.title) || "（Higgsfield 沒有給這一集標題）"}`;
  // Brief 031: a clip that was sent again with a corrected prompt says so while it is made, and when it failed again.
  const again = clip?.edited === true;
  switch (clip?.status) {
    case "succeeded":
      return `${head} — 完成`;
    case "failed":
      return `${head} — ${again ? "重試失敗" : "失敗"}：${text(clip.error) || "沒有說明原因"}`;
    case "running":
      return `${head} — ${again ? "已修改 prompt，重試製作中…" : "製作中…"}`;
    default:
      return `${head} — ${again ? "已修改 prompt，重試排隊中…" : "排隊中…"}`;
  }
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

/**
 * The host-permission pattern Chrome has to grant before the popup may reach `serverUrl`, or
 * `""` when none is needed (`127.0.0.1` and `localhost` are in the manifest) or none can be
 * asked for (not `http://`, not a URL). The manifest lists every other http host as an
 * optional permission only, so the popup requests the one host the user typed — nothing wider.
 * The pattern names the host alone: a match pattern has no port.
 */
export function hostPattern(serverUrl) {
  let url;
  try {
    url = new URL(text(serverUrl).trim());
  } catch {
    return "";
  }
  if (url.protocol !== "http:" || url.hostname === "" || url.hostname === "127.0.0.1" || url.hostname === "localhost") {
    return "";
  }
  // A `*` typed into the URL would turn the request into a wildcard: one literal host, or nothing.
  if (url.hostname.includes("*")) {
    return "";
  }
  return `http://${url.hostname}/*`;
}

/**
 * What the side panel may do with the tab beside it (brief 022) — `tab` is what
 * `chrome.tabs.query({ active: true, currentWindow: true })` found, `ownUrl` this extension's
 * own base URL (`chrome.runtime.getURL("")`):
 * - `{ kind: "page", tabId, pattern }` — a web page. `pattern` is the host permission to ask
 *   Chrome for before a script is run in it: that one origin's, nothing wider.
 * - `{ kind: "blocked" }` — a tab no script can be run in: `chrome://`, `file://`, another
 *   extension's page, `about:blank`, anything that is not `http(s)://`.
 * - `{ kind: "none" }` — no tab to speak of: none was found, it has no id or no address, or it
 *   is a page of this extension itself (app.html opened as a tab of its own). Only then is the
 *   tab an earlier version noted worth a try.
 */
export function pageTarget(tab, ownUrl = "") {
  const address = text(tab?.url).trim();
  if (typeof tab?.id !== "number" || address === "") {
    return { kind: "none" };
  }
  const own = text(ownUrl).trim();
  if (own !== "" && address.startsWith(own)) {
    return { kind: "none" };
  }
  let url;
  try {
    url = new URL(address);
  } catch {
    return { kind: "blocked" };
  }
  // A `*` in the host would turn the request into a wildcard: one literal host, or nothing.
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "" || url.hostname.includes("*")) {
    return { kind: "blocked" };
  }
  return { kind: "page", tabId: tab.id, pattern: `${url.protocol}//${url.hostname}/*` };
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
    // Brief 030: a refusal may name its kind (`code`), so the panel need not read the server's sentence to tell.
    if (typeof object?.code === "string" && object.code !== "") {
      failure.code = object.code;
    }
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
