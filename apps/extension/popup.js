// Popup wiring: DOM and chrome.* only. The rules live in api.js and grab.js.
//
// One flow, two cards sharing one text: ① 抓出文本 → ② 製作影片. Keys, models and every other
// knob live in the settings view, which is this same document with the main view hidden — so
// nothing typed or running is lost by opening it.
import {
  AUTH_POLL_MS,
  AUTH_WAIT_MS,
  CLOUD_LLM_BASE_URL,
  CLOUD_LLM_MODEL,
  DEFAULT_PROVIDER,
  DEFAULT_SERVER_URL,
  HIGGSFIELD,
  HIGGSFIELD_LIMITS,
  LAZY_PLAN_SCENES,
  LOCAL_LLM_BASE_URL,
  LOCAL_LLM_MODEL,
  LOCAL_PROVIDERS,
  MAX_COST_POLLS,
  MAX_POLL_ERRORS,
  MODELS,
  PERSISTED,
  RETIRED_KEYS,
  SPLIT_LAZY,
  SPLIT_LLM,
  SPLIT_MODES,
  authStatus,
  batchVideoUrl,
  buildGenerateBody,
  buildLazySplitBody,
  buildLlm,
  cancelModelDownload,
  clipText,
  composePrompt,
  costNote,
  createBatch,
  deleteScene,
  describeAccount,
  describeDownload,
  describeModels,
  describeTime,
  downloadModel,
  estimateCost,
  estimateTime,
  formatDuration,
  generate,
  getBatch,
  getJob,
  health,
  hostPattern,
  isLocal,
  isLoopbackUrl,
  keyFieldFor,
  listModels,
  llmDefaults,
  loginRedirectProblem,
  logout,
  maskKey,
  pollUntilDone,
  regenerateScene,
  remoteHost,
  splitLazy,
  splitModeFor,
  splitText,
  startLogin,
  stitchBatch,
  videoUrl,
  waitBudgetMs,
} from "./api.js";
import { grabPageText } from "./grab.js";

const POLL_MS = 3000;
/** Characters of 抓取頁面文字, and of the text a 快速單支 clip is made from. */
const SINGLE_CHARS = 2000;
/** Characters of 抓取全章. */
const FULL_GRAB_CHARS = 50000;
/** The server's limit on the text of one `/split`. */
const MAX_SPLIT_CHARS = 100000;
/** How long the popup waits for a cloud batch before it stops polling; a local one gets `waitBudgetMs`. */
const BATCH_TIMEOUT_MS = 30 * 60 * 1000;
/** The same for a single cloud clip. */
const SINGLE_TIMEOUT_MS = 10 * 60 * 1000;
/** How often the settings look again at a model download that is running. */
const MODELS_POLL_MS = 2000;
/** Drafts typed into a textarea are saved this long after the last keystroke. */
const SAVE_DELAY_MS = 300;
/**
 * State kept in `chrome.storage.local` next to the fields of `PERSISTED`: the scene plan with
 * its batch, and the last single clip. No key is ever part of these.
 */
const CHAPTER_KEY = "chapterDraft";
const SINGLE_KEY = "singleJob";

const NEED_VIDEO_KEY = "還沒有影片 API key：請貼在這裡，按「完成」後再試一次。";
const NEED_HIGGSFIELD_KEY = "還沒有 Higgsfield 憑證：請把 keyId:secret 貼在這裡，按「完成」後再試一次。";
/** The fields that hold a secret: shown masked, each with a button that removes it. */
const KEY_IDS = ["apiKey", "llmApiKey", "higgsfieldKey"];
const NEED_LLM_KEY =
  "這個文字 LLM 不在這台機器上，需要 API key：請貼在這裡，按「完成」後再試一次。（改用本機 LLM 就不需要：按 Base URL 下面的「本機（Ollama）」；把「分鏡方式」改成「懶人」則完全不用 LLM。）";
/** Under a local plan's estimate: where the numbers come from, and what the wait is like. */
const LOCAL_PLAN_NOTE =
  "估計值：依 DGX Spark 的公開實測推算（1280×704，模型已載入），第一段另加模型載入時間。本機一次只生成一段；按下「開始生成」後可以關掉這個視窗，server 會繼續，之後再打開接續。";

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

/** 分鏡方式 is 懶人: the scene plan is cut from the text by the server — no LLM, no key. */
function isLazy() {
  return $("splitMode").value === SPLIT_LAZY;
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
    saved = await chrome.storage.local.get([...PERSISTED, CHAPTER_KEY, SINGLE_KEY]);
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
  // An LLM field with nothing stored: local for a fresh install (zero keys); the cloud service
  // for an install that already holds an LLM key — and there it is written down, so it stays.
  const defaults = llmDefaults(saved);
  for (const [key, value] of [["llmBaseUrl", defaults.baseUrl], ["llmModel", defaults.model]]) {
    if (typeof saved[key] !== "string" || saved[key] === "") {
      $(key).value = value;
      if (!isLoopbackUrl(defaults.baseUrl)) {
        saveField(key);
      }
    }
  }
  // 分鏡方式 with nothing stored: 懶人 for a fresh install; an install that has stored anything
  // was set up before lazy mode and keeps its LLM. Written down either way, so it stays put.
  if (!SPLIT_MODES.includes(saved.splitMode)) {
    $("splitMode").value = splitModeFor(saved);
    saveField("splitMode");
  }
  return saved;
}

// ---- Settings view --------------------------------------------------------------------------

/** Fill the model suggestions for the selected provider and switch to its default model. */
function useProvider() {
  const provider = $("provider").value;
  const models = MODELS[provider] ?? [];
  const list = $("models");
  list.textContent = "";
  for (const model of models) {
    const option = document.createElement("option");
    option.value = model;
    list.appendChild(option);
  }
  $("model").value = models[0] ?? "";
  $("providerName").textContent = provider;
  // A local provider has no video key to ask for, and one fixed frame.
  const local = isLocal(provider);
  $("videoKeyField").hidden = local;
  $("localNote").hidden = !local;
  $("resolution").disabled = local;
  // Higgsfield has a credential of its own (keyId:secret): its field takes the place of the shared video key.
  const higgsfield = provider === HIGGSFIELD;
  $("sharedKeyField").hidden = higgsfield;
  $("higgsfieldKeyField").hidden = !higgsfield;
  $("duration").min = higgsfield ? String(HIGGSFIELD_LIMITS.minDurationSec) : "1";
  $("duration").max = local ? "5" : higgsfield ? String(HIGGSFIELD_LIMITS.maxDurationSec) : "";
  // Its models are files on the server's machine: the block that loads them by Hugging Face link.
  $("localModels").hidden = !local;
  // What 全本機模式 said about itself is not true of a cloud API.
  $("localStackStatus").hidden = higgsfield;
}

/** The credential of the selected video provider, as typed: `""` for a local one, which has none. */
function videoKey(provider) {
  const id = keyFieldFor(provider);
  return id === "" ? "" : $(id).value;
}

/** Open the settings view; with `focusId`, on that field, and with `notice` saying why. */
function showSettings(focusId, notice = "") {
  $("mainView").hidden = true;
  $("settingsView").hidden = false;
  const bar = $("settingsNotice");
  bar.textContent = notice;
  bar.hidden = notice === "";
  updateKeys();
  refreshModels();
  refreshAccount();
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
  clearTimeout(modelsTimer); // the download carries on in the server; only the watching stops
  clearTimeout(accountTimer); // a login under way carries on in its tab; the settings look again when they are opened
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

/** A stored key shows as 「已儲存 ••••末四碼」 with a button that removes it. A local LLM has no key field at all. */
function updateKeys() {
  for (const id of KEY_IDS) {
    const masked = maskKey($(id).value);
    $(`${id}Saved`).textContent = masked === "" ? "尚未設定" : `已儲存 ${masked}`;
    $(`${id}Clear`).hidden = masked === "";
  }
  // An empty field is read by the rule the request and the next open go by (`llmDefaults`):
  // the popup never says "stays on this machine" about an LLM the text would not stay with.
  const localLlm = isLoopbackUrl(llmDefaults({ llmApiKey: $("llmApiKey").value, llmBaseUrl: $("llmBaseUrl").value }).baseUrl);
  $("llmKeyField").hidden = localLlm;
  $("llmLocalNote").hidden = !localLlm;
  if ($("provider").value === HIGGSFIELD) {
    // The scene prompts go to Higgsfield: "the text does not leave this machine" would not be the whole story.
    $("llmLocalNote").hidden = true;
  }
  // 懶人 uses no LLM: nothing about one is on screen — least of all a key field.
  const lazy = isLazy();
  $("lazyNote").hidden = !lazy;
  $("llmFields").hidden = lazy;
  if (lazy) {
    $("llmKeyField").hidden = true;
    $("llmLocalNote").hidden = true;
  }
}

/** Fill the text-LLM fields with a preset and keep them. */
function useLlm(baseUrl, model) {
  $("llmBaseUrl").value = baseUrl;
  $("llmModel").value = model;
  saveField("llmBaseUrl");
  saveField("llmModel");
  updateKeys();
}

/**
 * 全本機模式: one click to the zero-key setup — video through the local provider (ComfyUI),
 * scene plans through the local LLM, 5 s clips. Nothing here asks for, stores or sends a key.
 */
function useLocalStack() {
  $("provider").value = LOCAL_PROVIDERS[0];
  useProvider();
  $("duration").value = "5";
  for (const key of ["provider", "model", "duration"]) {
    saveField(key);
  }
  // What this button says it does: the scene plan comes from the local LLM, not from 懶人.
  $("splitMode").value = SPLIT_LLM;
  saveField("splitMode");
  useLlm(LOCAL_LLM_BASE_URL, LOCAL_LLM_MODEL);
  updateChapter();
  refreshModels();
  show($("localStackStatus"), "已切換為全本機：影片用本機 ComfyUI，分鏡用本機 LLM，每段 5 秒。不需要任何 API key。");
}

// ---- Local models, by Hugging Face link ---------------------------------------------------------

let modelsTimer;
/** Bumped by every look at the models, so an answer that comes back late does not overwrite a newer one. */
let modelsLook = 0;

/** Show what the server has on disk and how a download is doing; while one runs, look again every 2 s. */
async function refreshModels() {
  clearTimeout(modelsTimer);
  if (!isLocal($("provider").value) || $("settingsView").hidden) {
    return;
  }
  const look = (modelsLook += 1);
  let info;
  try {
    info = await listModels(serverUrl());
  } catch (err) {
    if (look === modelsLook) {
      show($("modelStatus"), `讀不到模型清單：${message(err)}`, true);
      $("hfDownload").disabled = false;
    }
    return;
  }
  if (look !== modelsLook) {
    return;
  }
  show($("modelStatus"), describeModels(info));
  const download = info.download;
  const running = download?.status === "downloading";
  show($("hfProgress"), describeDownload(download), download?.status === "failed");
  $("hfCancel").hidden = !running;
  $("hfDownload").disabled = running || info.configured !== true;
  if (running) {
    modelsTimer = setTimeout(refreshModels, MODELS_POLL_MS);
  }
}

/** 下載: hand the pasted link to the server, which checks it against its list and starts fetching. */
async function startModelDownload() {
  const button = $("hfDownload");
  button.disabled = true;
  show($("hfProgress"), "檢查連結…");
  try {
    const download = await downloadModel(serverUrl(), $("hfLink").value);
    show($("hfProgress"), describeDownload(download));
  } catch (err) {
    show($("hfProgress"), `無法下載：${message(err)}`, true);
    button.disabled = false;
    return;
  }
  await refreshModels();
}

async function stopModelDownload() {
  $("hfCancel").disabled = true;
  try {
    await cancelModelDownload(serverUrl());
  } catch (err) {
    show($("hfProgress"), `取消失敗：${message(err)}`, true);
  } finally {
    $("hfCancel").disabled = false;
  }
  await refreshModels();
}

// ---- Higgsfield account: a login the server holds ------------------------------------------------

let accountTimer;
/** Bumped by every look at the account, so an answer that comes back late does not overwrite a newer one. */
let accountLook = 0;
/** While a login is under way in another tab: when the settings stop looking for it to finish. */
let accountWaitUntil = 0;

/**
 * Show whether the server holds a Higgsfield login. While one is being made in another tab,
 * look again every 2 s until it is there (or its ten minutes are up). The popup never sees a
 * token: the answer is 已登入 or 尚未登入, nothing more.
 */
async function refreshAccount() {
  clearTimeout(accountTimer);
  if ($("settingsView").hidden) {
    return;
  }
  const look = (accountLook += 1);
  const out = $("accountStatus");
  let status;
  try {
    status = await authStatus(serverUrl());
  } catch (err) {
    if (look === accountLook) {
      accountWaitUntil = 0;
      // A server from before the login existed has no such route: say that, not "HTTP 404".
      show(out, err?.status === 404 ? "這個 server 還不支援帳號登入（請更新 server）" : `讀不到登入狀態：${message(err)}`, true);
      $("accountLogin").hidden = false;
      $("accountLogout").hidden = true;
    }
    return;
  }
  if (look !== accountLook) {
    return;
  }
  const waiting = !status.authenticated && Date.now() < accountWaitUntil;
  show(out, waiting ? "等待登入完成…（請在新分頁完成 Higgsfield 的授權）" : describeAccount(status));
  $("accountLogin").hidden = status.authenticated;
  $("accountLogout").hidden = !status.authenticated;
  if (status.authenticated) {
    accountWaitUntil = 0;
  } else if (waiting) {
    accountTimer = setTimeout(refreshAccount, AUTH_POLL_MS);
  }
}

/** 用 Higgsfield 登入: ask the server for the authorization page and open it in a new tab; the server finishes the login. */
async function loginAccount() {
  const button = $("accountLogin");
  const out = $("accountStatus");
  button.disabled = true;
  clearTimeout(accountTimer);
  accountLook += 1; // whatever was being looked up is stale now
  try {
    const base = serverUrl();
    const { url } = await startLogin(base);
    const problem = loginRedirectProblem(base, url);
    if (problem !== "") {
      show(out, problem, true);
      return;
    }
    await chrome.tabs.create({ url });
    accountWaitUntil = Date.now() + AUTH_WAIT_MS;
    show(out, "等待登入完成…（請在新分頁完成 Higgsfield 的授權）");
    accountTimer = setTimeout(refreshAccount, AUTH_POLL_MS);
  } catch (err) {
    show(out, `無法開始登入：${message(err)}`, true);
  } finally {
    button.disabled = false;
  }
}

/** 登出: the server revokes the login at Higgsfield and forgets it. */
async function logoutAccount() {
  const button = $("accountLogout");
  button.disabled = true;
  clearTimeout(accountTimer);
  accountWaitUntil = 0;
  let revoked = true;
  try {
    ({ revoked } = await logout(serverUrl()));
  } catch (err) {
    show($("accountStatus"), `登出失敗：${message(err)}`, true);
    return;
  } finally {
    button.disabled = false;
  }
  await refreshAccount();
  if (!revoked && $("accountLogout").hidden) {
    // Forgotten here, but Higgsfield did not confirm the revocation: the user can finish that on its side.
    show($("accountStatus"), "已登出：這台 server 已經清除登入資料，但 Higgsfield 沒有確認撤銷；需要的話，可以到 Higgsfield 的帳號設定移除 ViVid 的授權。");
  }
}

function clearKey(id) {
  $(id).value = "";
  saveField(id);
  updateKeys();
}

/** The keys and the text go to the server: when that is not this machine, the main view says where. */
function updateServerNote() {
  const host = remoteHost(serverUrl());
  const sent = isLocal($("provider").value) ? "文字、prompt 和文字 LLM 的 API key 會送到這台主機" : "你的 API key 會送到這台主機";
  $("serverHost").hidden = host === "";
  $("serverHost").textContent = host === "" ? "" : `Server：${host} — ${sent}`;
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
    if (hostPattern(base) !== "") {
      // Not this machine: Chrome may be what is in the way, and only a click can ask it.
      problem += "（區網主機：請在設定按「檢查連線」，並允許 ViVid 存取這台主機）";
    }
  }
  if (checkedUrl !== base) {
    return; // a newer check, for another URL, is under way
  }
  button.disabled = false;
  show(out, problem === "" ? ok : problem, problem !== "");
  $("serverDown").hidden = problem === "";
  $("serverDownText").textContent = problem === "" ? "" : `連不上 server（${base}）— ${problem}`;
}

/**
 * A server that is not this machine needs Chrome's leave. The manifest asks for other hosts
 * only as an optional permission; this requests it for the one host in the Server URL — and
 * has to run inside a click, which is why 檢查連線 does it. Resolves to whether it was granted.
 */
async function allowServerHost() {
  const pattern = hostPattern(serverUrl());
  if (pattern === "" || !chrome.permissions?.request) {
    return true;
  }
  try {
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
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
}

// ---- ② 製作影片 ------------------------------------------------------------------------------

function isSingle() {
  return $("quickSingle").checked;
}

/** Show the half of ② that belongs to the chosen path, and what that path will cost. */
function updateMode() {
  const single = isSingle();
  $("singleArea").hidden = !single;
  $("chapterArea").hidden = single;
  $("modeNote").textContent = single
    ? `只用文字的前 ${SINGLE_CHARS} 字生成一支短片；不會用到文字 LLM。`
    : "整章：先把文字拆成分鏡，確認段數和預估費用後，每段各生成一支短片，再合併成一支影片。";
  const provider = $("provider").value;
  if (single && isLocal(provider)) {
    const time = estimateTime([0], provider, $("duration").value);
    $("estimate").textContent = time
      ? `本機・$0・預估時間（${time.label}）：約 ${formatDuration(time.perClipSec)}（一支短片）`
      : "本機・$0・預估時間依秒數而定";
  } else if (single) {
    const cost = estimateCost([0], provider, $("duration").value, $("resolution").value);
    $("estimate").textContent = cost === undefined ? costNote(provider) || "費用依模型而定" : `預估 ≈$${cost.toFixed(2)}（一支短片）`;
  } else if (isLocal(provider)) {
    const planning = isLazy() ? "產生分鏡不會呼叫任何 LLM" : "產生分鏡只會呼叫文字 LLM";
    $("estimate").textContent = chapter.planned ? "" : `${planning}；影片要等你確認預估時間、按下「開始生成」才開始。`;
  } else {
    const planning = isLazy() ? "產生分鏡不會呼叫任何 LLM，也不花錢" : "產生分鏡只會呼叫文字 LLM";
    $("estimate").textContent = chapter.planned ? "" : `${planning}；影片要等你按下「開始生成」才開始計費。`;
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
  if (isLocal(job.provider)) {
    $("cost").textContent = "花費：本機・$0";
    return;
  }
  if (costNote(job.provider) !== "") {
    $("cost").textContent = costNote(job.provider); // no figure is reported, and none is made up
    return;
  }
  $("cost").textContent = typeof job.costUsd === "number" ? `花費：$${job.costUsd}（USD）` : "花費：供應商未回報";
}

async function startSingle() {
  const provider = $("provider").value;
  if (provider === HIGGSFIELD ? !requireKey("higgsfieldKey", NEED_HIGGSFIELD_KEY) : !isLocal(provider) && !requireKey("apiKey", NEED_VIDEO_KEY)) {
    return;
  }
  // A local clip takes minutes, not seconds: the wait follows its estimate.
  const waitMs = waitBudgetMs(estimateTime([0], provider, $("duration").value), SINGLE_TIMEOUT_MS);
  const body = buildGenerateBody(provider, videoKey(provider), {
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
  storeSet(SINGLE_KEY, { id: job.id, base, started, waitMs });
  await watchSingle(base, job, started, waitMs);
}

/** Follow a submitted job to its end: the status line counts the seconds, the clip plays as soon as it is ready. */
async function watchSingle(base, submitted, started, waitMs = SINGLE_TIMEOUT_MS) {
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
        timeoutMs: waitMs,
        // A provider that reports no cost is not waited on for one.
        maxCostPolls: costNote(job.provider) === "" ? undefined : 0,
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
  const waitMs = typeof saved.waitMs === "number" ? saved.waitMs : SINGLE_TIMEOUT_MS;
  await singleOp(() => watchSingle(saved.base, { ...job, id: saved.id }, started, waitMs));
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
  /** Whether that batch is generated locally (one scene at a time, minutes each), and how long to wait for it. */
  local: false,
  waitMs: BATCH_TIMEOUT_MS,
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
    local: chapter.local,
    waitMs: chapter.waitMs,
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
  chapter.local = hasBatch && saved.local === true;
  chapter.waitMs = hasBatch && typeof saved.waitMs === "number" ? saved.waitMs : BATCH_TIMEOUT_MS;
}

/** Typed text lives in the textareas: take it into the plan before anything re-renders. */
function syncPrompts() {
  for (const scene of chapter.scenes) {
    if (scene.view) {
      scene.prompt = scene.view.prompt.value;
    }
  }
}

/**
 * 「N 段・預估 $X」 next to 開始生成: the one place the user confirms a spend. For a local
 * provider the spend is time: 「本機・$0・預估時間（估計）：N 段 × 約 M 分鐘 ≈ 總時間」.
 */
function updatePlanHeader() {
  const note = $("planNote");
  note.hidden = true;
  if (!chapter.planned) {
    $("planHeader").textContent = "";
    return;
  }
  const provider = $("provider").value;
  if (isLocal(provider)) {
    const time = estimateTime(chapter.scenes, provider, $("duration").value);
    $("planHeader").textContent = time ? describeTime(time) : `${chapter.scenes.length} 段・本機・$0・預估時間依秒數而定`;
    note.textContent = LOCAL_PLAN_NOTE;
    note.hidden = false;
    return;
  }
  const cost = estimateCost(chapter.scenes, provider, $("duration").value, $("resolution").value);
  const estimate = cost === undefined ? costNote(provider) || "費用依模型而定" : `預估 ≈$${cost.toFixed(2)}`;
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

/**
 * The user's own text LLM. One on this machine needs no key and gets none; for any other, a
 * missing key opens the settings on that field and this returns `undefined`.
 */
function llmConfig() {
  try {
    return buildLlm($("llmApiKey").value, $("llmBaseUrl").value, $("llmModel").value);
  } catch (err) {
    if (err?.needsKey !== true) {
      throw err;
    }
    showSettings("llmApiKey", NEED_LLM_KEY);
    return undefined;
  }
}

/**
 * 製作影片 (整章): make the scene plan, then show it to confirm. 懶人: `POST /split-lazy` with the
 * text alone. 智慧: `POST /split` with the text and the user's own LLM.
 */
async function makePlan() {
  const text = $("mainText").value;
  if (text.trim() === "") {
    throw new Error("請先抓取或貼上文字");
  }
  if (text.length > MAX_SPLIT_CHARS) {
    throw new Error(`文字有 ${text.length} 字，超過上限 ${MAX_SPLIT_CHARS} 字`);
  }
  let plan;
  if (isLazy()) {
    // No LLM setting is read on this path: whatever key is stored, none can go along.
    show($("chapterStatus"), "產生分鏡中…");
    plan = await splitLazy(serverUrl(), buildLazySplitBody(text));
  } else {
    const llm = llmConfig();
    if (!llm) {
      return;
    }
    const mature = $("llmMature").value === "off" ? "off" : "adapt";
    // A local LLM that was unloaded reads its weights back in first: say so, or minutes of nothing look like a hang.
    show($("chapterStatus"), isLoopbackUrl(llm.baseUrl) ? "產生分鏡中…（本機 LLM：第一次要先載入模型，可能需要幾分鐘）" : "產生分鏡中…");
    plan = await splitText(serverUrl(), { text, llm, mature });
  }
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
  chapter.local = false;
  chapter.waitMs = BATCH_TIMEOUT_MS;
  $("chapterResult").replaceChildren();
  $("planDetails").open = false;
  saveChapter();
  renderPlan();
  const what = isLocal($("provider").value) ? "預估時間" : costNote($("provider").value) !== "" ? "費用說明" : "預估費用";
  // A lazy plan stops at its last scene: text that went on after it is in no scene, and the user is told.
  const cut = plan.truncated === true ? `懶人模式一次最多 ${LAZY_PLAN_SCENES} 段：文字比較長，後面的部分沒有排進分鏡（可以分次貼上）。` : "";
  show($("chapterStatus"), `分鏡好了：確認段數和${what}後按「開始生成」。要改內容可以展開「分鏡」。${cut}`);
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
  // Provider, key, model, duration and resolution come from the settings, validated like a single clip's.
  const provider = $("provider").value;
  if (provider === HIGGSFIELD ? !requireKey("higgsfieldKey", NEED_HIGGSFIELD_KEY) : !isLocal(provider) && !requireKey("apiKey", NEED_VIDEO_KEY)) {
    return;
  }
  const built = chapter.scenes.map((scene) =>
    buildGenerateBody(provider, videoKey(provider), {
      model: $("model").value,
      prompt: scene.prompt,
      duration: $("duration").value,
      resolution: $("resolution").value,
    }),
  );
  const base = serverUrl();

  show($("chapterStatus"), "送出中…");
  // 重新生成全部, locally: what the old batch still has waiting would render first — for nobody.
  if (chapter.batchId !== "" && chapter.local) {
    const { base: oldBase, batchId: oldId } = chapter;
    const waiting = chapter.scenes.filter((scene) => scene.id && !isTerminal(scene));
    await Promise.allSettled(waiting.map((scene) => deleteScene(oldBase, oldId, scene.id)));
  }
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
  chapter.local = isLocal(provider);
  chapter.waitMs = waitBudgetMs(estimateTime(chapter.scenes, provider, $("duration").value), BATCH_TIMEOUT_MS);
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
  const { waitMs } = chapter;
  const hint = chapter.local ? "（本機一次生成一段；關掉這個視窗也會繼續）" : "";
  let errors = 0;
  while (!chapter.scenes.every(isTerminal)) {
    show(status, `生成中… ${chapter.scenes.filter(isTerminal).length}/${total} 段完成${hint}`);
    if (Date.now() - started >= waitMs) {
      throw new Error(`等了 ${Math.round(waitMs / 60000)} 分鐘仍未完成，已停止等待`);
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
    chapter.local = false;
    chapter.waitMs = BATCH_TIMEOUT_MS;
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
$("checkHealth").addEventListener("click", async () => {
  await allowServerHost(); // asked first, inside the click; the check then says what came of it
  await checkHealth();
});
$("serverUrl").addEventListener("input", updateServerNote);
$("serverUrl").addEventListener("change", checkHealth);
$("serverUrl").addEventListener("change", refreshModels);
$("serverUrl").addEventListener("change", refreshAccount);
$("accountLogin").addEventListener("click", loginAccount);
$("accountLogout").addEventListener("click", logoutAccount);
for (const id of KEY_IDS) {
  $(id).addEventListener("input", updateKeys);
  $(`${id}Clear`).addEventListener("click", () => clearKey(id));
}
// Whether the LLM key field shows at all follows the base URL.
$("llmBaseUrl").addEventListener("input", updateKeys);
// 分鏡方式 decides whether anything about an LLM is on screen, and what the main view says a plan costs.
$("splitMode").addEventListener("change", () => {
  updateKeys();
  updateMode();
});
$("llmUseLocal").addEventListener("click", () => useLlm(LOCAL_LLM_BASE_URL, LOCAL_LLM_MODEL));
$("llmUseCloud").addEventListener("click", () => useLlm(CLOUD_LLM_BASE_URL, CLOUD_LLM_MODEL));
$("useLocal").addEventListener("click", useLocalStack);
$("hfDownload").addEventListener("click", startModelDownload);
$("hfCancel").addEventListener("click", stopModelDownload);
$("provider").addEventListener("change", () => {
  useProvider();
  saveField("model"); // the provider's default model replaced whatever was saved
  if ($("provider").value === HIGGSFIELD) {
    // Wan 3.0 on Higgsfield starts at 5 s a clip; any length from 2 to 30 s can be typed over it.
    $("duration").value = String(HIGGSFIELD_LIMITS.defaultDurationSec);
    saveField("duration");
  }
  updateKeys(); // the local-LLM note follows the provider as well
  refreshModels();
});
// The estimates follow the provider, the duration and the resolution.
for (const id of ["provider", "duration", "resolution"]) {
  $(id).addEventListener("input", updateChapter);
  $(id).addEventListener("change", updateChapter);
}

$("mainText").addEventListener("input", textChanged);
$("grabFull").addEventListener("click", () => grab($("grabFull"), FULL_GRAB_CHARS));
$("grab").addEventListener("click", () => grab($("grab"), SINGLE_CHARS));

$("quickSingle").addEventListener("change", updateMode);
$("makeVideo").addEventListener("click", () => (isSingle() ? singleOp(startSingle) : chapterOp(makePlan)));
$("startBatch").addEventListener("click", () => batchOp(startBatch));

const saved = await restore();
// What a removed feature left in storage goes with it.
chrome.storage.local.remove(RETIRED_KEYS).catch(() => {});
restoreChapter(saved[CHAPTER_KEY]);
renderPlan();
refreshMain();
checkHealth();
resumeSingle(saved[SINGLE_KEY]);
if (chapter.batchId !== "") {
  batchOp(resumeBatch);
}
