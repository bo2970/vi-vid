// Popup wiring: DOM and chrome.* only. The logic lives in api.js and grab.js.
import {
  DEFAULT_PROVIDER,
  DEFAULT_SERVER_URL,
  MODELS,
  buildGenerateBody,
  generate,
  health,
  pollUntilDone,
  videoUrl,
} from "./api.js";
import { grabPageText } from "./grab.js";

const POLL_MS = 3000;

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
    const saved = await chrome.storage.local.get(["serverUrl", "apiKey"]);
    if (typeof saved.serverUrl === "string" && saved.serverUrl !== "") {
      $("serverUrl").value = saved.serverUrl;
    }
    if (typeof saved.apiKey === "string") {
      $("apiKey").value = saved.apiKey;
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

async function grab() {
  const button = $("grab");
  button.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id === undefined) {
      throw new Error("找不到目前的分頁");
    }
    const results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: grabPageText });
    const grabbed = results?.[0]?.result;
    if (typeof grabbed !== "string" || grabbed === "") {
      throw new Error("這個頁面沒有抓到文字");
    }
    $("prompt").value = grabbed;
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
    prompt: $("prompt").value,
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

persist($("serverUrl"), "serverUrl");
persist($("apiKey"), "apiKey");
restore();
