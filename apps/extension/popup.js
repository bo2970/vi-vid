// The wiring of the documents: DOM and chrome.* only. The rules live in api.js and grab.js.
//
// app.html — the side panel as it ships (briefs 027 and 028), `<body data-page="studio">`:
// ① 抓出文本 → ② 製作影片, and ② has one button by default: 一鍵產出影片 (`oneClickVideo`, near
// the end of this file). The whole text is handed to Higgsfield's Studio, which reads it and
// writes the characters and the episodes; that breakdown is applied, the clips of its episodes
// are generated, and they play — and are linked — in the panel. The steps one by one (hand over,
// review, apply on a confirmed press, open in Studio) are folded away under 進階. Its settings
// are the server's address and the Higgsfield login.
//
// The panel of before brief 027 — a document that names no page: the wiring below (`startApp`)
// is kept as it was, with everything it drives (the browser's own storyboard model, the LLM on
// this machine, 快速單支, the scene plan, the batch, 重生 and 全部重生, the stitched video, the
// model and the character images of the login). No document that ships is such a one, so none
// of it can be reached from the panel; its tests run it on the page of v19.4.
//
// That panel (brief 022): the toolbar icon opens it beside the page being read,
// and it stays there while that page is scrolled, changed or switched away from. One flow, two
// cards sharing one text: ① 抓出文本 → ② 製作影片. A chapter's scene plan is a storyboard with a
// character bible, shown for review before anything is generated (brief 024). By default it is
// written by a small model the extension runs in the browser itself (brief 026: WebGPU — nothing
// to install, no key; the model lives in offscreen.html and is talked to over chrome.runtime
// messages); a text LLM the owner runs is the advanced choice of the settings, through the
// server. One provider of video, Higgsfield. The account, its model and
// character reference image, the API credential, the address and model of that LLM and the
// resolution of a clip live in the settings view (a clip's length is not set there: it is
// measured from the text of each scene — brief 023), which is this same document with the main
// view hidden — so nothing typed or running is lost by opening it (`app.html#settings` opens on
// it; Chrome's options entry still opens that in a tab). A generation uses the account login
// when the server holds one, and the credential otherwise. The panel stays open, so a long
// generation is followed to its end.
//
// popup.html — the launcher of before the side panel: whether the server answers, whether it
// holds a login, and two buttons that open app.html in a tab. The manifest no longer points at
// it; the file and its code stay where they were.
import {
  ACCOUNT_MODEL_AUTO,
  AUTH_POLL_MS,
  AUTH_WAIT_MS,
  CAST_GONE,
  CAST_NEEDS_LOGIN,
  DEFAULT_SERVER_URL,
  HIGGSFIELD_COST_NOTE,
  MAX_COST_POLLS,
  MAX_POLL_ERRORS,
  OFFSCREEN_JUSTIFICATION,
  OFFSCREEN_PAGE,
  OFFSCREEN_REASON,
  ONE_CLICK_GONE,
  ONE_CLICK_NEEDS_LOGIN,
  PERSISTED,
  RETIRED_KEYS,
  SPLIT_ENGINE_WEBGPU,
  STORYBOARD_MATURE,
  STUDIO_FIELDS,
  STUDIO_GONE,
  STUDIO_MAX_CHARS,
  STUDIO_NEEDS_LOGIN,
  STUDIO_POLL_MS,
  STUDIO_RETIRED_KEYS,
  STUDIO_WAIT_MS,
  accountModels,
  authStatus,
  studioRestart,
  studioAdopt,
  studioProjects,
  ONE_CLICK_ALREADY_APPLIED,
  ONE_CLICK_RESUMED,
  RETRY_BUTTON,
  RETRY_HINT,
  RETRY_NOTE,
  RETRY_REMERGE,
  RETRY_SENDING,
  RETRY_STALE,
  RETRY_STALE_NOTE,
  canRetry,
  describeRetryEnd,
  describeRetryFailure,
  finishedClipsKey,
  retryPromptProblem,
  studioRetry,
  STITCH_LINK,
  STITCH_WORKING,
  describeClipFold,
  describeStitchDone,
  describeStitchFailure,
  shouldStitch,
  stitchedFileName,
  studioStitch,
  studioStitchedVideo,
  describeLoadedElsewhere,
  describeLoadedGone,
  describeLoadedNote,
  describeLoadedProblem,
  isStudioId,
  batchVideoUrl,
  buildBodyFor,
  buildQuoteBody,
  castButton,
  castPlan,
  characterProblem,
  characterStatus,
  clipText,
  composePrompt,
  costNote,
  createBatch,
  creditBalance,
  describeAccount,
  describeCastResult,
  describeCastScenes,
  describeCharacter,
  describeCredits,
  describeDurations,
  describeStoryboardProgress,
  describeClip,
  describeClipCounts,
  describeOneClickFailure,
  describeOneClickResult,
  describeOneClickStage,
  describeStudioEpisode,
  describeStudioPreview,
  describeStudioStatus,
  durationForChars,
  generate,
  generationAuth,
  getBatch,
  getJob,
  health,
  heldCharacterImages,
  hostPattern,
  isStudioUrl,
  loginRedirectProblem,
  logout,
  makeCharacterImage,
  maskKey,
  modelOptions,
  pageTarget,
  planCharacters,
  pollUntilDone,
  promptMaxFor,
  quoteCredits,
  regenerateScene,
  remoteHost,
  removeCharacter,
  sceneCast,
  sceneCharacters,
  splitEngineFor,
  splitText,
  startLogin,
  stitchBatch,
  storyboardLlm,
  storyboardNote,
  storyboardProblem,
  storyboardReview,
  storyboardWaiting,
  studioApply,
  studioPhase,
  studioRender,
  studioRenderStatus,
  studioStart,
  studioStatus,
  studioTextProblem,
  uploadCharacter,
  usableSettings,
  videoUrl,
  webgpuHostProblem,
  webgpuProblem,
  webgpuStoryboard,
} from "./api.js";
import { grabPageText } from "./grab.js";

const POLL_MS = 3000;
/** Characters of 抓取頁面文字, and of the text a 快速單支 clip is made from. */
const SINGLE_CHARS = 2000;
/** Characters of 抓取全章. */
const FULL_GRAB_CHARS = 50000;
/** The server's limit on the text of one scene plan. */
const MAX_SPLIT_CHARS = 100000;
/** How long the popup waits for a batch before it stops polling. */
const BATCH_TIMEOUT_MS = 30 * 60 * 1000;
/** The same for a single clip. */
const SINGLE_TIMEOUT_MS = 10 * 60 * 1000;
/** Drafts typed into a textarea are saved this long after the last keystroke. */
const SAVE_DELAY_MS = 300;
/**
 * State kept in `chrome.storage.local` next to the fields of `PERSISTED`: the scene plan with
 * its character bible, its characters (and for which of them an image was made — the names, no
 * image) and its batch, and the last single clip. No key is ever part of these.
 */
const CHAPTER_KEY = "chapterDraft";
const SINGLE_KEY = "singleJob";

/** The one field that holds a secret: shown masked, with a button that removes it. */
const KEY_ID = "higgsfieldKey";
/** The model a generation by login asks for: `auto`, or one of the account's own list. */
const MODEL_ID = "higgsfieldModel";
/**
 * 每段秒數（自動）: since brief 023 a read-only display. A clip's length is measured from its
 * text (`durationForChars`), per scene, so nothing is restored into this element and nothing
 * typed into it is saved or sent. What an earlier version stored under this key is left alone.
 */
const DURATION_ID = "duration";
/**
 * The tab the launcher was last opened on, kept in `chrome.storage.local` as a tab id and
 * nothing else. Since the side panel (brief 022) the page to grab from is the tab beside the
 * panel, found by asking Chrome; this is only what is tried when there is no such tab —
 * app.html opened as a tab of its own, where the active tab is app.html itself.
 */
const SOURCE_TAB_KEY = "sourceTab";
/** Which document this is: popup.html says `data-page="launcher"`; app.html, the side panel, says nothing. */
const LAUNCHER = document.body?.dataset?.page === "launcher";
/**
 * Since brief 027 app.html does say what it is: `data-page="studio"` — the panel whose one way to
 * make a video is to hand the text to Higgsfield's Studio. A document that says nothing is the
 * panel of before, and no such document ships.
 */
const STUDIO = document.body?.dataset?.page === "studio";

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

/**
 * Fill the fields from storage. Resolves to everything read, the drafts included. What an
 * earlier version stored for a provider, a video model or an LLM's key is not read at all, and
 * a resolution Higgsfield does not take leaves the default (`usableSettings`). A stored clip
 * length is not shown: the length is no longer a setting (`DURATION_ID`).
 */
async function restore() {
  let saved = {};
  try {
    saved = await chrome.storage.local.get([...PERSISTED, CHAPTER_KEY, SINGLE_KEY]);
  } catch {
    // Nothing saved yet, or storage is unavailable: the defaults stand.
  }
  for (const [key, value] of Object.entries(usableSettings(saved))) {
    const input = $(key);
    if (key === DURATION_ID) {
      continue;
    }
    if (key === MODEL_ID) {
      showModels([], value); // the list is the account's and comes later: what was chosen is an option until then
    } else if (input.type === "checkbox") {
      input.checked = value === "1";
    } else {
      input.value = value;
    }
  }
  return saved;
}

// ---- Settings view --------------------------------------------------------------------------

/** Open the settings view; with `focusId`, on that field, and with `notice` saying why. */
function showSettings(focusId, notice = "") {
  $("mainView").hidden = true;
  $("settingsView").hidden = false;
  const bar = $("settingsNotice");
  bar.textContent = notice;
  bar.hidden = notice === "";
  if (!STUDIO) {
    updateKeys(); // the Studio panel has no credential field
  }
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
  clearTimeout(accountTimer); // a login under way carries on in its tab; the settings look again when they are opened
  $("settingsView").hidden = true;
  $("mainView").hidden = false;
  if (STUDIO) {
    refreshStudioMain(); // nothing of a plan, of credits or of character images is on that panel
  } else {
    refreshMain();
    refreshCredits(); // the model or the login may have changed
    syncCast(); // and with the login, the character images the server holds
  }
  if (serverUrl() !== checkedUrl) {
    checkHealth();
  }
}

/**
 * What the next generation goes out with (`generationAuth`): the server is asked, now, whether
 * it holds a Higgsfield login — if it does, that is used and no credential is needed, or sent.
 * Otherwise the credential of the settings. With neither, the settings open saying so, and the
 * answer is `undefined`: nothing is to be sent.
 */
async function credentialNow() {
  let account;
  try {
    account = await authStatus(serverUrl());
  } catch {
    // A server from before the login, or one on another machine: no login to be had there — the credential decides.
    account = undefined;
  }
  try {
    return generationAuth(account, $(KEY_ID).value);
  } catch (err) {
    if (err?.needsCredential !== true) {
      throw err;
    }
    // Where a login can be made, the button for it; otherwise the credential field.
    showSettings(account === undefined ? KEY_ID : "accountLogin", message(err));
    return undefined;
  }
}

/** The one place a tab is opened: the login page the server named, or a page of this extension. */
async function openTab(url) {
  await chrome.tabs.create({ url });
}

/** The stored credential shows as 「已儲存 ••••末四碼」 with a button that removes it. */
function updateKeys() {
  const masked = maskKey($(KEY_ID).value);
  $(`${KEY_ID}Saved`).textContent = masked === "" ? "尚未設定" : `已儲存 ${masked}`;
  $(`${KEY_ID}Clear`).hidden = masked === "";
}

// ---- Higgsfield account: a login the server holds ------------------------------------------------

let accountTimer;
/** Bumped by every look at the account, so an answer that comes back late does not overwrite a newer one. */
let accountLook = 0;
/** While a login is under way in another tab: when the settings stop looking for it to finish. */
let accountWaitUntil = 0;
/** The OAuth window we opened (negative id = a tab, when the windows API is not there). */
let loginWindowId = 0;

/** OAuth needs a browser page, but it need not leave one for the owner to close: a small popup
 *  window is removed as soon as `/auth/status` reports the login landed. */
async function openLogin(url) {
  if (typeof chrome.windows?.create === "function") {
    const window = await chrome.windows.create({ url, type: "popup", width: 520, height: 760, focused: true });
    loginWindowId = typeof window?.id === "number" ? window.id : 0;
    return;
  }
  const tab = await chrome.tabs.create({ url });
  loginWindowId = typeof tab?.id === "number" ? -tab.id - 1 : 0;
}

async function closeLoginWindow() {
  const id = loginWindowId;
  loginWindowId = 0;
  if (id === 0) {
    return;
  }
  try {
    if (id < 0) {
      await chrome.tabs.remove(-id - 1);
    } else if (typeof chrome.windows?.remove === "function") {
      await chrome.windows.remove(id);
    }
  } catch {
    // The owner closed it already — the login itself is unaffected.
  }
}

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
      show(out, accountProblem(err), true); // not "HTTP 404"
      $("accountLogin").hidden = false;
      $("accountLogout").hidden = true;
    }
    return;
  }
  if (look !== accountLook) {
    return;
  }
  const waiting = !status.authenticated && Date.now() < accountWaitUntil;
  show(out, waiting ? "等待登入完成…（請在彈出的視窗完成 Higgsfield 授權，完成後會自動關閉）" : describeAccount(status));
  if (status.authenticated) {
    await closeLoginWindow();
  }
  $("accountLogin").hidden = status.authenticated;
  $("accountLogout").hidden = !status.authenticated;
  if (status.authenticated) {
    accountWaitUntil = 0;
    if (!STUDIO) {
      await refreshTools(look); // the Studio panel shows no model and no character image
    }
  } else {
    if (!STUDIO) {
      forgetTools();
    }
    if (waiting) {
      accountTimer = setTimeout(refreshAccount, AUTH_POLL_MS);
    }
  }
}

// ---- The tools of the login: its models, its character reference image -----------------------------

/** Fill the model dropdown: `auto`, then `models`; `chosen` stays chosen, listed or not. */
function showModels(models, chosen = $(MODEL_ID).value || ACCOUNT_MODEL_AUTO) {
  const select = $(MODEL_ID);
  const options = modelOptions(models, chosen).map(({ value, label }) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    return option;
  });
  select.replaceChildren(...options);
  select.value = chosen;
}

/** What the server holds of a character reference image, on screen; without one the switch is off and cannot be turned on. */
function showCharacter(status) {
  const present = status?.present === true;
  show($("characterStatus"), describeCharacter(status));
  $("characterRemove").hidden = !present;
  const use = $("useCharacter");
  use.disabled = !present;
  if (!present && use.checked) {
    use.checked = false;
    saveField("useCharacter");
  }
}

/**
 * The account's model list as it was last read (`refreshTools`) — where the prompt limit of the
 * chosen model comes from. `undefined` when there is none to go by: no login, a server without
 * the route, a list that could not be read.
 */
let accountModelList;

/** The longest prompt the chosen model takes (`auto`: see `promptMaxFor`), or `undefined` when the list does not say. */
function chosenPromptMax() {
  return promptMaxFor(accountModelList, $(MODEL_ID).value || ACCOUNT_MODEL_AUTO);
}

/** Under the model select: how many models were loaded, whether the chosen one is among them, and — when it says — how long its prompt may be. */
function showModelNote() {
  const models = accountModelList;
  if (!models) {
    return;
  }
  const chosen = $(MODEL_ID).value || ACCOUNT_MODEL_AUTO;
  const listed = chosen === ACCOUNT_MODEL_AUTO || models.some((model) => model.id === chosen);
  // Said, not enforced: a storyboard's prompts are a sentence or two (since brief 024 no scene is sized by this).
  const promptMax = chosenPromptMax();
  const cap = promptMax === undefined ? "" : `這個模型的 prompt 上限是 ${promptMax} 字。`;
  show(
    $(`${MODEL_ID}Note`),
    listed ? `已載入 ${models.length} 個影片模型。${cap}` : `已載入 ${models.length} 個影片模型；目前選的 ${chosen} 不在清單裡，生成時會被拒絕：請重新選擇。`,
    !listed,
  );
}

/** Logged in (`look` is the account look that found it so): load the account's models, and what it holds of a character image. */
async function refreshTools(look) {
  const base = serverUrl();
  const note = $(`${MODEL_ID}Note`);
  $("characterFile").disabled = false;
  try {
    const models = await accountModels(base);
    if (look !== accountLook) {
      return;
    }
    showModels(models);
    // Remembered: the note under the select says the chosen model's prompt limit.
    accountModelList = models;
    showModelNote();
  } catch (err) {
    if (look !== accountLook) {
      return;
    }
    accountModelList = undefined;
    show(note, err?.status === 404 ? "這個 server 還不支援選擇模型（請更新 server）" : `讀不到模型清單：${message(err)}`, true);
  }
  try {
    const status = await characterStatus(base);
    if (look === accountLook) {
      showCharacter(status);
    }
  } catch (err) {
    if (look === accountLook) {
      show($("characterStatus"), err?.status === 404 ? "這個 server 還不支援角色參考圖（請更新 server）" : `讀不到角色參考圖的狀態：${message(err)}`, true);
    }
  }
}

/** Not logged in: the server holds no model list and no character image for anyone. */
function forgetTools() {
  accountModelList = undefined;
  show($(`${MODEL_ID}Note`), "登入後，開啟設定時會載入這個帳號可以用的影片模型。");
  $("characterFile").disabled = true;
  showCharacter({ present: false });
}

/** A file was picked: check it here, hand it to the server, and turn the switch on when Higgsfield has it. */
async function uploadCharacterFile() {
  const input = $("characterFile");
  const out = $("characterStatus");
  const file = input.files?.[0];
  if (!file) {
    return;
  }
  const problem = characterProblem(file);
  if (problem !== "") {
    input.value = "";
    show(out, problem, true);
    return;
  }
  input.disabled = true;
  show(out, "上傳中…");
  try {
    showCharacter(await uploadCharacter(serverUrl(), file));
    $("useCharacter").checked = true;
    saveField("useCharacter");
  } catch (err) {
    show(out, `上傳失敗：${message(err)}`, true);
  } finally {
    input.disabled = false;
    input.value = "";
  }
}

async function removeCharacterFile() {
  const button = $("characterRemove");
  button.disabled = true;
  try {
    showCharacter(await removeCharacter(serverUrl()));
  } catch (err) {
    show($("characterStatus"), `移除失敗：${message(err)}`, true);
  } finally {
    button.disabled = false;
  }
}

/** What only a generation by login is told: the model chosen, and whether the character image goes along. */
function accountFields() {
  return { accountModel: $(MODEL_ID).value, characterImage: $("useCharacter").checked };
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
    await openLogin(url);
    accountWaitUntil = Date.now() + AUTH_WAIT_MS;
    show(out, "等待登入完成…（請在彈出的視窗完成 Higgsfield 授權，完成後會自動關閉）");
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

function clearKey() {
  $(KEY_ID).value = "";
  saveField(KEY_ID);
  updateKeys();
}

/** The credential and the text go to the server: when that is not this machine, the main view says where. */
function updateServerNote() {
  const host = remoteHost(serverUrl());
  $("serverHost").hidden = host === "";
  if (STUDIO) {
    // No credential and no prompt on this panel: the text is what goes, and the login is only lent on this machine.
    $("serverHost").textContent = host === "" ? "" : `Server：${host} — 文字會送到這台主機；Higgsfield 登入只支援和瀏覽器同一台機器上的 server`;
    return;
  }
  $("serverHost").textContent = host === "" ? "" : `Server：${host} — 文字、prompt 和你的 Higgsfield 憑證會送到這台主機`;
}

/** Ask the server at `base` whether it is there: `""` when it is a ViVid server, else what is wrong. */
async function healthProblem(base) {
  try {
    const info = await health(base);
    return info.ok === true ? "" : "server 有回應，但不是 ViVid server";
  } catch (err) {
    // Not this machine: Chrome may be what is in the way, and only a click can ask it.
    return `連線失敗：${message(err)}${hostPattern(base) === "" ? "" : "（區網主機：請在設定按「檢查連線」，並允許 ViVid 存取這台主機）"}`;
  }
}

/** What to say when the account cannot be asked about: a server from before the login existed has no such route. */
function accountProblem(err) {
  return err?.status === 404 ? "這個 server 還不支援帳號登入（請更新 server）" : `讀不到登入狀態：${message(err)}`;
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
  const problem = await healthProblem(base);
  const ok = "連線正常";
  if (checkedUrl !== base) {
    return; // a newer check, for another URL, is under way
  }
  button.disabled = false;
  show(out, problem === "" ? ok : problem, problem !== "");
  $("serverDown").hidden = problem === "";
  $("serverDownText").textContent = problem === "" ? "" : `連不上 server（${base}）— ${problem}`;
}

/**
 * Ask Chrome for one host: `pattern` is a host permission the manifest lists only as optional,
 * or `""` when there is nothing to ask. Chrome answers at once when the host was allowed
 * before, and asks the user otherwise — which it only does inside a click. Resolves to whether
 * the host may be reached.
 */
async function allowHost(pattern) {
  if (pattern === "" || !chrome.permissions?.request) {
    return true;
  }
  try {
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}

/**
 * A server that is not this machine needs Chrome's leave. The manifest asks for other hosts
 * only as an optional permission; this requests it for the one host in the Server URL — and
 * has to run inside a click, which is why 檢查連線 does it. Resolves to whether it was granted.
 */
function allowServerHost() {
  return allowHost(hostPattern(serverUrl()));
}

// ---- ① 抓出文本 ------------------------------------------------------------------------------

const NO_SOURCE_TAB = "找不到要抓取的頁面：請切到那個頁面，按一下工具列的 ViVid 圖示，再回到這裡抓取";

const PAGE_NOT_ALLOWED = "Chrome 沒有允許 ViVid 讀取這個網站：請再按一次抓取，並在 Chrome 的詢問視窗按「允許」";

/** The tab beside the panel, as Chrome last described it: the page to grab from. `undefined` until it is known, or when there is none. */
let pageTab;
/** Bumped by every look for that tab, so an answer that comes back late does not overwrite a newer one. */
let pageLook = 0;

/**
 * Ask Chrome which tab is the active one of this window — for the side panel, the page it sits
 * beside. The one place the tabs are asked about; resolves to that tab, or `undefined`.
 */
async function findPageTab() {
  const look = (pageLook += 1);
  let tab;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    tab = undefined;
  }
  if (look === pageLook) {
    pageTab = tab;
  }
  return tab;
}

/** Keep `pageTab` current while the panel is open: another tab was switched to, or the tab went to another page. */
function followPageTab() {
  findPageTab();
  chrome.tabs.onActivated?.addListener(() => findPageTab());
  chrome.tabs.onUpdated?.addListener((_tabId, change) => {
    if (change?.url !== undefined || change?.status === "complete") {
      findPageTab();
    }
  });
}

/**
 * The id of the tab to run the grab in. The tab beside the panel when it is a web page — after
 * Chrome was asked for that page's host, which the panel has no other leave for (`activeTab`
 * is only granted to a click on the icon itself). A tab no script can be run in is no page to
 * grab from. With no such tab at all — app.html in a tab of its own — the tab an earlier
 * version noted (`SOURCE_TAB_KEY`) is tried instead.
 */
async function grabTabId() {
  // The tab as it was last seen comes first: asking for a host has to happen inside the click.
  const target = pageTarget(pageTab ?? (await findPageTab()), chrome.runtime.getURL(""));
  if (target.kind === "page") {
    if (!(await allowHost(target.pattern))) {
      throw new Error(PAGE_NOT_ALLOWED);
    }
    return target.tabId;
  }
  if (target.kind === "blocked") {
    throw new Error(NO_SOURCE_TAB);
  }
  let tabId;
  try {
    ({ [SOURCE_TAB_KEY]: tabId } = await chrome.storage.local.get([SOURCE_TAB_KEY]));
  } catch {
    tabId = undefined;
  }
  if (typeof tabId !== "number") {
    throw new Error(NO_SOURCE_TAB);
  }
  return tabId;
}

/** Run `grabPageText(limit)` in the page being read (`grabTabId`). Resolves to the text; throws when there is none. */
async function grabFromTab(limit) {
  const tabId = await grabTabId();
  let results;
  try {
    results = await chrome.scripting.executeScript({ target: { tabId }, func: grabPageText, args: [limit] });
  } catch (err) {
    throw new Error(`${NO_SOURCE_TAB}（${message(err)}）`);
  }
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
  // The Studio panel's limit is Studio's own; the panel of before had the server's limit on a scene plan.
  const limit = STUDIO ? STUDIO_MAX_CHARS : MAX_SPLIT_CHARS;
  const over = count > limit;
  show($("textCount"), over ? `${count} 字（超過上限 ${limit} 字）` : `${count} 字`, over);
}

// ---- ② 製作影片 ------------------------------------------------------------------------------

function isSingle() {
  return $("quickSingle").checked;
}

/** Show the half of ② that belongs to the chosen path, and what is known of its cost: whose bill it is, never a figure. */
function updateMode() {
  const single = isSingle();
  $("singleArea").hidden = !single;
  $("chapterArea").hidden = single;
  $("modeNote").textContent = single
    ? `只用文字的前 ${SINGLE_CHARS} 字生成一支短片，不經過分鏡。`
    : "整章：先把文字寫成分鏡和角色設定，確認後，每段各生成一支短片，再合併成一支影片。";
  if (single) {
    $("estimate").textContent = HIGGSFIELD_COST_NOTE;
  } else {
    $("estimate").textContent = chapter.planned ? "" : storyboardNote($("splitEngine").value);
  }
  updateMakeButton();
}

function updateMakeButton() {
  const button = $("makeVideo");
  button.disabled = isSingle() ? single.busy : chapter.busy;
  button.textContent = !isSingle() && chapter.planned ? "重新產生分鏡" : "製作影片";
}

// ---- 快速單支: one clip straight from the text, no scene plan -----------------------------------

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
  if (costNote(job.provider) !== "") {
    $("cost").textContent = costNote(job.provider); // no figure is reported, and none is made up
    return;
  }
  $("cost").textContent = typeof job.costUsd === "number" ? `花費：$${job.costUsd}（USD）` : "花費：供應商未回報";
}

async function startSingle() {
  const auth = await credentialNow();
  if (!auth) {
    return;
  }
  const prompt = composePrompt(clipText($("mainText").value.trim(), SINGLE_CHARS), $("notes").value);
  const body = buildBodyFor(auth, {
    prompt,
    // The one clip is as long as its prompt asks for, like a scene of a plan.
    duration: durationForChars(prompt.length),
    resolution: $("resolution").value,
    ...accountFields(),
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
        timeoutMs: SINGLE_TIMEOUT_MS,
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
  await singleOp(() => watchSingle(saved.base, { ...job, id: saved.id }, started));
}

// ---- 整章: text → scene plan → one clip per scene → one stitched video --------------------------

const chapter = {
  /**
   * The plan, in order: `{ title, prompt, duration, view }`, where `view` holds the scene's
   * elements and `duration` is the clip length measured from the prompt as it is now (`measure`).
   * Once a batch exists each scene also has the server's `{ id, status, error, costUsd }`.
   */
  scenes: [],
  /**
   * The character bible of the plan (brief 024): the overall look and each recurring character's
   * descriptors, as the LLM wrote them once for all scenes. Shown for review, never sent anywhere:
   * what Higgsfield gets is each scene's own prompt, which repeats them. `""` when there is none.
   */
  style: "",
  /**
   * The plan's recurring characters as a list (brief 025), `[{ name, description }]` — `[]` for a
   * plan whose LLM listed none. Each scene has `characters`, the names of those seen in it.
   */
  characters: [],
  /** The names of the characters this plan had an image made for. Kept with the plan; the images are not. */
  cast: [],
  /**
   * Those images as the server holds them now, name → address (`syncCast`): what a thumbnail
   * shows, and what decides whether a scene sends a character's name. Never stored — the server
   * forgets its images with the login, and only it knows what it still has.
   */
  images: new Map(),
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

/**
 * A scene's clip is as long as its prompt asks for (brief 023): `scene.duration`, in whole
 * seconds, from the prompt as it stands — the shot description at its end counts. Measured when
 * the plan is made or brought back, and again whenever the prompt may have been edited.
 */
function measure(scene) {
  scene.duration = durationForChars(scene.prompt.length);
  return scene;
}

/** Under 每段秒數（自動）: the rule, and the shortest and longest clip of the plan there is. */
function showDurationNote() {
  show($(`${DURATION_ID}Note`), describeDurations(chapter.planned ? chapter.scenes : []));
}

/**
 * The plan and its batch survive the popup closing: the prompts, the character bible (when there
 * is one), the batch id, each scene's id — and, for a plan that lists its characters (brief 025),
 * that list, each scene's names and the names an image was made for.
 */
function saveChapter() {
  if (!chapter.planned) {
    storeRemove(CHAPTER_KEY);
    return;
  }
  storeSet(CHAPTER_KEY, {
    scenes: chapter.scenes.map((scene) => ({ title: scene.title, prompt: scene.prompt, id: scene.id ?? "", ...(scene.characters.length === 0 ? {} : { characters: scene.characters }) })),
    ...(chapter.style === "" ? {} : { style: chapter.style }),
    ...(chapter.characters.length === 0 ? {} : { characters: chapter.characters }),
    ...(chapter.cast.length === 0 ? {} : { cast: chapter.cast }),
    batchId: chapter.batchId,
    base: chapter.base,
  });
}

function restoreChapter(saved) {
  if (!saved || !Array.isArray(saved.scenes)) {
    return;
  }
  // A plan saved before brief 025 lists no characters: its scenes name none, and no image was made for it.
  const characters = planCharacters(saved.characters);
  const scenes = [];
  for (const scene of saved.scenes) {
    if (scene && typeof scene.title === "string" && typeof scene.prompt === "string") {
      // The length is not stored with the plan: it is what the prompt measures, now as then.
      scenes.push(measure({ title: scene.title, prompt: scene.prompt, id: typeof scene.id === "string" ? scene.id : "", characters: sceneCharacters(scene.characters, characters) }));
    }
  }
  chapter.scenes = scenes;
  chapter.characters = characters;
  chapter.cast = sceneCharacters(saved.cast, characters);
  chapter.images = new Map();
  // A plan saved before brief 024 has no character bible: nothing is shown for it.
  chapter.style = typeof saved.style === "string" ? saved.style : "";
  chapter.planned = true;
  const hasBatch = typeof saved.batchId === "string" && saved.batchId !== "" && typeof saved.base === "string";
  chapter.batchId = hasBatch ? saved.batchId : "";
  chapter.base = hasBatch ? saved.base : "";
}

/** Typed text lives in the textareas: take it into the plan — and measure it again — before anything re-renders or is sent. */
function syncPrompts() {
  for (const scene of chapter.scenes) {
    if (scene.view) {
      scene.prompt = scene.view.prompt.value;
    }
    measure(scene);
  }
}

/**
 * 「N 段・費用以 Higgsfield 帳單為準」 next to 開始生成: the one place the user confirms a spend.
 * The API reports no price, so none is shown — not an estimate, and never a zero.
 */
function updatePlanHeader() {
  $("planHeader").textContent = chapter.planned ? `${chapter.scenes.length} 段・${HIGGSFIELD_COST_NOTE}` : "";
}

/**
 * 角色設定（每鏡會重複這些描述）, above the confirm step and the scene list: the plan's character
 * bible, there to be read before 開始生成. Hidden while there is no plan, no scene left, or no bible.
 */
function showStyle() {
  const style = chapter.planned && chapter.scenes.length > 0 ? chapter.style : "";
  $("planStyle").textContent = style;
  $("styleBlock").hidden = style === "";
}

// ---- 角色圖 (brief 025): the plan's characters, and one image of each made by Higgsfield on request ----

/** The plan's characters as the block lists them (`castPlan`): none while there is no plan, or no scene left. */
function castEntries() {
  return chapter.planned && chapter.scenes.length > 0 ? castPlan(chapter.characters, chapter.scenes, chapter.cast, chapter.images) : [];
}

/** The button of the block: what it says and whether it is there follow the characters; it waits while an operation runs. */
function updateCastButton() {
  const { hidden, label } = castButton(castEntries());
  const button = $("makeCast");
  button.hidden = hidden;
  button.disabled = chapter.busy;
  button.textContent = label;
}

/**
 * 角色圖（可選）, between the character bible and the confirm step: each character of the plan with
 * its description, the scenes it is seen in, and — once Higgsfield has made one — a small image.
 * Hidden for a plan that lists no characters. Also the one place a scene learns which of its
 * characters have an image (`scene.cast`): what its request names when it is generated by login.
 */
function showCast() {
  const entries = castEntries();
  const withImage = new Set(entries.filter((entry) => entry.imageUrl !== "").map((entry) => entry.name));
  for (const scene of chapter.scenes) {
    scene.cast = scene.characters.filter((name) => withImage.has(name));
  }
  const rows = entries.map((entry) => {
    const name = document.createElement("div");
    name.className = "cast-name";
    name.textContent = entry.name;
    const description = document.createElement("div");
    description.textContent = entry.description;
    const where = document.createElement("div");
    where.className = "note";
    where.textContent = describeCastScenes(entry);
    const words = document.createElement("div");
    words.append(name, description, where);
    const row = document.createElement("div");
    row.className = "cast";
    if (entry.imageUrl !== "") {
      // The address is one `castPlan` let through: plain https, nothing else. The site it is on is told nothing of this page.
      const image = document.createElement("img");
      image.src = entry.imageUrl;
      image.alt = `${entry.name} 的角色圖`;
      image.referrerPolicy = "no-referrer";
      row.append(image);
    }
    row.append(words);
    return row;
  });
  $("castList").replaceChildren(...rows);
  $("castBlock").hidden = entries.length === 0;
  updateCastButton();
}

/** Bumped by every look at the server's character images, so an answer that comes back late does not overwrite a newer one. */
let castLook = 0;

/**
 * Ask the server which character images it still holds, and keep those of this plan
 * (`chapter.images`). Nothing is asked for a plan that had none made. The server's answer is the
 * truth: a name it no longer holds — it forgets them with the login — is no longer one of the
 * plan's (`chapter.cast`), and the block says so. A server that cannot be asked leaves the names
 * as they were and shows no image: nothing is sent for a character whose image is not known to be there.
 */
async function syncCast() {
  const look = (castLook += 1);
  if (chapter.cast.length === 0) {
    chapter.images = new Map();
    showCast();
    return;
  }
  let held;
  try {
    held = await heldCharacterImages(serverUrl());
  } catch (err) {
    // Without a login the server holds nothing for anyone: that is an answer. Anything else is not one.
    held = err?.status === 401 ? [] : undefined;
  }
  if (look !== castLook) {
    return;
  }
  const ours = (held ?? []).filter((image) => chapter.cast.includes(image.name));
  chapter.images = new Map(ours.map((image) => [image.name, image.imageUrl]));
  if (held !== undefined && ours.length < chapter.cast.length) {
    chapter.cast = ours.map((image) => image.name);
    saveChapter();
    show($("castStatus"), CAST_GONE, true);
  }
  showCast();
}

/**
 * 產生角色圖: one image per character that is seen in a scene and has none yet (all of them
 * again, once each has one) — `castButton` says who. Made by Higgsfield with the login, one
 * character to a request, so each image shows as it arrives; this spends the account's credits,
 * and nothing is bought. Without a login the settings open instead. A character whose image
 * did not come keeps none and says why; the others still go. Generation never waits for any of it.
 */
async function makeCast() {
  const { wanted } = castButton(castEntries());
  if (wanted.length === 0) {
    return;
  }
  const base = serverUrl();
  let account;
  try {
    account = await authStatus(base);
  } catch {
    account = undefined;
  }
  if (account?.authenticated !== true) {
    showSettings("accountLogin", CAST_NEEDS_LOGIN);
    return;
  }
  const out = $("castStatus");
  let made = 0;
  const failed = [];
  for (const [index, character] of wanted.entries()) {
    show(out, `產生角色圖 ${index + 1}/${wanted.length}：${character.name}…（每張可能要一兩分鐘）`);
    try {
      const image = await makeCharacterImage(base, character);
      chapter.images.set(image.name, image.imageUrl);
      if (!chapter.cast.includes(image.name)) {
        chapter.cast.push(image.name);
      }
      made += 1;
      saveChapter();
      showCast();
    } catch (err) {
      failed.push({ name: character.name, error: message(err) });
      if (err?.status === 401) {
        break; // the login is gone: the rest cannot be made either
      }
    }
  }
  show(out, describeCastResult(made, failed), failed.length > 0);
  refreshCredits(); // the scenes that carry an image may be quoted differently
}

/** Bumped by every look at the credits, so an answer that comes back late does not overwrite a newer one. */
let creditsLook = 0;

/**
 * 「預計 X credits／剩餘 Y」 under the header, for a plan that waits to be started and will be
 * generated by login: the server is asked whether it holds one, then for a quote and for the
 * balance — in Higgsfield's credits, as it reports them. Asking generates nothing. By
 * credential there is nothing to ask (the API reports no price) and the line stays empty. A
 * balance below the quote is said, and stops nothing.
 */
async function refreshCredits() {
  const look = (creditsLook += 1);
  const out = $("creditsNote");
  if (!chapter.planned || chapter.scenes.length === 0 || chapter.batchId !== "") {
    show(out, "");
    return;
  }
  const base = serverUrl();
  let account;
  try {
    account = await authStatus(base);
  } catch {
    account = undefined; // a server that cannot be asked holds no login to quote for
  }
  if (look !== creditsLook) {
    return;
  }
  if (account?.authenticated !== true) {
    show(out, "");
    return;
  }
  show(out, "讀取 credits…");
  let line;
  let failed = false;
  try {
    syncPrompts();
    // Each scene is quoted at its own length (`scene.duration`): there is no one length for the plan.
    const body = buildQuoteBody(chapter.scenes, accountFields());
    const [quote, balance] = await Promise.all([quoteCredits(base, body), creditBalance(base).catch(() => undefined)]);
    line = describeCredits(quote.credits, balance);
  } catch (err) {
    failed = true;
    line = `讀不到 credits 預計用量：${message(err)}`;
  }
  if (look === creditsLook) {
    show(out, line, failed);
  }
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
      // What 全部重生 could not send for this scene, until the next operation starts.
      const unsent = scene.unsent?.run === chapter.run ? `\n重生沒有送出：${scene.unsent.why}` : "";
      show(status, `failed：${scene.error || "no error reported"}${unsent}`, true);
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
  showStyle();
  updateCastButton();
  showDurationNote();
  $("confirm").hidden = !chapter.planned || chapter.scenes.length === 0;
  $("planDetails").hidden = !chapter.planned;
  const start = $("startBatch");
  start.disabled = chapter.busy;
  start.textContent = generating ? "重新生成全部" : "開始生成";
  // 全部重生 is there while the batch has a failed scene to send again, and says how many.
  const failed = failedScenes().length;
  const retry = $("regenerateAll");
  retry.hidden = failed === 0;
  retry.disabled = chapter.busy;
  retry.textContent = `全部重生（${failed}）`;
  $("regenerateAllNote").hidden = failed === 0;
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
      measure(scene);
      showDurationNote();
      saveSoon(CHAPTER_KEY, saveChapter);
    });
    const source = document.createElement("div");
    source.className = "scene-source";
    source.textContent = scene.source ?? "";
    source.hidden = source.textContent === "";
    const status = document.createElement("div");
    status.className = "scene-status";
    const row = document.createElement("div");
    row.className = "scene";
    row.append(head, prompt, source, status);
    scene.view = { prompt, action, status };
    return row;
  });
  $("plan").replaceChildren(...rows);
  showCast();
  updateChapter();
  refreshCredits();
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
 * The storyboard of the advanced choice (brief 024): the server hands the text to the text LLM of
 * the settings — on this machine, with no key (`storyboardLlm`, `splitText`). When no plan comes
 * of it — the LLM is down, is not on this machine, timed out or sent nothing usable — that is an
 * error with where to fix it.
 */
async function serverPlan(text) {
  let plan;
  try {
    const llm = storyboardLlm($("llmBaseUrl").value, $("llmModel").value);
    plan = await splitText(serverUrl(), { text, llm, mature: STORYBOARD_MATURE });
  } catch (err) {
    throw new Error(storyboardProblem(err));
  }
  return plan;
}

/** The request the browser engine is working on for this panel: only its progress notes are shown. `""` when there is none. */
let storyboardId = "";
let storyboardCount = 0;
let hostOpening;

/**
 * Make sure the engine's document (offscreen.html) is open. Chrome keeps at most one offscreen
 * document per extension, and it outlives this panel — with the model still in memory — so one
 * that is already there is used as it is.
 */
async function ensureStoryboardHost() {
  if (typeof chrome.offscreen?.createDocument !== "function" || typeof chrome.runtime.getContexts !== "function") {
    throw webgpuHostProblem("這個 Chrome 沒有分鏡引擎需要的 offscreen API（需要 Chrome 116 以上）");
  }
  const open = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [chrome.runtime.getURL(OFFSCREEN_PAGE)] });
  if (open.length > 0) {
    return;
  }
  // One request to open it at a time: a second createDocument would be refused.
  hostOpening ??= chrome.offscreen.createDocument({ url: OFFSCREEN_PAGE, reasons: [OFFSCREEN_REASON], justification: OFFSCREEN_JUSTIFICATION }).finally(() => {
    hostOpening = undefined;
  });
  await hostOpening;
}

/** A progress note of the engine (`chrome.runtime.onMessage`): shown while this panel waits for that storyboard, and never answered. */
function showStoryboardProgress(message) {
  const line = storyboardId === "" ? "" : describeStoryboardProgress(message, storyboardId);
  if (line !== "") {
    show($("chapterStatus"), line);
  }
}

/**
 * The storyboard of the default engine (brief 026): the model the extension runs in the browser
 * (`webgpuStoryboard`). The first one downloads the model; its progress is shown as it arrives.
 * When no plan comes of it — no WebGPU, the model did not load, the text is too long for it, its
 * answer is not a plan — that is an error that says so and points at the other engine.
 */
async function browserPlan(text) {
  storyboardCount += 1;
  const id = `${Date.now()}-${storyboardCount}`;
  storyboardId = id;
  try {
    return await webgpuStoryboard(text, { ensureHost: ensureStoryboardHost, send: (message) => chrome.runtime.sendMessage(message), id });
  } catch (err) {
    throw new Error(webgpuProblem(err));
  } finally {
    storyboardId = "";
  }
}

/**
 * 製作影片 (整章): make the storyboard, then show it to confirm. Who writes it is the engine of the
 * settings (`#splitEngine`): the browser's own model unless the LLM on this machine was chosen.
 * Either writes the character bible once and one prompt per scene that repeats it; the scene
 * count is the model's. When no plan comes of it, that is an error on screen with what to do
 * about it: neither engine stands in for the other, there is no other way to make a plan, and
 * whatever plan was on screen stays as it was.
 */
async function makePlan() {
  const text = $("mainText").value;
  if (text.trim() === "") {
    throw new Error("請先抓取或貼上文字");
  }
  if (text.length > MAX_SPLIT_CHARS) {
    throw new Error(`文字有 ${text.length} 字，超過上限 ${MAX_SPLIT_CHARS} 字`);
  }
  const engine = splitEngineFor($("splitEngine").value);
  show($("chapterStatus"), storyboardWaiting(engine));
  const plan = engine === SPLIT_ENGINE_WEBGPU ? await browserPlan(text) : await serverPlan(text);
  // Brief 025: the characters the LLM listed, and for each scene the names of those seen in it.
  const characters = planCharacters(plan.characters);
  const scenes = [];
  for (const scene of plan.scenes) {
    if (scene && typeof scene.prompt === "string" && scene.prompt.trim() !== "") {
      const title = typeof scene.title === "string" && scene.title !== "" ? scene.title : `Scene ${scenes.length + 1}`;
      scenes.push(measure({ title, prompt: scene.prompt, characters: sceneCharacters(scene.characters, characters) }));
    }
  }
  if (scenes.length === 0) {
    throw new Error("沒有產生任何分鏡");
  }
  // A new plan starts over: whatever batch was on screen is no longer what the list shows —
  // and no image was made for this plan's characters yet, whatever their names.
  chapter.scenes = scenes;
  chapter.characters = characters;
  chapter.cast = [];
  chapter.images = new Map();
  castLook += 1; // a look at the images of the plan before is stale now
  show($("castStatus"), "");
  chapter.style = typeof plan.style === "string" ? plan.style.trim() : "";
  chapter.planned = true;
  chapter.batchId = "";
  chapter.base = "";
  $("chapterResult").replaceChildren();
  $("planDetails").open = false;
  saveChapter();
  renderPlan();
  show($("chapterStatus"), `分鏡好了：確認段數和費用說明後按「開始生成」。要改內容可以展開「分鏡」。${storyboardReview(chapter.style)}`);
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
  // The login or the credential, each scene's own length and the resolution: validated like a single clip's.
  const auth = await credentialNow();
  if (!auth) {
    return;
  }
  if (auth.login && chapter.cast.length > 0) {
    // What the server still holds decides which names go: a scene never names a character whose image is gone.
    await syncCast();
  }
  const built = chapter.scenes.map((scene) =>
    buildBodyFor(auth, {
      prompt: scene.prompt,
      duration: scene.duration,
      resolution: $("resolution").value,
      ...accountFields(),
    }),
  );
  const base = serverUrl();

  show($("chapterStatus"), "送出中…");
  const batch = await createBatch(base, {
    provider: built[0].provider,
    // A batch by login has no credential in it: the field is not there at all.
    ...(auth.login ? {} : { apiKey: built[0].apiKey }),
    model: built[0].request.model,
    // What only the login is told — its model, the character image — and only when it is not the default.
    ...(built[0].account ? { account: built[0].account } : {}),
    scenes: built.map(({ request }, index) => ({
      prompt: request.prompt,
      durationSec: request.durationSec,
      resolution: request.resolution,
      // By login only: the names of the scene's characters that have an image (brief 025). A credential has no such images.
      ...(auth.login ? sceneCast(chapter.scenes[index]) : {}),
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

/**
 * What a retry sends for a scene: its prompt as it is now and the clip length measured from it
 * (the server of v16 reads the prompt only — see `regenerateScene`).
 */
function retryBody(prompt) {
  return { prompt, durationSec: durationForChars(prompt.length) };
}

/** 重生: generate one finished scene again with whatever its textarea says now, at the length that text measures. */
async function regenerate(scene) {
  const { base, batchId: id } = chapter;
  const prompt = scene.view.prompt.value;
  if (prompt.trim() === "") {
    throw new Error(`第 ${chapter.scenes.indexOf(scene) + 1} 段的 prompt 是空的`);
  }
  show($("chapterStatus"), "重新送出中…");
  const fresh = await regenerateScene(base, id, scene.id, retryBody(prompt));
  scene.prompt = prompt;
  measure(scene);
  scene.status = typeof fresh.status === "string" ? fresh.status : "queued";
  scene.error = fresh.error;
  scene.costUsd = undefined;
  // The server dropped its stitched video along with the old clip.
  $("chapterResult").replaceChildren();
  saveChapter();
  updateChapter();
  await watchBatch();
}

/** What 全部重生 takes: the scenes of the batch that ended as failed and that the server knows by an id. */
function failedScenes() {
  return chapter.batchId === "" ? [] : chapter.scenes.filter((scene) => scene.status === "failed" && Boolean(scene.id));
}

/**
 * 全部重生: every failed scene again, in order, each with what its textarea says now and at the
 * length that text measures (`syncPrompts` measures them all before the first is sent). The scenes
 * that succeeded are not touched and the batch stays the one it was. A scene that cannot be sent
 * — an empty prompt, a request the server refuses — stays failed and says why under its own
 * prompt; the others still go. The batch is watched once, after the last of them.
 */
async function regenerateAll() {
  syncPrompts();
  const { base, batchId: id, run } = chapter;
  const failed = failedScenes();
  if (failed.length === 0) {
    return;
  }
  const status = $("chapterStatus");
  let sent = 0;
  for (const [index, scene] of failed.entries()) {
    show(status, `重生 ${index + 1}/${failed.length}…`);
    try {
      if (scene.prompt.trim() === "") {
        throw new Error("prompt 是空的");
      }
      const fresh = await regenerateScene(base, id, scene.id, retryBody(scene.prompt));
      scene.status = typeof fresh.status === "string" ? fresh.status : "queued";
      scene.error = fresh.error;
      scene.costUsd = undefined;
      scene.unsent = undefined;
      if (sent === 0) {
        // The server dropped its stitched video along with the first clip it replaced.
        $("chapterResult").replaceChildren();
      }
      sent += 1;
    } catch (err) {
      // Nothing was replaced on the server: the scene is as failed as it was.
      scene.unsent = { run, why: message(err) };
    }
    updateChapter();
  }
  saveChapter();
  const unsent = failed.length - sent;
  if (unsent > 0) {
    $("planDetails").open = true;
  }
  await watchBatch();
  if (unsent > 0) {
    show(status, `${status.textContent}\n${unsent} 段重生沒有送出：原因寫在各段下面`, true);
  }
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

/** app.html, the side panel: wire the two cards and the settings, bring back what was saved, pick up what was running. */
async function startApp() {
  for (const key of PERSISTED) {
    if (key === DURATION_ID) {
      continue; // a display: nothing in it is the owner's to save
    }
    const input = $(key);
    // A long text is not written to storage on every keystroke.
    const save = input.tagName === "TEXTAREA" ? () => saveSoon(key, () => saveField(key)) : () => saveField(key);
    input.addEventListener("input", save);
    input.addEventListener("change", save);
  }
  // Closing the page must not lose the last few keystrokes.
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
  $("serverUrl").addEventListener("change", refreshAccount);
  $("accountLogin").addEventListener("click", loginAccount);
  $("accountLogout").addEventListener("click", logoutAccount);
  $("characterFile").addEventListener("change", uploadCharacterFile);
  $("characterRemove").addEventListener("click", removeCharacterFile);
  $(KEY_ID).addEventListener("input", updateKeys);
  $(`${KEY_ID}Clear`).addEventListener("click", clearKey);
  $(MODEL_ID).addEventListener("change", showModelNote);

  followPageTab();
  $("mainText").addEventListener("input", textChanged);
  $("grabFull").addEventListener("click", () => grab($("grabFull"), FULL_GRAB_CHARS));
  $("grab").addEventListener("click", () => grab($("grab"), SINGLE_CHARS));

  $("quickSingle").addEventListener("change", updateMode);
  $("splitEngine").addEventListener("change", updateMode); // the note under 製作影片 names the engine
  chrome.runtime.onMessage.addListener(showStoryboardProgress);
  $("makeVideo").addEventListener("click", () => (isSingle() ? singleOp(startSingle) : chapterOp(makePlan)));
  $("startBatch").addEventListener("click", () => batchOp(startBatch));
  $("makeCast").addEventListener("click", () => chapterOp(makeCast));
  $("regenerateAll").addEventListener("click", () => batchOp(regenerateAll));

  const saved = await restore();
  // What a removed feature left in storage goes with it: the settings of the providers the popup
  // no longer offers, and the keys of those and of a cloud LLM.
  chrome.storage.local.remove(RETIRED_KEYS).catch(() => {});
  restoreChapter(saved[CHAPTER_KEY]);
  renderPlan();
  refreshMain();
  checkHealth();
  if (chapter.cast.length > 0) {
    // The images made for this plan, if the server still has them: thumbnails, and then a quote that counts them.
    syncCast().then(refreshCredits);
  }
  resumeSingle(saved[SINGLE_KEY]);
  if (chapter.batchId !== "") {
    batchOp(resumeBatch);
  }
  // `app.html#settings` — the launcher's ⚙, and Chrome's own options entry — opens on the settings.
  if (globalThis.location?.hash === "#settings") {
    showSettings();
  }
}

// ---- Higgsfield Studio (brief 027): the panel as it ships ---------------------------------------
//
// What 進階 holds since brief 028 (the default of ② is 一鍵產出影片, further down): the whole text
// goes to the server, which makes a Studio project in the account that is logged in, writes the
// text into it as it is and starts Higgsfield's own breakdown; the panel then asks how that
// stands until it is ready, shows its characters and episodes, opens the project in Studio, and
// applies the breakdown when asked and confirmed. Nothing here cuts the text, writes a prompt
// or asks for a scene plan.

/**
 * The project of the last hand-over — or the one that was loaded — kept in `chrome.storage.local`:
 * its ids and its address in Studio, and for a loaded one that it is loaded and its folder's id
 * (brief 029). Never the text, and not the project's name.
 */
const STUDIO_KEY = "studioProject";

const studio = {
  /** The project being shown, and the server that made it. `""` while there is none. */
  projectId: "",
  base: "",
  breakdownId: "",
  studioUrl: "",
  /** Whether the server still answers for the project: it forgets it on logout, on a new login and on restart. */
  held: false,
  /**
   * Whether the project was loaded — picked in 其他專案… and taken with 載入這個專案 (brief 029). While
   * it is, 一鍵產出影片 renders this project and hands no text over. A project made here by a
   * hand-over is not a loaded one; 改用上面的文字 lets a loaded one go.
   */
  loaded: false,
  /** The folder Higgsfield's list named for a loaded project — what the server places its clips into. `""` when it named none. */
  defaultFolderId: "",
  /** A loaded project's name as the picker listed it: for the lines on screen, never stored. */
  name: "",
  /** The breakdown as it was last reported; `undefined` until it was. */
  breakdown: undefined,
  /** What applying would create, as text — there once 套用分鏡 has asked. `""` while there is none to confirm. */
  preview: "",
  /** One operation at a time; the buttons wait while it runs. */
  busy: false,
  /** Bumped by every hand-over, so a wait left over from the project before lets go. */
  run: 0,
};
/** The names and ids of the account's projects, held only while the picker is open. */
let projectChoices = [];

function saveStudio() {
  if (studio.projectId === "") {
    storeRemove(STUDIO_KEY);
    return;
  }
  if (studio.loaded) {
    storeSet(STUDIO_KEY, { projectId: studio.projectId, base: studio.base, breakdownId: studio.breakdownId, studioUrl: studio.studioUrl, loaded: true, defaultFolderId: studio.defaultFolderId });
    return;
  }
  storeSet(STUDIO_KEY, { projectId: studio.projectId, base: studio.base, breakdownId: studio.breakdownId, studioUrl: studio.studioUrl });
}

function restoreStudio(saved) {
  if (!saved || typeof saved.projectId !== "string" || saved.projectId === "" || typeof saved.base !== "string") {
    return;
  }
  studio.projectId = saved.projectId;
  studio.base = saved.base;
  studio.breakdownId = typeof saved.breakdownId === "string" ? saved.breakdownId : "";
  studio.studioUrl = isStudioUrl(saved.studioUrl) ? saved.studioUrl : "";
  studio.held = true; // until the server says otherwise
  // Brief 029: loaded only when it was stored as exactly that; its folder only as a plain id.
  studio.loaded = saved.loaded === true;
  studio.defaultFolderId = studio.loaded && isStudioId(saved.defaultFolderId) ? saved.defaultFolderId : "";
}

/** The project the panel holds from here on is one made for the text of ①: not a loaded one (brief 029). */
function notLoaded() {
  studio.loaded = false;
  studio.defaultFolderId = "";
  studio.name = "";
}

/** One line of a list of ②: `title` in bold when there is `detail` under it, as text — never as markup. */
function studioRow(title, detail = "") {
  const head = document.createElement("div");
  head.className = "cast-name";
  head.textContent = title;
  const row = document.createElement("div");
  row.className = "studio-row";
  row.append(head);
  if (detail !== "") {
    const body = document.createElement("div");
    body.textContent = detail;
    row.append(body);
  }
  return row;
}

/** Everything of ② that follows the project: the two lists, the two buttons, the preview to confirm. */
function updateStudio() {
  const ready = studio.breakdown !== undefined && studioPhase(studio.breakdown.status) === "ready";
  const characters = ready ? studio.breakdown.characters : [];
  const episodes = ready ? studio.breakdown.episodes : [];
  $("studioCharacters").replaceChildren(...characters.map((character) => studioRow(character.name, character.description)));
  $("studioCast").hidden = characters.length === 0;
  $("studioEpisodes").replaceChildren(...episodes.map((episode) => studioRow(describeStudioEpisode(episode))));
  $("studioPlan").hidden = episodes.length === 0;
  const open = $("openStudio");
  open.hidden = studio.studioUrl === "";
  const apply = $("applyStudio");
  // Only a breakdown the server reported as ready, for a project it still holds, can be applied.
  apply.hidden = !ready || !studio.held;
  apply.disabled = studio.busy;
  const restart = $("restartBreakdown");
  // A breakdown that is still working can be superseded — Higgsfield's own tool allows it. No text is re-sent.
  restart.hidden = studio.breakdown === undefined || studioPhase(studio.breakdown.status) !== "working" || !studio.held;
  restart.disabled = studio.busy;
  $("studioActions").hidden = open.hidden && apply.hidden && restart.hidden;
  $("studioPreviewText").textContent = studio.preview;
  $("studioPreview").hidden = studio.preview === "" || apply.hidden;
  $("confirmApply").disabled = studio.busy;
  $("makeVideo").disabled = studio.busy;
  $("oneClick").disabled = studio.busy;
  // Brief 029: while a project is loaded, the note above the one button says what the button does now — in place of the note of a new project.
  const loaded = studio.loaded && studio.projectId !== "";
  $("loadedNote").textContent = loaded ? describeLoadedNote(studio.name) : "";
  $("loadedNote").hidden = !loaded;
  $("oneClickNote").hidden = loaded;
  $("unloadProject").hidden = !loaded;
  $("unloadProject").disabled = studio.busy;
}

/** Run one Studio operation; a click while another one runs is ignored. An error ends up, in red, in the status line of ②. */
async function studioOp(operation) {
  if (studio.busy) {
    return;
  }
  studio.busy = true;
  updateStudio();
  try {
    await operation();
  } catch (err) {
    show($("studioStatus"), `錯誤：${message(err)}`, true);
  } finally {
    studio.busy = false;
    updateStudio();
  }
}

/**
 * 交給 Higgsfield Studio（全文）: the text of ① as it is — all of it, nothing added — to the server,
 * which hands it to Studio. Needs the login: without one the settings open instead, and nothing
 * is sent. Every press makes a new project; the one before stays at Higgsfield as it is.
 */
async function handToStudio() {
  const text = $("mainText").value;
  const problem = studioTextProblem(text);
  if (problem !== "") {
    throw new Error(problem);
  }
  const base = serverUrl();
  let account;
  try {
    account = await authStatus(base);
  } catch (err) {
    throw new Error(accountProblem(err));
  }
  if (account.authenticated !== true) {
    showSettings("accountLogin", STUDIO_NEEDS_LOGIN);
    return;
  }
  const out = $("studioStatus");
  show(out, "交給 Higgsfield Studio 中…（建立專案、寫入全文、開始分鏡）");
  const project = await studioStart(base, text);
  studio.run += 1;
  studio.projectId = project.projectId;
  studio.base = base;
  studio.breakdownId = project.breakdownId;
  studio.studioUrl = project.studioUrl;
  studio.held = true;
  studio.breakdown = undefined;
  studio.preview = "";
  notLoaded();
  show($("applyStatus"), "");
  saveStudio();
  updateStudio();
  followStudio();
}

/** List this account's Studio projects for the picker — a read, never a generation. */
async function listStudioProjects() {
  const out = $("studioStatus");
  show(out, "讀取這個帳號的 Studio 專案…");
  projectChoices = await studioProjects(serverUrl());
  const select = $("projectSelect");
  select.replaceChildren(...projectChoices.map((choice) => {
    const option = document.createElement("option");
    option.value = choice.projectId;
    option.textContent = choice.name === "" ? choice.projectId : choice.name;
    return option;
  }));
  $("projectPicker").hidden = projectChoices.length === 0;
  show(out, projectChoices.length === 0 ? "這個帳號沒有 Studio 專案。" : `找到 ${projectChoices.length} 個專案；選一個後按「載入這個專案」。`);
}

/**
 * Adopt the picked project through the same read-only path a restarted server uses — and, since
 * brief 029, with the folder Higgsfield's list names for it, so that the server can place its
 * clips. From here on the project is loaded: 一鍵產出影片 renders it and hands no text over.
 */
async function loadPickedProject() {
  const choice = projectChoices.find((entry) => entry.projectId === $("projectSelect").value);
  if (!choice) {
    return;
  }
  const base = serverUrl();
  show($("studioStatus"), "載入專案中…（不重抓文字、不開新專案）");
  const studioUrl = choice.studioUrl;
  const adopted = await studioAdopt(base, { projectId: choice.projectId, studioUrl, defaultFolderId: choice.defaultFolderId });
  studio.run += 1;
  studio.projectId = adopted.projectId === "" ? choice.projectId : adopted.projectId;
  studio.base = base;
  studio.breakdownId = adopted.breakdownId;
  studio.studioUrl = adopted.studioUrl;
  studio.held = true;
  studio.breakdown = undefined;
  studio.preview = "";
  studio.loaded = true;
  studio.defaultFolderId = choice.defaultFolderId;
  studio.name = choice.name;
  $("projectPicker").hidden = true;
  saveStudio();
  updateStudio();
  followStudio();
}

/**
 * 改用上面的文字 (brief 029): let go of the loaded project, so that 一鍵產出影片 hands the text of ①
 * over again. Nothing is asked of the server or of Higgsfield: the project stays as it is, and
 * stays the one 進階 shows.
 */
function unloadStudioProject() {
  notLoaded();
  saveStudio();
  updateStudio();
  show($("oneClickStatus"), "");
  show($("studioStatus"), "已改回使用上面的文字：按「一鍵產出影片」會把全文交給 Higgsfield、建立新的專案。原本載入的專案還在 Higgsfield，沒有任何變動。");
}

/** Supersede a stuck breakdown with a new analysis of the script already held by the server. */
async function restartStudioBreakdown() {
  if (studio.projectId === "") {
    return;
  }
  show($("studioStatus"), "重新分析中…（不重抓文字、不重新上傳）");
  const out = await studioRestart(serverUrl());
  studio.run += 1;
  studio.breakdownId = out.breakdownId;
  studio.breakdown = { status: out.status, characters: [], episodes: [], breakdownId: out.breakdownId };
  studio.preview = "";
  show($("applyStatus"), "");
  saveStudio();
  updateStudio();
  followStudio();
}

/**
 * Follow the project's breakdown in the background (`watchStudio`): the button of ② is free
 * again meanwhile — Higgsfield may take minutes. What goes wrong with the asking ends up, in red,
 * in the status line, unless another text was handed over since.
 */
function followStudio() {
  const { run } = studio;
  watchStudio().catch((err) => {
    if (run === studio.run) {
      show($("studioStatus"), `錯誤：${message(err)}`, true);
    }
  });
}

/**
 * Ask the server how the breakdown stands every 3 s until Higgsfield says it is ready or has
 * failed — or the panel has asked for 15 minutes. A project the server no longer holds stops
 * the asking and says so; the project's address in Studio stays on screen.
 */
async function watchStudio(report = undefined) {
  const { base, projectId, run } = studio;
  const out = $("studioStatus");
  const started = Date.now();
  let errors = 0;
  let adopted = false;
  for (;;) {
    let breakdown;
    try {
      breakdown = await studioStatus(base, projectId);
    } catch (err) {
      if (run !== studio.run) {
        return;
      }
      if (err?.status === 404) {
        // A restarted server forgets its projects, but the panel kept the id and the Studio
        // address. Ask the server to re-register the SAME project once — no re-upload.
        if (!adopted && projectId !== "" && (studio.studioUrl !== "" || studio.loaded)) {
          adopted = true;
          show(out, "server 重新啟動，正在接回原專案…（不重抓文字、不開新專案）");
          try {
            // Brief 029: a loaded project goes back with the folder its clips are placed into.
            const back = await studioAdopt(base, { projectId, studioUrl: studio.studioUrl, defaultFolderId: studio.defaultFolderId });
            if (run !== studio.run) {
              return;
            }
            studio.breakdownId = back.breakdownId;
            studio.held = true;
            saveStudio();
            updateStudio();
            continue;
          } catch (adoptErr) {
            if (run !== studio.run) {
              return;
            }
            studio.held = false;
            studio.breakdown = undefined;
            studio.preview = "";
            updateStudio();
            show(out, `${STUDIO_GONE}（接回失敗：${message(adoptErr)}）`, true);
            return;
          }
        }
        studio.held = false;
        studio.breakdown = undefined;
        studio.preview = "";
        updateStudio();
        show(out, STUDIO_GONE, true);
        return;
      }
      errors += 1;
      if (err?.status === 401 || errors > MAX_POLL_ERRORS) {
        throw err;
      }
      await sleep(STUDIO_POLL_MS);
      continue;
    }
    if (run !== studio.run) {
      return; // another text was handed over meanwhile
    }
    errors = 0;
    studio.breakdown = breakdown;
    if (breakdown.breakdownId !== "" && breakdown.breakdownId !== studio.breakdownId) {
      studio.breakdownId = breakdown.breakdownId;
      saveStudio();
    }
    const phase = studioPhase(breakdown.status);
    show(out, describeStudioStatus(breakdown, (Date.now() - started) / 1000), phase === "failed");
    updateStudio();
    report?.(breakdown); // 一鍵產出影片 says the same in its own line (brief 028)
    if (phase !== "working") {
      return;
    }
    if (Date.now() - started >= STUDIO_WAIT_MS) {
      show(out, `Higgsfield 還在處理（已等 ${Math.round(STUDIO_WAIT_MS / 60000)} 分鐘），面板已停止自動檢查；重新開啟這個面板會再檢查一次，也可以直接在 Studio 開啟。`, true);
      return;
    }
    await sleep(STUDIO_POLL_MS);
  }
}

/** 在 Studio 開啟: the project's address, as the server answered it — a plain https one, or the button is not there. */
async function openStudio() {
  if (isStudioUrl(studio.studioUrl)) {
    await openTab(studio.studioUrl);
  }
}

/**
 * 套用分鏡: ask what applying the breakdown would create, and show it. Nothing is applied by this:
 * the request carries no `confirm`. What comes back is put on screen with 確認套用 under it.
 */
async function previewStudioApply() {
  const { base, projectId, breakdownId } = studio;
  const out = $("applyStatus");
  show(out, "讀取套用後會建立的內容…");
  const answer = await studioApplyOrGone(base, { projectId, breakdownId });
  if (!answer) {
    return;
  }
  studio.preview = describeStudioPreview(answer.preview);
  show(out, "還沒有套用：請看過上面的內容，確定後按「確認套用」。");
}

/** 確認套用: the one request that confirms — sent only from this button, after the preview was shown. */
async function confirmStudioApply() {
  if (studio.preview === "") {
    return;
  }
  const { base, projectId, breakdownId } = studio;
  const out = $("applyStatus");
  show(out, "套用中…");
  const answer = await studioApplyOrGone(base, { projectId, breakdownId, confirm: true });
  if (!answer) {
    return;
  }
  if (!answer.applied) {
    show(out, "錯誤：server 沒有回報已套用", true);
    return;
  }
  studio.preview = "";
  if (answer.studioUrl !== "" && answer.studioUrl !== studio.studioUrl) {
    studio.studioUrl = answer.studioUrl;
    saveStudio();
  }
  show(out, "已套用分鏡。接下來請按「在 Studio 開啟」：影片的生成和下載都在 Higgsfield 的 Studio 裡進行。");
}

/** One `/studio/apply`; resolves to its answer, or to `undefined` after saying that the server no longer holds the project. An error ends up in the apply line. */
async function studioApplyOrGone(base, body) {
  try {
    return await studioApply(base, body);
  } catch (err) {
    if (err?.status === 404) {
      studio.held = false;
      studio.preview = "";
      show($("applyStatus"), STUDIO_GONE, true);
      return undefined;
    }
    show($("applyStatus"), `錯誤：${message(err)}`, true);
    return undefined;
  }
}

// ---- One click (brief 028): 一鍵產出影片 ---------------------------------------------------------
//
// The default of ②: one press, no further question. The text goes to Higgsfield as it is
// (`/studio/start`), its breakdown is waited for (`watchStudio` — the same 3 s poll and 60-minute
// cap as 進階), applied (`/studio/apply` with the confirm this press stands for), and the clips of
// its episodes are generated and waited for (`/studio/render`), then played and linked here.
// Nothing is cut into scenes here and no scene plan is asked of anyone: the breakdown is
// Higgsfield's, and the prompts are written by the server from its episodes and characters.

/** The project whose clips the panel is following, kept in `chrome.storage.local` so a panel that is reopened shows them again: its id and its server. */
const ONE_CLICK_KEY = "oneClickRender";

const press = {
  /** Bumped by every press and every look at a kept render, so a wait left over from the one before lets go. */
  run: 0,
  /** The rows of #oneClickClips, in order: each with what it last showed, so a clip that is playing is not rebuilt under the viewer. */
  rows: [],
  /** The address of the merged film that is on the page (brief 030) — a `blob:` of the panel's own — or `""`. */
  merged: "",
  /** Brief 031. Whose clips the rows are — `{ base, projectId }` — so a failed one can be sent again; `undefined` when none are followed. */
  following: undefined,
  /** Brief 031. The render the rows last showed. */
  render: undefined,
  /** Brief 031. The run (`run`) whose clips are being asked about right now, or 0: a retry that is taken starts a wait of its own only when none is. */
  watching: 0,
};

/**
 * Brief 031 — what the row of a failed clip holds besides its line: the prompt it was sent with,
 * in a text field (set as its value: a text, whatever is in it), 修改後重試這一集, and the note that
 * a retry costs credits. Pressing sends that one clip again (`retryClip`); nothing else of the
 * panel waits for it.
 */
function retryParts(clip) {
  const field = document.createElement("textarea");
  field.spellcheck = false;
  field.value = clip.prompt;
  if (clip.promptMax > 0) {
    field.maxLength = clip.promptMax;
  }
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = RETRY_BUTTON;
  const note = document.createElement("div");
  note.className = "note";
  note.textContent = RETRY_NOTE;
  const said = document.createElement("div");
  const box = document.createElement("div");
  box.className = "retry";
  box.append(field, button, note, said);
  button.addEventListener("click", () => void retryClip(clip, { field, button, said }));
  return box;
}

/** What a clip's row holds: how it stands — and, for one that is done, a player and a link. Only a plain https address is ever put on the page. */
function clipParts(clip) {
  const line = document.createElement("div");
  line.textContent = describeClip(clip);
  if (canRetry(clip)) {
    return [line, retryParts(clip)];
  }
  if (clip.status !== "succeeded" || !isStudioUrl(clip.url)) {
    return [line];
  }
  const player = document.createElement("video");
  player.controls = true;
  player.preload = "none";
  player.src = clip.url;
  const link = document.createElement("a");
  link.href = clip.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.download = "";
  link.textContent = "下載／在新分頁開啟";
  return [line, player, link];
}

/** Show `render`'s clips in #oneClickClips. A row is touched only when its clip changed; `undefined` empties the list. */
function showClips(render) {
  const box = $("oneClickClips");
  const clips = render?.clips ?? [];
  press.render = render;
  if (clips.length < press.rows.length) {
    press.rows = [];
    box.replaceChildren();
  }
  clips.forEach((clip, at) => {
    // (The prompt of a failed clip is not in it: what the owner is typing into the row is not replaced by a look at the clips.)
    const now = JSON.stringify([clip.status, clip.url, clip.error, clip.episode, clip.title, clip.edited === true, canRetry(clip)]);
    let row = press.rows[at];
    if (!row) {
      row = { element: document.createElement("div"), shown: "" };
      row.element.className = "clip";
      press.rows.push(row);
      box.append(row.element);
    }
    if (row.shown !== now) {
      row.shown = now;
      row.element.replaceChildren(...clipParts(clip));
    }
  });
  box.hidden = clips.length === 0;
}

// Brief 030 — one film of the clips. When a press has ended with two clips or more, the server is
// asked once to download them and put them together in episode order (ffmpeg, on its machine);
// the film is then read whole from the server and shown first: one player, one link. The clips'
// own rows stay, folded under it. A film is only ever shown from bytes the panel holds; when it
// cannot be made the line says why, and the rows stay as they were.

/** Take the merged film off the page and let go of its bytes. */
function clearMerged() {
  const box = $("oneClickMerged");
  box.replaceChildren();
  box.hidden = true;
  if (press.merged !== "") {
    URL.revokeObjectURL(press.merged);
    press.merged = "";
  }
}

/** Show the merged film — a player and 下載合併影片, both on the bytes the panel read — and fold the clips' rows away under it: there, one click away. */
function showMerged(film, projectId) {
  clearMerged();
  press.merged = URL.createObjectURL(film);
  const player = document.createElement("video");
  player.controls = true;
  player.src = press.merged;
  const link = document.createElement("a");
  link.href = press.merged;
  link.download = stitchedFileName(projectId);
  link.textContent = STITCH_LINK;
  const box = $("oneClickMerged");
  box.replaceChildren(player, link);
  box.hidden = false;
  const fold = document.createElement("details");
  // Brief 031: a failed clip that can be corrected is not folded out of sight.
  fold.open = (press.render?.clips ?? []).some((clip) => canRetry(clip));
  const label = document.createElement("summary");
  label.textContent = describeClipFold(press.rows.length);
  fold.append(label, ...press.rows.map((row) => row.element));
  $("oneClickClips").replaceChildren(fold);
}

/**
 * The clips of `render` have ended and `line` says so: with two or more that succeeded, ask the
 * server — once for this look at them (`run`) — to merge them, and show the film. `line` stays
 * on screen throughout; what comes of the merge is said under it. A press that took over
 * meanwhile is left alone. Nothing here starts a clip: the two requests download and read.
 */
async function mergeClips(base, projectId, render, run, line) {
  if (line === "" || !shouldStitch(render)) {
    return;
  }
  const out = $("oneClickStatus");
  show(out, `${line}\n${STITCH_WORKING}`);
  try {
    const target = { projectId, breakdownId: render.breakdownId };
    const stitched = await studioStitch(base, target);
    if (run !== press.run) {
      return;
    }
    const film = await studioStitchedVideo(base, target);
    if (run !== press.run) {
      return;
    }
    showMerged(film, projectId);
    show(out, `${line}\n${describeStitchDone({ clips: stitched.clips, bytes: film.size })}`);
  } catch (err) {
    if (run === press.run) {
      show(out, `${line}\n${describeStitchFailure(err)}`);
    }
  }
}

// Brief 031 — a failed clip, sent again. The row of a clip that failed holds its prompt; the owner
// corrects it and presses 修改後重試這一集. That one clip goes to Higgsfield again (one request, one
// press — it costs credits); only its row waits. Once Higgsfield has taken it, the clip is asked
// about like any other until it has ended. When it succeeded, the film that was merged before is
// without it: it is taken off the page, and 重新合併 asks for the merge of brief 030 again.

/**
 * 修改後重試這一集, pressed in the row of `clip`: send that clip again with what the field holds.
 * While the server is asked, the field and the button of this row — and nothing else — wait, and
 * the row says so. A refusal is said in the row, with the prompt still there to correct. When the
 * server answered, the rows show what it said: the clip queued again, or failed with the new reason.
 */
async function retryClip(clip, { field, button, said }) {
  const target = press.following;
  const breakdownId = press.render?.breakdownId;
  if (!target || button.disabled) {
    return;
  }
  const problem = retryPromptProblem(field.value, clip.promptMax);
  if (problem !== "") {
    show(said, problem, true);
    return;
  }
  const run = press.run;
  field.disabled = true;
  button.disabled = true;
  show(said, RETRY_SENDING);
  let render;
  try {
    render = await studioRetry(target.base, { projectId: target.projectId, breakdownId, index: clip.index, prompt: field.value });
  } catch (err) {
    field.disabled = false;
    button.disabled = false;
    show(said, describeRetryFailure(err), true);
    return;
  }
  if (run !== press.run) {
    return;
  }
  // The row is built anew from the answer, whatever it showed: a clip refused with the same words as before is still a new answer.
  const row = press.rows[render.clips.findIndex((entry) => entry.index === clip.index)];
  if (row) {
    row.shown = "";
  }
  const before = finishedClipsKey(press.render);
  showClips(render);
  if (press.watching !== run && render.status === "running") {
    void followRetry(target, render, run, before);
  }
}

/**
 * The clips that were sent again, asked about until each has ended (`watchRender`: a read every
 * 3 s). Then the line says how they stand; and when the clips that succeeded are no longer the
 * ones of `before`, the film merged of those is not their film: `showRemerge`.
 */
async function followRetry(target, first, run, before) {
  const out = $("oneClickStatus");
  let render;
  try {
    render = await watchRender(target.base, target.projectId, first, run, () => {});
  } catch (err) {
    if (run === press.run) {
      show(out, describeOneClickFailure("generate", message(err)), true);
    }
    return;
  }
  if (render === undefined) {
    return;
  }
  if (render.status === "running") {
    showOneClickEnd(render, 0); // the 60 minutes of every wait are over: said as a press says it — still being made, not done and not failed
    return;
  }
  const line = describeRetryEnd(render);
  show(out, line);
  if (finishedClipsKey(render) !== before) {
    showRemerge(target, render, run, line);
  }
}

/**
 * A clip that was sent again has succeeded: the film on the page, if there is one, is without it.
 * It is taken off — its bytes let go — the rows come out of their fold, and where the film was it
 * says 已修改，請重新合併, with 重新合併: the merge of brief 030, asked for again by `mergeClips`
 * (a download and a cut on the server; nothing is made or bought). With fewer than two clips
 * that succeeded there is nothing to merge, and nothing is offered.
 */
function showRemerge(target, render, run, line) {
  clearMerged();
  $("oneClickClips").replaceChildren(...press.rows.map((row) => row.element));
  if (!shouldStitch(render)) {
    return;
  }
  const said = document.createElement("div");
  said.textContent = RETRY_STALE;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = RETRY_REMERGE;
  const note = document.createElement("div");
  note.className = "note";
  note.textContent = RETRY_STALE_NOTE;
  button.addEventListener("click", async () => {
    if (button.disabled || run !== press.run) {
      return;
    }
    button.disabled = true;
    await mergeClips(target.base, target.projectId, render, run, line);
    button.disabled = false; // still there only when the merge could not be made: it can be asked for again
  });
  const box = $("oneClickMerged");
  box.replaceChildren(said, button, note);
  box.hidden = false;
}

/**
 * Ask the server how the clips stand every 3 s until each has ended — or for 60 minutes. Shows
 * them as they change and tells `report` each time. Resolves to the last answer; to `undefined`
 * when another press took over meanwhile. Rejects when the server no longer holds the clips, the
 * login is gone, or it cannot be asked several times in a row.
 */
async function watchRender(base, projectId, first, run, report) {
  const began = Date.now();
  let render = first;
  let errors = 0;
  press.watching = run;
  try {
    for (;;) {
      showClips(render);
      report(render);
      if (render.status !== "running" || Date.now() - began >= STUDIO_WAIT_MS) {
        return render;
      }
      await sleep(STUDIO_POLL_MS);
      if (run !== press.run) {
        return undefined;
      }
      try {
        render = await studioRenderStatus(base, projectId);
        errors = 0;
      } catch (err) {
        if (run !== press.run) {
          return undefined;
        }
        if (err?.status === 404) {
          storeRemove(ONE_CLICK_KEY);
          throw new Error(ONE_CLICK_GONE);
        }
        errors += 1;
        if (err?.status === 401 || errors > MAX_POLL_ERRORS) {
          throw err;
        }
      }
      if (run !== press.run) {
        return undefined;
      }
    }
  } finally {
    // Brief 031: this wait is over — a retry taken from here on starts one of its own. (A wait of a later run is not this one's to end.)
    if (press.watching === run) {
      press.watching = 0;
    }
  }
}

/**
 * The last line of a press, once the clips have ended — or the wait for them has: done, nothing came of it, or still being made.
 * Returns the line of a press that is done — what a merge of its clips is said under (brief 030) — and `""` otherwise.
 */
function showOneClickEnd(render, seconds, notes = []) {
  const out = $("oneClickStatus");
  if (render.status === "running") {
    show(out, `4/5 generating：已經等了 ${Math.round(STUDIO_WAIT_MS / 60000)} 分鐘，面板停止自動檢查（${describeClipCounts(render)}）。影片還在 Higgsfield 製作：重新開啟這個面板會再檢查一次。`, true);
    return "";
  }
  // Brief 031: a clip that failed and can be corrected is said to be so, where the press ends.
  const hint = render.clips.some((clip) => canRetry(clip)) ? `\n${RETRY_HINT}` : "";
  if (render.status === "failed") {
    show(out, `${describeOneClickFailure("generate", `沒有一支影片成功（${describeClipCounts(render)}）。原因列在下面每一支的後面`)}${hint}`, true);
    return "";
  }
  // `notes` (brief 029): what this press did not do again — an apply, the clips — said first, so "done" is not read as "made again".
  const line = `${describeOneClickStage("done", seconds, [...notes, describeOneClickResult(render)].join("；"))}${hint}`;
  show(out, line);
  return line;
}

/**
 * Brief 029 — a press on a loaded project, in place of stages 1 and 2: one look at how the
 * project's breakdown stands, and the id of the breakdown to render. A read; a server that has
 * restarted is asked once to take the same project back, with its folder (`/studio/adopt`, a read
 * at Higgsfield too). Rejects — saying that no project was made and no text sent, and where in
 * 進階 to go — when the project is another server's, cannot be taken back, or its breakdown is not
 * ready. It never falls back to the text of ①.
 */
async function loadedBreakdown(base) {
  const { projectId } = studio;
  if (studio.base !== base) {
    throw new Error(describeLoadedElsewhere(studio.base));
  }
  // From here on this look is the one that counts: a poll of 進階 left over from before lets go.
  studio.run += 1;
  let breakdown;
  try {
    breakdown = await studioStatus(base, projectId);
  } catch (err) {
    if (err?.status !== 404) {
      throw err;
    }
    let back;
    try {
      back = await studioAdopt(base, { projectId, studioUrl: studio.studioUrl, defaultFolderId: studio.defaultFolderId });
    } catch (adoptErr) {
      studio.held = false;
      studio.breakdown = undefined;
      studio.preview = "";
      updateStudio();
      throw new Error(describeLoadedGone(message(adoptErr)));
    }
    studio.breakdownId = back.breakdownId;
    saveStudio();
    breakdown = await studioStatus(base, projectId);
  }
  studio.held = true;
  studio.breakdown = breakdown;
  if (breakdown.breakdownId !== "" && breakdown.breakdownId !== studio.breakdownId) {
    studio.breakdownId = breakdown.breakdownId;
    saveStudio();
  }
  updateStudio();
  const problem = describeLoadedProblem(breakdown, studio.breakdownId);
  if (problem !== "") {
    if (studioPhase(breakdown.status) === "working") {
      followStudio(); // 進階 goes on showing how it stands
    }
    throw new Error(problem);
  }
  return studio.breakdownId;
}

/**
 * 一鍵產出影片: the whole chain for the text of ①, in five stages — and where it stops, it says
 * in which. One press at a time: the button, and the buttons of 進階, wait until it has ended.
 * The press is the approval to apply the breakdown and to generate: the confirmed apply goes
 * out once, after the breakdown is ready, and is never sent again for the same press.
 *
 * Brief 029 — while a project is loaded (`studio.loaded`: picked in 其他專案…), the press renders
 * that project instead: nothing is handed over — the text of ① is not even read — no project is
 * made, and the chain starts at the apply, once the project's breakdown was seen ready. Whether
 * anything is applied or generated a second time is the server's to decide, and it says so
 * (`already`, `resumed`). A loaded project that cannot be rendered is reported; the press never
 * falls back to making a new one from the text.
 */
async function oneClickVideo() {
  if (studio.busy) {
    return;
  }
  const out = $("oneClickStatus");
  const loaded = studio.loaded && studio.projectId !== "";
  const text = loaded ? "" : $("mainText").value;
  const problem = loaded ? "" : studioTextProblem(text);
  if (problem !== "") {
    show(out, `錯誤：${problem}`, true);
    return;
  }
  studio.busy = true;
  updateStudio();
  const started = Date.now();
  const seconds = () => (Date.now() - started) / 1000;
  let stage = loaded ? "load" : "create";
  try {
    const base = serverUrl();
    let account;
    try {
      account = await authStatus(base);
    } catch (err) {
      throw new Error(accountProblem(err));
    }
    if (account.authenticated !== true) {
      show(out, "");
      showSettings("accountLogin", ONE_CLICK_NEEDS_LOGIN);
      return;
    }
    // A new press: the clips of the one before are no longer what is being followed.
    press.run += 1;
    const run = press.run;
    storeRemove(ONE_CLICK_KEY);
    showClips(undefined);
    clearMerged();
    press.following = undefined;

    let projectId;
    let breakdownId;
    if (loaded) {
      // 1 使用已載入的專案 (brief 029): no hand-over, no new project — one look at its breakdown, then on to the apply.
      show(out, describeOneClickStage("load", seconds(), studio.name));
      ({ projectId } = studio);
      breakdownId = await loadedBreakdown(base);
      if (studio.projectId !== projectId || run !== press.run) {
        return;
      }
    } else {
      // 1 建立專案: the whole text, posted once.
      show(out, describeOneClickStage("create", seconds()));
      const project = await studioStart(base, text);
      studio.run += 1;
      studio.projectId = project.projectId;
      studio.base = base;
      studio.breakdownId = project.breakdownId;
      studio.studioUrl = project.studioUrl;
      studio.held = true;
      studio.breakdown = undefined;
      studio.preview = "";
      notLoaded();
      show($("applyStatus"), "");
      saveStudio();
      updateStudio();
      ({ projectId } = project);

      // 2 Higgsfield analyzing: the poll of 進階, to ready or failed.
      stage = "analyze";
      show(out, describeOneClickStage("analyze", seconds()));
      await watchStudio((breakdown) => show(out, describeOneClickStage("analyze", seconds(), breakdown.status)));
      if (studio.projectId !== projectId || run !== press.run) {
        return;
      }
      if (!studio.held) {
        throw new Error(STUDIO_GONE);
      }
      const phase = studio.breakdown === undefined ? "working" : studioPhase(studio.breakdown.status);
      if (phase === "failed") {
        throw new Error(`Higgsfield 的分鏡失敗了：${studio.breakdown.error || "Higgsfield 沒有說明原因"}。可以修改文字後再按一次（會建立新的專案）`);
      }
      if (phase !== "ready") {
        throw new Error(`Higgsfield 等了 ${Math.round(STUDIO_WAIT_MS / 60000)} 分鐘還沒有整理完，面板已停止等待。專案還在 Higgsfield：可以到「進階」重新開啟面板後按「重新分析」，或再按一次重新開始`);
      }
      ({ breakdownId } = studio);
    }

    // 3 套用: this press is the approval. The server reads what applying would create first, applies once,
    // and checks Higgsfield's state itself when the outcome is unknown — the panel never sends it twice.
    stage = "apply";
    show(out, describeOneClickStage("apply", seconds()));
    const applied = await studioApply(base, { projectId, breakdownId, confirm: true });
    if (!applied.applied) {
      throw new Error("server 沒有回報已套用，沒有產出影片");
    }
    // Brief 029: what the server says this press did not do a second time. Kept in the lines that follow —
    // a line of its own would be replaced before it could be read.
    const notes = applied.already ? [ONE_CLICK_ALREADY_APPLIED] : [];
    if (applied.studioUrl !== "" && applied.studioUrl !== studio.studioUrl) {
      studio.studioUrl = applied.studioUrl;
      saveStudio();
      updateStudio();
    }

    // 4 generating: the clips are started once, then asked about until each has ended.
    stage = "generate";
    show(out, describeOneClickStage("generate", seconds(), notes.join("；")));
    const first = await studioRender(base, { projectId, breakdownId });
    storeSet(ONE_CLICK_KEY, { projectId, base });
    press.following = { base, projectId };
    if (first.resumed === true) {
      // Clips the server already held for this breakdown: it started none.
      notes.push(ONE_CLICK_RESUMED);
    }
    const render = await watchRender(base, projectId, first, run, (now) => {
      if (now.status === "running") {
        show(out, describeOneClickStage("generate", seconds(), [...notes, describeClipCounts(now)].join("；")));
      }
    });
    if (render === undefined) {
      return;
    }
    // 5 完成 — and, of two clips or more, one film (brief 030): asked for once, after the clips have ended.
    await mergeClips(base, projectId, render, run, showOneClickEnd(render, seconds(), notes));
  } catch (err) {
    show(out, describeOneClickFailure(stage, message(err)), true);
  } finally {
    studio.busy = false;
    updateStudio();
  }
}

/**
 * The panel reopened while clips were being followed: look at them again. A read only — nothing
 * is handed over, applied or generated by opening the panel, whatever stage the press before was in.
 */
async function resumeOneClick(kept) {
  if (!kept || typeof kept.projectId !== "string" || kept.projectId === "" || typeof kept.base !== "string") {
    return;
  }
  press.run += 1;
  const run = press.run;
  const out = $("oneClickStatus");
  const started = Date.now();
  const seconds = () => (Date.now() - started) / 1000;
  try {
    let first;
    try {
      first = await studioRenderStatus(kept.base, kept.projectId);
    } catch (err) {
      if (err?.status !== 404) {
        throw err;
      }
      storeRemove(ONE_CLICK_KEY);
      throw new Error(ONE_CLICK_GONE);
    }
    if (run !== press.run) {
      return;
    }
    press.following = { base: kept.base, projectId: kept.projectId };
    const render = await watchRender(kept.base, kept.projectId, first, run, (now) => {
      if (now.status === "running") {
        show(out, describeOneClickStage("generate", seconds(), describeClipCounts(now)));
      }
    });
    if (render !== undefined) {
      // Brief 030: the film is asked for again — the server answers with the one it holds, or makes it; no clip is started by that.
      await mergeClips(kept.base, kept.projectId, render, run, showOneClickEnd(render, seconds()));
    }
  } catch (err) {
    if (run === press.run) {
      show(out, describeOneClickFailure("generate", message(err)), true);
    }
  }
}

/** Everything in the main view of the Studio panel that follows the settings or the text. */
function refreshStudioMain() {
  updateServerNote();
  textChanged();
  updateStudio();
}

/**
 * app.html as it ships (brief 027): wire ①, the one button of ② and the two settings, bring back
 * the text and the last project, and look at how that project's breakdown stands.
 */
async function startStudio() {
  for (const key of STUDIO_FIELDS) {
    const input = $(key);
    // A long text is not written to storage on every keystroke.
    const save = input.tagName === "TEXTAREA" ? () => saveSoon(key, () => saveField(key)) : () => saveField(key);
    input.addEventListener("input", save);
    input.addEventListener("change", save);
  }
  // Closing the page must not lose the last few keystrokes.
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
  $("serverUrl").addEventListener("change", refreshAccount);
  $("accountLogin").addEventListener("click", loginAccount);
  $("accountLogout").addEventListener("click", logoutAccount);

  followPageTab();
  $("mainText").addEventListener("input", textChanged);
  $("grabFull").addEventListener("click", () => grab($("grabFull"), FULL_GRAB_CHARS));
  $("grab").addEventListener("click", () => grab($("grab"), SINGLE_CHARS));

  // Not waited for: the press runs for minutes, and says what comes of it in its own line.
  $("oneClick").addEventListener("click", () => void oneClickVideo());
  $("makeVideo").addEventListener("click", () => studioOp(handToStudio));
  $("switchProject").addEventListener("click", () => studioOp(listStudioProjects));
  $("loadProject").addEventListener("click", () => studioOp(loadPickedProject));
  $("unloadProject").addEventListener("click", () => studioOp(unloadStudioProject));
  $("openStudio").addEventListener("click", openStudio);
  $("applyStudio").addEventListener("click", () => studioOp(previewStudioApply));
  $("restartBreakdown").addEventListener("click", () => studioOp(restartStudioBreakdown));
  $("confirmApply").addEventListener("click", () => studioOp(confirmStudioApply));

  let saved = {};
  try {
    saved = await chrome.storage.local.get([...STUDIO_FIELDS, STUDIO_KEY, ONE_CLICK_KEY]);
  } catch {
    // Nothing saved yet, or storage is unavailable: the defaults stand.
  }
  for (const key of STUDIO_FIELDS) {
    if (typeof saved[key] === "string" && saved[key] !== "") {
      $(key).value = saved[key];
    }
  }
  // What a removed feature left in storage goes with it, as it did on the panel of before — and
  // with it the API credential, which this panel neither uses nor has a field to show or clear.
  chrome.storage.local.remove(STUDIO_RETIRED_KEYS).catch(() => {});
  restoreStudio(saved[STUDIO_KEY]);
  refreshStudioMain();
  checkHealth();
  if (studio.projectId !== "") {
    show($("studioStatus"), "讀取上次交給 Higgsfield Studio 的專案…");
    followStudio();
  }
  resumeOneClick(saved[ONE_CLICK_KEY]);
  // `app.html#settings` — the launcher's ⚙, and Chrome's own options entry — opens on the settings.
  if (globalThis.location?.hash === "#settings") {
    showSettings();
  }
}

/**
 * popup.html: the launcher (no longer what the toolbar icon opens — brief 022). It says whether
 * the server answers and whether it holds a login, and opens app.html in a tab — on the two
 * cards, or (⚙) on the settings. It also notes which tab it was opened on: what app.html, in a
 * tab of its own, falls back to when it grabs text.
 */
async function startLauncher() {
  $("openApp").addEventListener("click", () => openTab(chrome.runtime.getURL("app.html")));
  $("openSettings").addEventListener("click", () => openTab(chrome.runtime.getURL("app.html#settings")));
  // No tab to note: app.html says what to do when it is asked to grab.
  const tab = await findPageTab();
  if (typeof tab?.id === "number") {
    storeSet(SOURCE_TAB_KEY, tab.id);
  }
  let base = DEFAULT_SERVER_URL;
  try {
    const saved = await chrome.storage.local.get(["serverUrl"]);
    base = usableSettings(saved).serverUrl?.trim() || DEFAULT_SERVER_URL;
  } catch {
    // Nothing saved yet, or storage is unavailable: the default server.
  }
  const problem = await healthProblem(base);
  show($("launcherHealth"), problem === "" ? "連線正常" : `連不上 server（${base}）— ${problem}`, problem !== "");
  try {
    show($("launcherAccount"), `Higgsfield 帳號：${describeAccount(await authStatus(base))}`);
  } catch (err) {
    show($("launcherAccount"), accountProblem(err), true);
  }
}

await (LAUNCHER ? startLauncher() : STUDIO ? startStudio() : startApp());
