// Popup wiring: DOM and chrome.* only. The rules live in api.js and grab.js.
//
// One flow, three cards sharing one text: ① 抓出文本 → ② 翻譯 (optional, for reading) →
// ③ 製作影片 (always from the original text). Keys, models and every other knob live in the
// settings view, which is this same document with the main view hidden — so nothing typed or
// running is lost by opening it.
import {
  DEFAULT_PROVIDER,
  DEFAULT_SERVER_URL,
  DEFAULT_TARGET_LANG,
  MAX_COST_POLLS,
  MAX_POLL_ERRORS,
  MODELS,
  PERSISTED,
  TARGET_LANGS,
  batchVideoUrl,
  buildGenerateBody,
  clipText,
  composePrompt,
  createBatch,
  estimateCost,
  generate,
  getBatch,
  getJob,
  health,
  joinTranslation,
  maskKey,
  pollUntilDone,
  regenerateScene,
  remoteHost,
  segmentText,
  splitText,
  stitchBatch,
  translateSegments,
  translationProgress,
  videoUrl,
} from "./api.js";
import { grabPageText } from "./grab.js";

const POLL_MS = 3000;
/** Characters of 抓取頁面文字, and of the text a 快速單支 clip is made from. */
const SINGLE_CHARS = 2000;
/** Characters of 抓取全章. */
const FULL_GRAB_CHARS = 50000;
/** The server's limit on the text of one `/split`. */
const MAX_SPLIT_CHARS = 100000;
/** How long the popup waits for a batch before it stops polling. */
const BATCH_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_LLM_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_LLM_MODEL = "deepseek/deepseek-chat";
/** Drafts typed into a textarea are saved this long after the last keystroke. */
const SAVE_DELAY_MS = 300;
/**
 * State kept in `chrome.storage.local` next to the fields of `PERSISTED`: the translation, the
 * scene plan with its batch, and the last single clip. No key is ever part of these.
 */
const TRANSLATION_KEY = "translationDraft";
const CHAPTER_KEY = "chapterDraft";
const SINGLE_KEY = "singleJob";

const NEED_VIDEO_KEY = "還沒有影片 API key：請貼在這裡，按「完成」後再試一次。";
const NEED_LLM_KEY = "翻譯和整章分鏡需要文字 LLM 的 API key：請貼在這裡，按「完成」後再試一次。";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function message(err) {
  return err instanceof Error && err.message !== "" ? err.message : String(err);
}

function show(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle("error", isError);
}

function serverUrl() {
  return $("serverUrl").value.trim() || DEFAULT_SERVER_URL;
}

// ---- Storage --------------------------------------------------------------------------------

function storeSet(key, value) {
  chrome.storage.local.set({ [key]: value }).catch(() => {});
}

function storeRemove(key) {
  chrome.storage.local.remove(key).catch(() => {});
}

/** Keep the field `key` in `chrome.storage.local` under its id; an emptied field clears the entry. */
function saveField(key) {
  const input = $(key);
  const value = input.type === "checkbox" ? (input.checked ? "1" : "") : input.value;
  // A text is kept as typed (its paragraphs matter); everything else is a single trimmed value.
  const kept = input.tagName === "TEXTAREA" ? (value.trim() === "" ? "" : value) : value.trim();
  if (kept === "") {
    storeRemove(key);
  } else {
    storeSet(key, kept);
  }
}

const pendingSaves = new Map();

/** Run `save` a moment from now, replacing an earlier one waiting under the same name. */
function saveSoon(name, save) {
  clearTimeout(pendingSaves.get(name)?.timer);
  const entry = { save, timer: setTimeout(() => flushSave(name), SAVE_DELAY_MS) };
  pendingSaves.set(name, entry);
}

function flushSave(name) {
  const entry = pendingSaves.get(name);
  if (entry) {
    clearTimeout(entry.timer);
    pendingSaves.delete(name);
    entry.save();
  }
}

/** Fill the fields from storage. Resolves to everything read, the drafts included. */
async function restore() {
  let saved = {};
  try {
    saved = await chrome.storage.local.get([...PERSISTED, TRANSLATION_KEY, CHAPTER_KEY, SINGLE_KEY]);
  } catch {
    // Nothing saved yet, or storage is unavailable: the defaults stand.
  }
  for (const key of PERSISTED) {
    const value = saved[key];
    const input = $(key);
    if (typeof value !== "string" || value === "") {
      continue;
    }
    if (input.type === "checkbox") {
      input.checked = value === "1";
      continue;
    }
    // A select only takes a value it has an option for; anything else leaves its default.
    if (input.options && !Array.from(input.options).some((option) => option.value === value)) {
      continue;
    }
    input.value = value;
    if (key === "provider") {
      // Its suggestions and default model first; the saved model, if any, comes next in the list.
      useProvider();
    }
  }
  return saved;
}

// ---- Settings view --------------------------------------------------------------------------

/** Fill the model suggestions for the selected provider and switch to its default model. */
function useProvider() {
  const models = MODELS[$("provider").value] ?? [];
  const list = $("models");
  list.textContent = "";
  for (const model of models) {
    const option = document.createElement("option");
    option.value = model;
    list.appendChild(option);
  }
  $("model").value = models[0] ?? "";
  $("providerName").textContent = $("provider").value;
}

/** Open the settings view; with `focusId`, on that field, and with `notice` saying why. */
function showSettings(focusId, notice = "") {
  $("mainView").hidden = true;
  $("settingsView").hidden = false;
  const bar = $("settingsNotice");
  bar.textContent = notice;
  bar.hidden = notice === "";
  updateKeys();
  if (focusId) {
    const field = $(focusId);
    const fold = field.closest("details");
    if (fold) {
      fold.open = true;
    }
    field.focus();
  }
}

function showMain() {
  $("settingsView").hidden = true;
  $("mainView").hidden = false;
  refreshMain();
  if (serverUrl() !== checkedUrl) {
    checkHealth();
  }
}

/** `true` when the key field `id` is filled in; otherwise the settings open on it, saying why. */
function requireKey(id, notice) {
  if ($(id).value.trim() !== "") {
    return true;
  }
  showSettings(id, notice);
  return false;
}

/** A stored key shows as 「已儲存 ••••末四碼」 with a button that removes it. */
function updateKeys() {
  for (const id of ["apiKey", "llmApiKey"]) {
    const masked = maskKey($(id).value);
    $(`${id}Saved`).textContent = masked === "" ? "尚未設定" : `已儲存 ${masked}`;
    $(`${id}Clear`).hidden = masked === "";
  }
}

function clearKey(id) {
  $(id).value = "";
  saveField(id);
  updateKeys();
}

/** The keys go to the server: when that is not this machine, the main view says where. */
function updateServerNote() {
  const host = remoteHost(serverUrl());
  $("serverHost").hidden = host === "";
  $("serverHost").textContent = host === "" ? "" : `Server：${host} — 你的 API key 會送到這台主機`;
}

/** The server URL the last health check was for. */
let checkedUrl;

/** Ask the server whether it is there. The result goes to the settings; a failure also to the red bar of the main view. */
async function checkHealth() {
  const out = $("healthResult");
  const button = $("checkHealth");
  const base = serverUrl();
  checkedUrl = base;
  button.disabled = true;
  show(out, "檢查中…");
  let ok = "";
  let problem = "";
  try {
    const info = await health(base);
    if (info.ok === true) {
      ok = `連線正常（providers: ${Array.isArray(info.providers) ? info.providers.join(", ") : ""}）`;
    } else {
      problem = "server 有回應，但不是 ViVid server";
    }
  } catch (err) {
    problem = `連線失敗：${message(err)}`;
  }
  if (checkedUrl !== base) {
    return; // a newer check, for another URL, is under way
  }
  button.disabled = false;
  show(out, problem === "" ? ok : problem, problem !== "");
  $("serverDown").hidden = problem === "";
  $("serverDownText").textContent = problem === "" ? "" : `連不上 server（${base}）— ${problem}`;
}

// ---- ① 抓出文本 ------------------------------------------------------------------------------

/** Run `grabPageText(limit)` in the active tab. Resolves to the text; throws when there is none. */
async function grabFromTab(limit) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) {
    throw new Error("找不到目前的分頁");
  }
  const results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: grabPageText, args: [limit] });
  const grabbed = results?.[0]?.result;
  if (typeof grabbed !== "string" || grabbed === "") {
    throw new Error("這個頁面沒有抓到文字");
  }
  return grabbed;
}

async function grab(button, limit) {
  button.disabled = true;
  try {
    const grabbed = await grabFromTab(limit);
    $("mainText").value = grabbed;
    saveField("mainText");
    textChanged();
    show($("grabStatus"), `已抓取 ${grabbed.length} 字`);
  } catch (err) {
    show($("grabStatus"), `抓取失敗：${message(err)}`, true);
  } finally {
    button.disabled = false;
  }
}

function textChanged() {
  const count = $("mainText").value.length;
  const over = count > MAX_SPLIT_CHARS;
  show($("textCount"), over ? `${count} 字（超過上限 ${MAX_SPLIT_CHARS} 字）` : `${count} 字`, over);
  renderTranslation();
}

// ---- ② 翻譯: for reading and copying; the video never uses it ---------------------------------

const translation = {
  /** The text that was translated, and into what. */
  source: "",
  targetLang: "",
  /** `source` cut into segments, and what became of each (see `translateSegments`). */
  segments: [],
  results: [],
  busy: false,
};

/** The user's own text LLM, or `undefined` after opening the settings because its key is missing. */
function llmConfig() {
  if (!requireKey("llmApiKey", NEED_LLM_KEY)) {
    return undefined;
  }
  return {
    apiKey: $("llmApiKey").value.trim(),
    baseUrl: $("llmBaseUrl").value.trim() || DEFAULT_LLM_BASE_URL,
    model: $("llmModel").value.trim() || DEFAULT_LLM_MODEL,
  };
}

function languageName(code) {
  return TARGET_LANGS.find(([value]) => value === code)?.[1] ?? code;
}

function saveTranslation() {
  if (translation.segments.length === 0) {
    storeRemove(TRANSLATION_KEY);
    return;
  }
  storeSet(TRANSLATION_KEY, {
    source: translation.source,
    targetLang: translation.targetLang,
    // A segment caught mid-flight is simply not translated yet.
    results: translation.results.map((result) =>
      result?.status === "done" || result?.status === "failed" ? result : { status: "pending" },
    ),
  });
}

function restoreTranslation(saved) {
  if (!saved || typeof saved.source !== "string" || !Array.isArray(saved.results)) {
    return;
  }
  const segments = segmentText(saved.source);
  if (segments.length === 0 || segments.length !== saved.results.length) {
    return; // cut differently than when it was saved: the pieces no longer line up
  }
  translation.source = saved.source;
  translation.targetLang = typeof saved.targetLang === "string" ? saved.targetLang : DEFAULT_TARGET_LANG;
  translation.segments = segments;
  translation.results = saved.results;
  if (TARGET_LANGS.some(([code]) => code === translation.targetLang)) {
    $("targetLang").value = translation.targetLang;
  }
}

function renderTranslation() {
  const { busy, results, segments } = translation;
  const has = segments.length > 0;
  const { total, done, failed, short, costUsd } = translationProgress(results);
  $("translate").disabled = busy;
  $("translate").textContent = has ? "重新翻譯" : "翻譯";
  $("translationBox").hidden = !has;
  $("retryFailed").hidden = busy || !has || done === total;
  if (!has) {
    $("translateParts").replaceChildren();
    return;
  }
  const joined = joinTranslation(results);
  if ($("translation").value !== joined) {
    $("translation").value = joined;
  }

  const language = languageName(translation.targetLang);
  let line = busy
    ? `翻譯中（${language}）… ${done}/${total} 段`
    : done === total
      ? `翻譯完成（${language}）：${done}/${total} 段`
      : `已翻譯 ${done}/${total} 段（${language}），${total - done} 段未完成`;
  if (typeof costUsd === "number") {
    line += `・花費 $${costUsd.toFixed(4)}`;
  }
  if (!busy && translation.source !== $("mainText").value) {
    line += "\n原文在翻譯之後改過：這是舊文字的譯文。";
  }
  show($("translateStatus"), line, !busy && (failed > 0 || short > 0));

  // Only the segments that need a look are listed: the failed ones, and replies too short to be a translation.
  const rows = [];
  results.forEach((result, index) => {
    const failedHere = result?.status === "failed";
    if (!failedHere && !(result?.status === "done" && result.short)) {
      return;
    }
    const text = document.createElement("span");
    text.className = "error";
    text.textContent = failedHere
      ? `第 ${index + 1} 段失敗：${result.error || "no error reported"}`
      : `第 ${index + 1} 段的譯文異常地短，可能不是完整的翻譯`;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "重試";
    retry.disabled = busy;
    retry.addEventListener("click", () => runTranslation([index]));
    const row = document.createElement("div");
    row.className = "part";
    row.append(text, retry);
    rows.push(row);
  });
  $("translateParts").replaceChildren(...rows);
}

/** 翻譯: cut the text into segments and translate them all, from scratch. */
async function translateAll() {
  if (translation.busy) {
    return;
  }
  const text = $("mainText").value;
  if (text.trim() === "") {
    show($("translateStatus"), "請先抓取或貼上文字", true);
    return;
  }
  if (!llmConfig()) {
    return;
  }
  translation.source = text;
  translation.targetLang = $("targetLang").value;
  translation.segments = segmentText(text);
  translation.results = [];
  show($("copyStatus"), "");
  await runTranslation();
}

/** Translate the segments in `only`, or without it every segment that is not done yet. */
async function runTranslation(only) {
  if (translation.busy || translation.segments.length === 0) {
    return;
  }
  const llm = llmConfig();
  if (!llm) {
    return;
  }
  translation.busy = true;
  renderTranslation();
  try {
    translation.results = await translateSegments(serverUrl(), translation.segments, {
      llm,
      targetLang: translation.targetLang,
      results: translation.results,
      only,
      onUpdate(_index, _result, results) {
        translation.results = results;
        renderTranslation();
        saveSoon(TRANSLATION_KEY, saveTranslation);
      },
    });
  } finally {
    translation.busy = false;
    renderTranslation();
    saveSoon(TRANSLATION_KEY, saveTranslation);
    flushSave(TRANSLATION_KEY);
  }
}

async function copyTranslation() {
  const box = $("translation");
  try {
    await navigator.clipboard.writeText(box.value);
  } catch {
    box.select();
    document.execCommand("copy");
  }
  show($("copyStatus"), "已複製");
}

// ---- ③ 製作影片 ------------------------------------------------------------------------------

function isSingle() {
  return $("quickSingle").checked;
}

/** Show the half of ③ that belongs to the chosen path, and what that path will cost. */
function updateMode() {
  const single = isSingle();
  $("singleArea").hidden = !single;
  $("chapterArea").hidden = single;
  $("modeNote").textContent = single
    ? `只用原文的前 ${SINGLE_CHARS} 字生成一支短片；不需要文字 LLM 的 key。`
    : "整章：先把原文拆成分鏡，確認段數和預估費用後，每段各生成一支短片，再合併成一支影片。";
  if (single) {
    const cost = estimateCost([0], $("provider").value, $("duration").value, $("resolution").value);
    $("estimate").textContent = cost === undefined ? "費用依模型而定" : `預估 ≈$${cost.toFixed(2)}（一支短片）`;
  } else {
    $("estimate").textContent = chapter.planned ? "" : "產生分鏡只會呼叫文字 LLM；影片要等你按下「開始生成」才開始計費。";
  }
  updateMakeButton();
}

function updateMakeButton() {
  const button = $("makeVideo");
  button.disabled = isSingle() ? single.busy : chapter.busy;
  button.textContent = !isSingle() && chapter.planned ? "重新產生分鏡" : "製作影片";
}

// ---- 快速單支: one clip straight from the text, no LLM ------------------------------------------

const single = { busy: false };

/** Run one single-clip operation; a click while another one runs is ignored. An error ends up, in red, in its status line. */
async function singleOp(operation) {
  if (single.busy) {
    return;
  }
  single.busy = true;
  updateMakeButton();
  try {
    await operation();
  } catch (err) {
    show($("status"), `錯誤：${message(err)}`, true);
  } finally {
    single.busy = false;
    updateMakeButton();
  }
}

function showVideo(base, id) {
  const result = $("result");
  if (result.firstChild) {
    return;
  }
  const url = videoUrl(base, id);
  const video = document.createElement("video");
  video.controls = true;
  video.src = url;
  // The server is another origin, so Chrome ignores the `download` attribute; `?download=1`
  // makes the server answer with Content-Disposition: attachment, which saves the clip
  // directly. The new tab keeps the popup (and the player) alive while it does.
  const link = document.createElement("a");
  link.href = url + "?download=1";
  link.download = `vivid-${id}.mp4`;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "下載影片";
  result.append(video, link);
}

function showCost(job) {
  $("cost").textContent = typeof job.costUsd === "number" ? `花費：$${job.costUsd}（USD）` : "花費：供應商未回報";
}

async function startSingle() {
  if (!requireKey("apiKey", NEED_VIDEO_KEY)) {
    return;
  }
  const body = buildGenerateBody($("provider").value, $("apiKey").value, {
    model: $("model").value,
    prompt: composePrompt(clipText($("mainText").value.trim(), SINGLE_CHARS), $("notes").value),
    duration: $("duration").value,
    resolution: $("resolution").value,
  });
  const base = serverUrl();
  $("result").replaceChildren();
  $("cost").textContent = "";
  show($("status"), "送出中…");
  const started = Date.now();
  const job = await generate(base, body);
  // Remembered, so the clip is still reachable when the popup was closed while it rendered.
  storeSet(SINGLE_KEY, { id: job.id, base, started });
  await watchSingle(base, job, started);
}

/** Follow a submitted job to its end: the status line counts the seconds, the clip plays as soon as it is ready. */
async function watchSingle(base, submitted, started) {
  const status = $("status");
  let job = submitted;
  let state = job.status;
  const tick = () => show(status, `${state}（${Math.round((Date.now() - started) / 1000)}s）`);
  tick();
  const ticker = setInterval(tick, 1000);
  try {
    if (job.status !== "failed") {
      job = await pollUntilDone(base, job.id, fetch, {
        intervalMs: POLL_MS,
        onUpdate(update) {
          if (update.status === "succeeded") {
            // Play as soon as the clip is ready; the cost may settle a few polls later.
            state = "succeeded，等待費用結算";
            showVideo(base, update.id ?? job.id);
          } else if (!state.startsWith("succeeded")) {
            state = update.status;
          }
          tick();
        },
      });
    }
  } finally {
    clearInterval(ticker);
  }
  if (job.status === "failed") {
    storeRemove(SINGLE_KEY);
    show(status, `failed：${job.error || "no error reported"}`, true);
    return;
  }
  showVideo(base, job.id);
  show(status, `完成（${Math.round((Date.now() - started) / 1000)}s）`);
  showCost(job);
}

/** On opening: the last single clip, if the server still has it — finished, or still rendering. */
async function resumeSingle(saved) {
  if (!saved || typeof saved.id !== "string" || typeof saved.base !== "string") {
    return;
  }
  let job;
  try {
    job = await getJob(saved.base, saved.id);
  } catch (err) {
    if (err?.status === 404) {
      storeRemove(SINGLE_KEY); // the server was restarted: the clip is gone
    }
    return;
  }
  if (single.busy) {
    return; // a new clip was started meanwhile
  }
  if (job.status === "failed") {
    storeRemove(SINGLE_KEY);
    return;
  }
  if (job.status === "succeeded") {
    showVideo(saved.base, saved.id);
    show($("status"), "上次生成的短片");
    showCost(job);
    return;
  }
  const started = typeof saved.started === "number" ? saved.started : Date.now();
  await singleOp(() => watchSingle(saved.base, { ...job, id: saved.id }, started));
}

// ---- 整章: text → scene plan → one clip per scene → one stitched video --------------------------

const chapter = {
  /**
   * The plan, in order: `{ title, prompt, view }`, where `view` holds the scene's elements.
   * Once a batch exists each scene also has the server's `{ id, status, error, costUsd }`.
   */
  scenes: [],
  /** Whether a plan has been made (it may since have been emptied by deleting its scenes). */
  planned: false,
  /** The batch being generated, and the server it lives on. `""` while there is only a plan. */
  batchId: "",
  base: "",
  /** One operation at a time; the section's buttons are disabled while it runs. */
  busy: false,
  /** Bumped by every operation, so a background wait left over from an earlier one lets go. */
  run: 0,
};

function isTerminal(scene) {
  return scene.status === "succeeded" || scene.status === "failed";
}

/** The plan and its batch survive the popup closing: the prompts, the batch id, each scene's id. */
function saveChapter() {
  if (!chapter.planned) {
    storeRemove(CHAPTER_KEY);
    return;
  }
  storeSet(CHAPTER_KEY, {
    scenes: chapter.scenes.map((scene) => ({ title: scene.title, prompt: scene.prompt, id: scene.id ?? "" })),
    batchId: chapter.batchId,
    base: chapter.base,
  });
}

function restoreChapter(saved) {
  if (!saved || !Array.isArray(saved.scenes)) {
    return;
  }
  const scenes = [];
  for (const scene of saved.scenes) {
    if (scene && typeof scene.title === "string" && typeof scene.prompt === "string") {
      scenes.push({ title: scene.title, prompt: scene.prompt, id: typeof scene.id === "string" ? scene.id : "" });
    }
  }
  chapter.scenes = scenes;
  chapter.planned = true;
  const hasBatch = typeof saved.batchId === "string" && saved.batchId !== "" && typeof saved.base === "string";
  chapter.batchId = hasBatch ? saved.batchId : "";
  chapter.base = hasBatch ? saved.base : "";
}

/** Typed text lives in the textareas: take it into the plan before anything re-renders. */
function syncPrompts() {
  for (const scene of chapter.scenes) {
    if (scene.view) {
      scene.prompt = scene.view.prompt.value;
    }
  }
}

/** 「N 段・預估 $X」 next to 開始生成: the one place the user confirms a spend. */
function updatePlanHeader() {
  if (!chapter.planned) {
    $("planHeader").textContent = "";
    return;
  }
  const cost = estimateCost(chapter.scenes, $("provider").value, $("duration").value, $("resolution").value);
  const estimate = cost === undefined ? "費用依模型而定" : `預估 ≈$${cost.toFixed(2)}`;
  $("planHeader").textContent = `${chapter.scenes.length} 段・${estimate}`;
}

/**
 * Refresh what changes without touching the textareas: each scene's status line and button,
 * the header, and the section's buttons.
 */
function updateChapter() {
  const generating = chapter.batchId !== "";
  for (const scene of chapter.scenes) {
    if (!scene.view) {
      continue;
    }
    const { action, status } = scene.view;
    if (!generating) {
      action.disabled = chapter.busy;
      show(status, "");
      continue;
    }
    // 重生 is for a scene that has finished, one way or the other.
    action.disabled = chapter.busy || !isTerminal(scene) || !scene.id;
    if (scene.status === "failed") {
      show(status, `failed：${scene.error || "no error reported"}`, true);
    } else if (scene.status === "succeeded") {
      show(status, typeof scene.costUsd === "number" ? `succeeded $${scene.costUsd}` : "succeeded");
      // The scene's own clip: still there when stitching is not possible.
      const clip = document.createElement("a");
      clip.href = videoUrl(chapter.base, scene.id);
      clip.target = "_blank";
      clip.rel = "noopener";
      clip.textContent = "片段";
      status.appendChild(clip);
    } else {
      show(status, scene.status || "queued");
    }
  }
  updatePlanHeader();
  $("confirm").hidden = !chapter.planned || chapter.scenes.length === 0;
  $("planDetails").hidden = !chapter.planned;
  const start = $("startBatch");
  start.disabled = chapter.busy;
  start.textContent = generating ? "重新生成全部" : "開始生成";
  updateMode();
}

/** Rebuild the scene list: the plan (prompt + 刪除), or once generating the progress list (prompt + status + 重生). */
function renderPlan() {
  syncPrompts();
  const generating = chapter.batchId !== "";
  const rows = chapter.scenes.map((scene, index) => {
    const title = document.createElement("div");
    title.className = "scene-title";
    title.textContent = `${index + 1}. ${scene.title}`;
    const action = document.createElement("button");
    action.type = "button";
    if (generating) {
      action.textContent = "重生";
      action.addEventListener("click", () => batchOp(() => regenerate(scene)));
    } else {
      action.textContent = "刪除";
      action.addEventListener("click", () => removeScene(scene));
    }
    const head = document.createElement("div");
    head.className = "scene-head";
    head.append(title, action);
    const prompt = document.createElement("textarea");
    prompt.spellcheck = false;
    prompt.value = scene.prompt;
    prompt.addEventListener("input", () => {
      scene.prompt = prompt.value;
      saveSoon(CHAPTER_KEY, saveChapter);
    });
    const status = document.createElement("div");
    status.className = "scene-status";
    const row = document.createElement("div");
    row.className = "scene";
    row.append(head, prompt, status);
    scene.view = { prompt, action, status };
    return row;
  });
  $("plan").replaceChildren(...rows);
  updateChapter();
}

function removeScene(scene) {
  if (chapter.busy || chapter.batchId !== "") {
    return;
  }
  syncPrompts();
  chapter.scenes = chapter.scenes.filter((candidate) => candidate !== scene);
  saveChapter();
  renderPlan();
}

/**
 * Run one 整章 operation; a click while another one runs is ignored. An error ends up, in red,
 * in the section's status line. Resolves to whether the operation ran.
 */
async function chapterOp(operation) {
  if (chapter.busy) {
    return false;
  }
  chapter.busy = true;
  chapter.run += 1;
  updateChapter();
  try {
    await operation();
  } catch (err) {
    show($("chapterStatus"), `錯誤：${message(err)}`, true);
  } finally {
    chapter.busy = false;
    updateChapter();
  }
  return true;
}

/** An operation on the batch; afterwards a late-settled cost is picked up in the background. */
async function batchOp(operation) {
  if (await chapterOp(operation)) {
    await settleCosts(chapter.run);
  }
}

/** 製作影片 (整章): `POST /split` with the original text and the user's own LLM, then show the plan to confirm. */
async function makePlan() {
  const text = $("mainText").value;
  if (text.trim() === "") {
    throw new Error("請先抓取或貼上文字");
  }
  if (text.length > MAX_SPLIT_CHARS) {
    throw new Error(`文字有 ${text.length} 字，超過上限 ${MAX_SPLIT_CHARS} 字`);
  }
  const llm = llmConfig();
  if (!llm) {
    return;
  }
  const mature = $("llmMature").value === "off" ? "off" : "adapt";

  show($("chapterStatus"), "產生分鏡中…");
  const plan = await splitText(serverUrl(), { text, llm, mature });
  const scenes = [];
  for (const scene of plan.scenes) {
    if (scene && typeof scene.prompt === "string" && scene.prompt.trim() !== "") {
      const title = typeof scene.title === "string" && scene.title !== "" ? scene.title : `Scene ${scenes.length + 1}`;
      scenes.push({ title, prompt: scene.prompt });
    }
  }
  if (scenes.length === 0) {
    throw new Error("沒有產生任何分鏡");
  }
  // A new plan starts over: whatever batch was on screen is no longer what the list shows.
  chapter.scenes = scenes;
  chapter.planned = true;
  chapter.batchId = "";
  chapter.base = "";
  $("chapterResult").replaceChildren();
  $("planDetails").open = false;
  saveChapter();
  renderPlan();
  show($("chapterStatus"), "分鏡好了：確認段數和預估費用後按「開始生成」。要改內容可以展開「分鏡」。");
}

/** 開始生成: one `POST /batches` for the whole plan, then watch it through to the stitched video. */
async function startBatch() {
  syncPrompts();
  if (chapter.scenes.length === 0) {
    throw new Error("沒有分鏡可以生成");
  }
  const empty = chapter.scenes.findIndex((scene) => scene.prompt.trim() === "");
  if (empty !== -1) {
    $("planDetails").open = true;
    throw new Error(`第 ${empty + 1} 段的 prompt 是空的`);
  }
  if (!requireKey("apiKey", NEED_VIDEO_KEY)) {
    return;
  }
  // Provider, key, model, duration and resolution come from the settings, validated like a single clip's.
  const provider = $("provider").value;
  const built = chapter.scenes.map((scene) =>
    buildGenerateBody(provider, $("apiKey").value, {
      model: $("model").value,
      prompt: scene.prompt,
      duration: $("duration").value,
      resolution: $("resolution").value,
    }),
  );
  const base = serverUrl();

  show($("chapterStatus"), "送出中…");
  const batch = await createBatch(base, {
    provider,
    apiKey: built[0].apiKey,
    model: built[0].request.model,
    scenes: built.map(({ request }) => ({
      prompt: request.prompt,
      durationSec: request.durationSec,
      resolution: request.resolution,
    })),
  });
  chapter.base = base;
  chapter.batchId = batch.id;
  chapter.scenes.forEach((scene, index) => {
    // The server answers with the scenes in the order they were sent.
    const created = batch.scenes[index];
    scene.id = typeof created?.id === "string" ? created.id : "";
    scene.status = scene.id === "" ? "failed" : created.status;
    scene.error = scene.id === "" ? "server did not return this scene" : created.error;
    scene.costUsd = undefined;
  });
  $("chapterResult").replaceChildren();
  saveChapter();
  renderPlan();
  await watchBatch();
}

/** 重生: generate one finished scene again with whatever its textarea says now. */
async function regenerate(scene) {
  const { base, batchId: id } = chapter;
  const prompt = scene.view.prompt.value;
  if (prompt.trim() === "") {
    throw new Error(`第 ${chapter.scenes.indexOf(scene) + 1} 段的 prompt 是空的`);
  }
  show($("chapterStatus"), "重新送出中…");
  const fresh = await regenerateScene(base, id, scene.id, { prompt });
  scene.prompt = prompt;
  scene.status = typeof fresh.status === "string" ? fresh.status : "queued";
  scene.error = fresh.error;
  scene.costUsd = undefined;
  // The server dropped its stitched video along with the old clip.
  $("chapterResult").replaceChildren();
  saveChapter();
  updateChapter();
  await watchBatch();
}

/** Take the server's view of the batch into the plan, matching scenes by id. */
function applyBatch(batch) {
  const fresh = new Map();
  for (const scene of Array.isArray(batch.scenes) ? batch.scenes : []) {
    fresh.set(scene?.id, scene);
  }
  for (const scene of chapter.scenes) {
    const update = fresh.get(scene.id);
    if (update) {
      scene.status = update.status;
      scene.error = update.error;
      scene.costUsd = update.costUsd;
    } else if (!isTerminal(scene)) {
      scene.status = "failed";
      scene.error = "the server no longer has this scene";
    }
  }
  updateChapter();
}

/**
 * Poll `GET /batches/{id}` every 3 s until every scene is terminal, then stitch what succeeded
 * and show the video. Throws when polling keeps failing or the batch takes too long; a stitch
 * that fails is reported inline and leaves the per-scene clips reachable.
 */
async function watchBatch() {
  const { base, batchId: id } = chapter;
  const status = $("chapterStatus");
  const total = chapter.scenes.length;
  const started = Date.now();
  let errors = 0;
  while (!chapter.scenes.every(isTerminal)) {
    show(status, `生成中… ${chapter.scenes.filter(isTerminal).length}/${total} 段完成`);
    if (Date.now() - started >= BATCH_TIMEOUT_MS) {
      throw new Error(`等了 ${Math.round(BATCH_TIMEOUT_MS / 60000)} 分鐘仍未完成，已停止等待`);
    }
    await sleep(POLL_MS);
    let batch;
    try {
      batch = await getBatch(base, id);
    } catch (err) {
      errors += 1;
      if (errors > MAX_POLL_ERRORS) {
        throw err;
      }
      continue;
    }
    errors = 0;
    applyBatch(batch);
  }

  const succeeded = chapter.scenes.filter((scene) => scene.status === "succeeded").length;
  if (succeeded === 0) {
    show(status, "沒有任何一段成功，無法合併", true);
    return;
  }
  show(status, "合併影片中…");
  try {
    await stitchBatch(base, id);
  } catch (err) {
    show(status, `合併失敗：${message(err)}（各段短片仍可從「分鏡」裡的「片段」開啟）`, true);
    $("planDetails").open = true;
    return;
  }
  showChapterVideo(base, id);
  show(status, `完成：已合併 ${succeeded}/${total} 段`);
}

/** On opening: pick the saved batch up where the server has it — still generating, finished, or gone. */
async function resumeBatch() {
  const { base, batchId: id } = chapter;
  show($("chapterStatus"), "讀取上次的生成進度…");
  let batch;
  try {
    batch = await getBatch(base, id);
  } catch (err) {
    if (err?.status !== 404) {
      throw err;
    }
    // The server was restarted (batches live in its memory): the plan is still good.
    chapter.batchId = "";
    chapter.base = "";
    for (const scene of chapter.scenes) {
      scene.id = "";
      scene.status = undefined;
      scene.error = undefined;
      scene.costUsd = undefined;
    }
    saveChapter();
    renderPlan();
    show($("chapterStatus"), "上次的生成已經不在 server 上（server 重新啟動過？）。分鏡還在，可以重新生成。", true);
    return;
  }
  applyBatch(batch);
  if (batch.stitched === true && chapter.scenes.every(isTerminal)) {
    const succeeded = chapter.scenes.filter((scene) => scene.status === "succeeded").length;
    showChapterVideo(base, id);
    show($("chapterStatus"), `完成：已合併 ${succeeded}/${chapter.scenes.length} 段`);
    return;
  }
  await watchBatch();
}

function showChapterVideo(base, id) {
  // A re-stitched video lives at the same URL; a throwaway query keeps the player from
  // showing an earlier cut.
  const cut = `v=${Date.now()}`;
  const video = document.createElement("video");
  video.controls = true;
  video.src = `${batchVideoUrl(base, id)}?${cut}`;
  // Same as the single clip's link: `?download=1` makes the server answer with an attachment.
  const link = document.createElement("a");
  link.href = `${batchVideoUrl(base, id, true)}&${cut}`;
  link.download = `vivid-batch-${id}.mp4`;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "下載影片";
  $("chapterResult").replaceChildren(video, link);
}

/**
 * Some providers settle a clip's cost a little after it is done: look a few more times,
 * quietly, once the buttons are free again. Stops as soon as another operation starts.
 */
async function settleCosts(run) {
  const { base, batchId: id } = chapter;
  const unsettled = () => chapter.scenes.some((scene) => scene.status === "succeeded" && typeof scene.costUsd !== "number");
  for (let polls = 0; polls < MAX_COST_POLLS && id !== "" && unsettled(); polls += 1) {
    await sleep(POLL_MS);
    if (run !== chapter.run) {
      return;
    }
    let batch;
    try {
      batch = await getBatch(base, id);
    } catch {
      continue; // the cost is a nicety: never an error
    }
    if (run !== chapter.run) {
      return;
    }
    applyBatch(batch);
  }
}

// ---- Wiring ---------------------------------------------------------------------------------

/** Everything in the main view that follows the settings or the text. */
function refreshMain() {
  updateKeys();
  updateServerNote();
  textChanged();
  updateChapter();
}

for (const id of ["targetLang", "defaultTargetLang"]) {
  for (const [code, label] of TARGET_LANGS) {
    const option = document.createElement("option");
    option.value = code;
    option.textContent = label;
    $(id).appendChild(option);
  }
  $(id).value = DEFAULT_TARGET_LANG;
}
$("provider").value = DEFAULT_PROVIDER;
useProvider();

for (const key of PERSISTED) {
  const input = $(key);
  // A long text is not written to storage on every keystroke.
  const save = input.tagName === "TEXTAREA" ? () => saveSoon(key, () => saveField(key)) : () => saveField(key);
  input.addEventListener("input", save);
  input.addEventListener("change", save);
}
// Closing the popup must not lose the last few keystrokes.
window.addEventListener("pagehide", () => {
  for (const name of [...pendingSaves.keys()]) {
    flushSave(name);
  }
});

$("openSettings").addEventListener("click", () => ($("settingsView").hidden ? showSettings() : showMain()));
$("closeSettings").addEventListener("click", showMain);
$("serverDownSettings").addEventListener("click", () => showSettings("serverUrl"));
$("checkHealth").addEventListener("click", checkHealth);
$("serverUrl").addEventListener("input", updateServerNote);
$("serverUrl").addEventListener("change", checkHealth);
for (const id of ["apiKey", "llmApiKey"]) {
  $(id).addEventListener("input", updateKeys);
  $(`${id}Clear`).addEventListener("click", () => clearKey(id));
}
$("provider").addEventListener("change", () => {
  useProvider();
  saveField("model"); // the provider's default model replaced whatever was saved
});
$("defaultTargetLang").addEventListener("change", () => {
  $("targetLang").value = $("defaultTargetLang").value;
});
// The estimates follow the provider, the duration and the resolution.
for (const id of ["provider", "duration", "resolution"]) {
  $(id).addEventListener("input", updateChapter);
  $(id).addEventListener("change", updateChapter);
}

$("mainText").addEventListener("input", textChanged);
$("grabFull").addEventListener("click", () => grab($("grabFull"), FULL_GRAB_CHARS));
$("grab").addEventListener("click", () => grab($("grab"), SINGLE_CHARS));

$("translate").addEventListener("click", translateAll);
$("retryFailed").addEventListener("click", () => runTranslation());
$("copyTranslation").addEventListener("click", copyTranslation);

$("quickSingle").addEventListener("change", updateMode);
$("makeVideo").addEventListener("click", () => (isSingle() ? singleOp(startSingle) : chapterOp(makePlan)));
$("startBatch").addEventListener("click", () => batchOp(startBatch));

const saved = await restore();
$("targetLang").value = $("defaultTargetLang").value;
restoreTranslation(saved[TRANSLATION_KEY]);
restoreChapter(saved[CHAPTER_KEY]);
renderPlan();
refreshMain();
checkHealth();
resumeSingle(saved[SINGLE_KEY]);
if (chapter.batchId !== "") {
  batchOp(resumeBatch);
}
