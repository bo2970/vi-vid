import { readFileSync } from "node:fs";

import type { ComfyOptions, ComfyWorkflow } from "../../../packages/providers/src/index.ts";
import { createServer } from "./server.ts";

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

let server: ReturnType<typeof createServer>;
try {
  server = createServer({ comfy: comfyOptions() });
} catch (err) {
  // A bad COMFY_* value, or a workflow file the adapter cannot drive: say which, and do not start.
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
});
