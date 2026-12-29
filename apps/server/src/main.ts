import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

import type { ComfyOptions, ComfyWorkflow } from "../../../packages/providers/src/index.ts";
import { OLLAMA_DEFAULT_URL, createLlmUnloader } from "./llm.ts";
import type { LlmUnloader } from "./llm.ts";
import { ModelLoader } from "./model-loader.ts";
import { createServer } from "./server.ts";
import type { ServerOptions } from "./server.ts";

const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 8787);

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error("PORT must be an integer between 0 and 65535");
  process.exit(1);
}

/**
 * The local `comfy` provider, from the environment — all optional:
 * `COMFY_BASE_URL` (ComfyUI's address, default `http://127.0.0.1:8188`),
 * `COMFY_MIN_FREE_GB` (free memory a clip needs before it is started, default 32; `0` = no guard),
 * `COMFY_WORKFLOW_FILE` (a workflow exported from ComfyUI in API format, instead of the built-in one).
 */
function comfyOptions(): ComfyOptions {
  const options: ComfyOptions = {};
  if (process.env.COMFY_BASE_URL) {
    options.baseUrl = process.env.COMFY_BASE_URL;
  }
  if (process.env.COMFY_MIN_FREE_GB) {
    const gib = Number(process.env.COMFY_MIN_FREE_GB);
    if (!Number.isFinite(gib) || gib < 0) {
      throw new Error("COMFY_MIN_FREE_GB must be a number of GiB, 0 or more");
    }
    options.minFreeBytes = gib * 1024 ** 3;
  }
  if (process.env.COMFY_WORKFLOW_FILE) {
    const file = process.env.COMFY_WORKFLOW_FILE;
    try {
      options.workflow = JSON.parse(readFileSync(file, "utf8")) as ComfyWorkflow;
    } catch (err) {
      throw new Error(`COMFY_WORKFLOW_FILE: cannot read ${file} as JSON (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return options;
}

/**
 * The hook that gets the local LLM out of memory before local video generation — always on,
 * unless it is switched off by name:
 * `LLM_UNLOAD_URL` — the LLM server to unload. Default: wherever the last keyless `/split` went,
 *   else `http://127.0.0.1:11434` (Ollama). `off` disables the hook: only for a machine that
 *   runs no local LLM at all — with one loaded, local generation can freeze a unified-memory box.
 * `LLM_UNLOAD_KIND` — `ollama` (default: `/api/ps` + `keep_alive: 0`), or `post`: one POST to
 *   `LLM_UNLOAD_URL` (then required) with `LLM_UNLOAD_BODY` (JSON, default `{}`) — for
 *   llama.cpp's router mode, or a script of your own.
 */
function llmUnloader(): LlmUnloader | undefined {
  const url = process.env.LLM_UNLOAD_URL?.trim();
  if (url?.toLowerCase() === "off") {
    return undefined;
  }
  const kind = process.env.LLM_UNLOAD_KIND?.trim() || "ollama";
  if (kind !== "ollama" && kind !== "post") {
    throw new Error('LLM_UNLOAD_KIND must be "ollama" or "post"');
  }
  let body: unknown;
  if (process.env.LLM_UNLOAD_BODY) {
    try {
      body = JSON.parse(process.env.LLM_UNLOAD_BODY);
    } catch {
      throw new Error("LLM_UNLOAD_BODY must be JSON");
    }
  }
  return createLlmUnloader({ kind, url: url || undefined, body });
}

/** `COMFY_MODELS_DIR` — ComfyUI's `models/` directory; with it, `/models/download` can fetch weights by Hugging Face link. */
function modelLoader(): ModelLoader | undefined {
  const dir = process.env.COMFY_MODELS_DIR?.trim();
  if (!dir) {
    return undefined;
  }
  if (!isAbsolute(dir)) {
    // `~` is not expanded in an environment variable: a relative path would follow the working directory around.
    throw new Error(`COMFY_MODELS_DIR must be an absolute path to ComfyUI's models directory (got: ${dir})`);
  }
  return new ModelLoader({ modelsDir: dir });
}

/**
 * `LLM_TIMEOUT_SEC` — how long a `/split` waits for the LLM. Default: 120 s, and 600 s for an
 * LLM on this machine. More than 300 s only takes effect for a plain-http LLM on this machine
 * (`llmFetch`): any other goes through `fetch`, which gives up after 300 s without headers.
 */
function llmTimeoutMs(): number | undefined {
  if (!process.env.LLM_TIMEOUT_SEC) {
    return undefined;
  }
  const seconds = Number(process.env.LLM_TIMEOUT_SEC);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error("LLM_TIMEOUT_SEC must be a positive number of seconds");
  }
  return seconds * 1000;
}

let server: ReturnType<typeof createServer>;
let options: ServerOptions;
try {
  options = {
    comfy: comfyOptions(),
    // The Higgsfield API provider (Wan 3.0): always on, nothing to configure — the credential comes with each request.
    higgsfield: {},
    llmUnload: llmUnloader(),
    models: modelLoader(),
    llmTimeoutMs: llmTimeoutMs(),
  };
  server = createServer(options);
} catch (err) {
  // A bad COMFY_* or LLM_* value, or a workflow file the adapter cannot drive: say which, and do not start.
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

server.on("error", (err: Error & { code?: string }) => {
  if (err.code === "EADDRINUSE") {
    console.error(`port ${port} on ${host} is already in use — stop the other process or set PORT to a free port`);
  } else {
    console.error(`server error: ${err.message}`);
  }
  process.exit(1);
});

server.listen(port, host, () => {
  const shownHost = host.includes(":") ? `[${host}]` : host;
  console.log(`listening on http://${shownHost}:${port}`);
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
    console.log("reachable from other machines: there is no login — anyone who can reach this port can use it. Keep it on a network you trust.");
  }
  console.log(
    options.llmUnload
      ? `local generation: the local LLM (${process.env.LLM_UNLOAD_URL?.trim() || `the last local /split's server, else ${OLLAMA_DEFAULT_URL}`}) is unloaded before each local clip or batch`
      : "local generation: LLM_UNLOAD_URL=off — the local LLM is NOT unloaded before generating; with one loaded, a unified-memory machine can freeze",
  );
  console.log(
    options.models
      ? `model downloads: into ${options.models.modelsDir}`
      : "model downloads: off (set COMFY_MODELS_DIR to ComfyUI's models directory to load models by Hugging Face link)",
  );
});
