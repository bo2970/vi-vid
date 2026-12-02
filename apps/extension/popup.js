// Popup wiring: DOM and chrome.* only. The logic lives in api.js and grab.js.
import {
  DEFAULT_PROVIDER,
  DEFAULT_SERVER_URL,
  MAX_COST_POLLS,
  MAX_POLL_ERRORS,
  MODELS,
  batchVideoUrl,
  buildGenerateBody,
  composePrompt,
  createBatch,
  estimateCost,
  generate,
  getBatch,
  health,
  pollUntilDone,
  regenerateScene,
  splitText,
  stitchBatch,
  videoUrl,
} from "./api.js";
import { grabPageText } from "./grab.js";

const POLL_MS = 3000;
/** Characters grabbed for the single clip's prompt, and for the 整章模式 text. */
const SINGLE_GRAB_CHARS = 2000;
const FULL_GRAB_CHARS = 50000;
/** The server's limit on the text of one `/split`. */
const MAX_SPLIT_CHARS = 100000;
/** How long the popup waits for a batch before it stops polling. */
const BATCH_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_LLM_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_LLM_MODEL = "deepseek/deepseek-chat";
/** Fields kept in `chrome.storage.local`; the element id is the storage key. */
const PERSISTED = ["serverUrl", "apiKey", "llmBaseUrl", "llmModel", "llmApiKey", "llmMature"];

const $ = (id) => document.getElementById(id);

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
}

/** Keep a field in `chrome.storage.local` under `key`; an emptied field clears the entry. */
function persist(input, key) {
  const save = () => {
    const value = input.value.trim();
    const done = value === "" ? chrome.storage.local.remove(key) : chrome.storage.local.set({ [key]: value });
    done.catch(() => {});
  };
  input.addEventListener("input", save);
  input.addEventListener("change", save);
}

async function restore() {
  try {
    const saved = await chrome.storage.local.get(PERSISTED);
    for (const key of PERSISTED) {
      const value = saved[key];
      const input = $(key);
      if (typeof value !== "string" || value === "") {
        continue;
      }
      // A select only takes a value it has an option for; anything else leaves its default.
      if (input.options && !Array.from(input.options).some((option) => option.value === value)) {
        continue;
      }
      input.value = value;
    }
  } catch {
    // Nothing saved yet, or storage is unavailable: the defaults stand.
  }
}

async function checkHealth() {
  const out = $("healthResult");
  const button = $("checkHealth");
  button.disabled = true;
  show(out, "檢查中…");
  try {
    const info = await health(serverUrl());
    const providers = Array.isArray(info.providers) ? info.providers.join(", ") : "";
    show(out, info.ok === true ? `連線正常（providers: ${providers}）` : "server 有回應，但不是 ViVid server", info.ok !== true);
  } catch (err) {
    show(out, `連線失敗：${message(err)}`, true);
  } finally {
    button.disabled = false;
  }
}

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

async function grab() {
  const button = $("grab");
  button.disabled = true;
  try {
    const grabbed = await grabFromTab(SINGLE_GRAB_CHARS);
    $("mainText").value = grabbed;
    show($("status"), `已抓取 ${grabbed.length} 字`);
  } catch (err) {
    show($("status"), `抓取失敗：${message(err)}`, true);
  } finally {
    button.disabled = false;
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

async function run() {
  const status = $("status");
  $("result").textContent = "";
  $("cost").textContent = "";

  const base = serverUrl();
  const body = buildGenerateBody($("provider").value, $("apiKey").value, {
    model: $("model").value,
    prompt: composePrompt($("mainText").value, $("notes").value),
    duration: $("duration").value,
    resolution: $("resolution").value,
  });

  const started = Date.now();
  let state = "submitting";
  const tick = () => show(status, `status: ${state} (${Math.round((Date.now() - started) / 1000)}s)`);
  tick();
  const ticker = setInterval(tick, 1000);

  let job;
  try {
    job = await generate(base, body);
    if (job.status !== "failed") {
      state = job.status;
      tick();
      job = await pollUntilDone(base, job.id, fetch, {
        intervalMs: POLL_MS,
        onUpdate(update) {
          if (update.status === "succeeded") {
            // Play as soon as the clip is ready; the cost may settle a few polls later.
            state = "succeeded, waiting for cost";
            showVideo(base, update.id ?? job.id);
          } else if (state !== "succeeded, waiting for cost") {
            state = update.status;
          }
          tick();
        },
      });
    }
  } finally {
    clearInterval(ticker);
  }

  const seconds = Math.round((Date.now() - started) / 1000);
  if (job.status === "failed") {
    show(status, `failed: ${job.error || "no error reported"}`, true);
    return;
  }
  showVideo(base, job.id);
  show(status, `succeeded (${seconds}s)`);
  $("cost").textContent = typeof job.costUsd === "number" ? `cost: $${job.costUsd} (USD)` : "cost: not reported";
}

// ---- 整章模式: full text → scene plan → one clip per scene → one stitched video --------------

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
  /** Stitched videos shown for this batch so far. */
  cuts: 0,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isTerminal(scene) {
  return scene.status === "succeeded" || scene.status === "failed";
}

function updateCount() {
  const count = $("fullText").value.length;
  const over = count > MAX_SPLIT_CHARS;
  show($("fullCount"), over ? `${count} 字（超過上限 ${MAX_SPLIT_CHARS} 字）` : `${count} 字`, over);
}

/** Typed text lives in the textareas: take it into the plan before anything re-renders. */
function syncPrompts() {
  for (const scene of chapter.scenes) {
    if (scene.view) {
      scene.prompt = scene.view.prompt.value;
    }
  }
}

function updatePlanHeader() {
  if (!chapter.planned) {
    $("planHeader").textContent = "";
    return;
  }
  const cost = estimateCost(chapter.scenes, $("provider").value, $("duration").value, $("resolution").value);
  const estimate = cost === undefined ? "成本依模型而定" : `預估 ≈$${cost.toFixed(2)}`;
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
  $("grabFull").disabled = chapter.busy;
  $("split").disabled = chapter.busy;
  const start = $("startBatch");
  start.hidden = chapter.scenes.length === 0;
  start.disabled = chapter.busy;
  start.textContent = generating ? "重新生成全部" : "開始生成";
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
  renderPlan();
}

/**
 * Run one 整章模式 operation; a click while another one runs is ignored. An error ends up,
 * in red, in the section's status line. Resolves to whether the operation ran.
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

async function grabFull() {
  let grabbed;
  try {
    grabbed = await grabFromTab(FULL_GRAB_CHARS);
  } catch (err) {
    show($("chapterStatus"), `抓取失敗：${message(err)}`, true);
    return;
  }
  $("fullText").value = grabbed;
  updateCount();
  show($("chapterStatus"), `已抓取 ${grabbed.length} 字`);
}

/** 產生分鏡: `POST /split` with the text and the user's own LLM, then show the plan. */
async function makePlan() {
  const text = $("fullText").value;
  if (text.trim() === "") {
    throw new Error("請先抓取或貼上全章文字");
  }
  const llm = {
    apiKey: $("llmApiKey").value.trim(),
    baseUrl: $("llmBaseUrl").value.trim() || DEFAULT_LLM_BASE_URL,
    model: $("llmModel").value.trim() || DEFAULT_LLM_MODEL,
  };
  if (llm.apiKey === "") {
    $("llmSettings").open = true;
    throw new Error("請先在「LLM 設定」填入 API key");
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
  renderPlan();
  show($("chapterStatus"), "");
}

/** 開始生成: one `POST /batches` for the whole plan, then watch it through to the stitched video. */
async function startBatch() {
  syncPrompts();
  if (chapter.scenes.length === 0) {
    throw new Error("沒有分鏡可以生成");
  }
  const empty = chapter.scenes.findIndex((scene) => scene.prompt.trim() === "");
  if (empty !== -1) {
    throw new Error(`第 ${empty + 1} 段的 prompt 是空的`);
  }
  // Provider, key, model, duration and resolution are the single clip's fields, validated the same way.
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
  chapter.cuts = 0;
  chapter.scenes.forEach((scene, index) => {
    // The server answers with the scenes in the order they were sent.
    const created = batch.scenes[index];
    scene.id = typeof created?.id === "string" ? created.id : "";
    scene.status = scene.id === "" ? "failed" : created.status;
    scene.error = scene.id === "" ? "server did not return this scene" : created.error;
    scene.costUsd = undefined;
  });
  $("chapterResult").replaceChildren();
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
    show(status, `合併失敗：${message(err)}（各段短片仍可從「片段」開啟）`, true);
    return;
  }
  showChapterVideo(base, id);
  show(status, `完成：已合併 ${succeeded}/${total} 段`);
}

function showChapterVideo(base, id) {
  chapter.cuts += 1;
  // A re-stitched video lives at the same URL; a throwaway query keeps the player from
  // showing the previous cut.
  const again = chapter.cuts > 1 ? `v=${chapter.cuts}` : "";
  const video = document.createElement("video");
  video.controls = true;
  video.src = batchVideoUrl(base, id) + (again === "" ? "" : `?${again}`);
  // Same as the single clip's link: `?download=1` makes the server answer with an attachment.
  const link = document.createElement("a");
  link.href = batchVideoUrl(base, id, true) + (again === "" ? "" : `&${again}`);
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

$("provider").value = DEFAULT_PROVIDER;
useProvider();
$("provider").addEventListener("change", useProvider);
$("checkHealth").addEventListener("click", checkHealth);
$("grab").addEventListener("click", grab);
$("form").addEventListener("submit", (event) => {
  event.preventDefault();
  const button = $("generate");
  button.disabled = true;
  run()
    .catch((err) => show($("status"), `error: ${message(err)}`, true))
    .finally(() => {
      button.disabled = false;
    });
});

$("fullText").addEventListener("input", updateCount);
$("grabFull").addEventListener("click", () => chapterOp(grabFull));
$("split").addEventListener("click", () => chapterOp(makePlan));
$("startBatch").addEventListener("click", () => batchOp(startBatch));
// The estimate follows the single clip's settings.
for (const id of ["provider", "duration", "resolution"]) {
  $(id).addEventListener("input", updatePlanHeader);
  $(id).addEventListener("change", updatePlanHeader);
}

for (const key of PERSISTED) {
  persist($(key), key);
}
restore();
