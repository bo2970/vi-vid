/**
 * Model bootstrap by Hugging Face link (brief 014): the user pastes a model URL, the server
 * checks it against a short whitelist of supported families and downloads that family's weight
 * files into ComfyUI's models directory — with progress, an ETA and a way to stop.
 *
 * What the pasted link does and does not do: it **selects a family**. Every URL that is
 * fetched is built from the whitelist below, never from the link, and every file lands at a
 * path the whitelist names, inside the configured directory. So a link can ask for something
 * unsupported, but it cannot make this server fetch or write anything else.
 *
 * No key anywhere: the whitelisted repositories are public. Nothing is downloaded twice — a
 * file that is already there is left alone, and an interrupted one is picked up where it stopped.
 */
import { mkdir, open, rename, rm, stat, statfs } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { COMFY_MODEL } from "../../../packages/providers/src/index.ts";

/** One weight file of a family: where it comes from and where ComfyUI expects it. */
export interface ModelFile {
  /** The Hugging Face repository that holds it — the one it is downloaded from. */
  repo: string;
  /** Other names of that repository (an earlier spelling): accepted in a link to this file, never fetched from. */
  aliases?: readonly string[];
  /** Its path inside that repository (on `main`). */
  path: string;
  /** Where it goes, relative to ComfyUI's `models/` directory. */
  dest: string;
  /**
   * Its size in bytes — what the estimate and the free-disk check go by before the download
   * has answered. Never derived from the repository's file list: these repositories hold many
   * other models, and summing them overstates the download several times over.
   */
  bytes: number;
}

/** A model the local provider can run, and the files it needs. */
export interface ModelFamily {
  /** The model id the `comfy` provider accepts — what becomes selectable once the files are there. */
  id: string;
  label: string;
  /** Repository ids a pasted link may name to mean this family (compared without regard to case). */
  repos: readonly string[];
  files: readonly ModelFile[];
}

/**
 * THE WHITELIST. One family for now: Wan2.2 TI2V-5B fp16 with the fp8 text encoder — the three
 * files of ComfyUI's official `video_wan2_2_5B_ti2v` template, where that template looks for them.
 *
 * Paths and byte sizes were read from the public Hugging Face file listings on 2026-12-16.
 * NOT DOWNLOADED, NOT RUN: no file was fetched while building this. The two `Comfy-Org`
 * repositories were renamed at some point (`Wan_2.2_ComfyUI_Repackaged` → `Wan-2.2`,
 * `Wan_2.1_ComfyUI_repackaged` → `Wan-2.1`); both spellings are accepted in a pasted link.
 *
 * Adding a family is adding an entry here — and a workflow the `comfy` adapter can drive.
 */
export const MODEL_FAMILIES: readonly ModelFamily[] = [
  {
    id: COMFY_MODEL,
    label: "Wan2.2 TI2V-5B (fp16, fp8 text encoder)",
    repos: ["Wan-AI/Wan2.2-TI2V-5B", "Comfy-Org/Wan-2.2", "Comfy-Org/Wan_2.2_ComfyUI_Repackaged"],
    files: [
      {
        repo: "Comfy-Org/Wan-2.2",
        aliases: ["Comfy-Org/Wan_2.2_ComfyUI_Repackaged"],
        path: "split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors",
        dest: "diffusion_models/wan2.2_ti2v_5B_fp16.safetensors",
        bytes: 9_999_658_848,
      },
      {
        repo: "Comfy-Org/Wan-2.2",
        aliases: ["Comfy-Org/Wan_2.2_ComfyUI_Repackaged"],
        path: "split_files/vae/wan2.2_vae.safetensors",
        dest: "vae/wan2.2_vae.safetensors",
        bytes: 1_409_400_960,
      },
      {
        // The text encoder is shared with Wan 2.1 and lives in that repository — which is why the
        // repository itself is not in `repos`: a link to it alone does not mean this family.
        repo: "Comfy-Org/Wan-2.1",
        aliases: ["Comfy-Org/Wan_2.1_ComfyUI_repackaged"],
        path: "split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
        dest: "text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
        bytes: 6_735_906_897,
      },
    ],
  },
];

export const HF_ENDPOINT = "https://huggingface.co";
/** Free disk space asked for beyond the bytes still to come. */
const DISK_MARGIN_BYTES = 1024 ** 3;
const PART_SUFFIX = ".part";

/** A refusal with the HTTP status the server answers it with. The message is safe to show. */
export class ModelLoaderError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ModelLoaderError";
    this.status = status;
  }
}

// ---- The link ---------------------------------------------------------------------------------

/** What a pasted link names: a repository, and a file in it when the link points at one. */
export interface HfLink {
  /** `owner/name`, as written. */
  repo: string;
  /** The file a `/blob/…` or `/resolve/…` link points at; `undefined` for the repository or a folder. */
  file?: string;
}

const HF_HOSTS = ["huggingface.co", "www.huggingface.co", "hf.co"];
/** First path segments that are sections of the site, not model owners. */
const NOT_MODEL_OWNERS = ["datasets", "spaces", "models", "api", "docs", "blog", "collections", "organizations", "settings", "join", "login"];
/** One half of a repository id, by Hugging Face's own rules: letters, digits, `-`, `_`, `.`; at most 96 characters. */
const REPO_PART = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$/;

/**
 * Read a pasted Hugging Face model link: `https://huggingface.co/owner/name`, the same with
 * `/tree/…`, `/blob/…` or `/resolve/…` behind it, `hf.co/owner/name`, or a bare `owner/name`.
 * Throws a `ModelLoaderError` (400) for anything that is not a model repository on Hugging Face.
 */
export function parseHfLink(input: unknown): HfLink {
  const typed = typeof input === "string" ? input.trim() : "";
  if (typed === "") {
    throw new ModelLoaderError(400, "paste a Hugging Face model link, e.g. https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B");
  }
  if (typed.length > 2000 || /\s/.test(typed)) {
    throw new ModelLoaderError(400, "not a Hugging Face model link");
  }
  let segments: string[];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) || HF_HOSTS.some((host) => typed.toLowerCase().startsWith(`${host}/`))) {
    let url: URL;
    try {
      url = new URL(typed.includes("://") ? typed : `https://${typed}`);
    } catch {
      throw new ModelLoaderError(400, "not a Hugging Face model link");
    }
    if (url.protocol !== "https:" || !HF_HOSTS.includes(url.hostname) || url.port !== "" || url.username !== "" || url.password !== "") {
      throw new ModelLoaderError(400, "only https://huggingface.co/… model links are accepted");
    }
    try {
      segments = url.pathname.split("/").filter((part) => part !== "").map((part) => decodeURIComponent(part));
    } catch {
      throw new ModelLoaderError(400, "not a Hugging Face model link");
    }
  } else {
    // A bare repository id.
    segments = typed.split("/");
  }
  const [owner, name, kind, _revision, ...rest] = segments;
  if (owner === undefined || name === undefined) {
    throw new ModelLoaderError(400, "the link must name a model repository: huggingface.co/<owner>/<model>");
  }
  if (NOT_MODEL_OWNERS.includes(owner.toLowerCase())) {
    throw new ModelLoaderError(400, `that is a link to Hugging Face's "${owner}" section, not to a model repository`);
  }
  for (const part of [owner, name]) {
    if (!REPO_PART.test(part) || part.includes("..") || part.includes("--")) {
      throw new ModelLoaderError(400, "the link does not hold a valid repository id (<owner>/<model>)");
    }
  }
  const link: HfLink = { repo: `${owner}/${name}` };
  if (kind === undefined) {
    return link;
  }
  if (kind !== "tree" && kind !== "blob" && kind !== "resolve") {
    throw new ModelLoaderError(400, "the link must point at a model repository, or at a file or folder in it");
  }
  if ((kind === "blob" || kind === "resolve") && rest.length > 0) {
    link.file = rest.join("/");
  }
  return link;
}

/**
 * The family a link means, or a `ModelLoaderError` (422) that lists what is supported. A link
 * to one file must be to one of that family's own files, in the repository that holds it (under
 * any of its names) — a repository can hold other models.
 */
export function familyFor(link: HfLink, families: readonly ModelFamily[] = MODEL_FAMILIES): ModelFamily {
  const repo = link.repo.toLowerCase();
  const supported = families.map((family) => `${family.label} — ${family.repos[0]}`).join("; ");
  if (link.file !== undefined) {
    const holds = (file: ModelFile): boolean =>
      file.path === link.file && [file.repo, ...(file.aliases ?? [])].some((name) => name.toLowerCase() === repo);
    const family = families.find((candidate) => candidate.files.some(holds));
    if (family) {
      return family;
    }
  }
  const candidates = families.filter((family) => family.repos.some((known) => known.toLowerCase() === repo));
  if (candidates.length === 0) {
    throw new ModelLoaderError(422, `${link.repo} is not a supported model. Supported: ${supported}`);
  }
  if (link.file !== undefined) {
    throw new ModelLoaderError(422, `${link.file} in ${link.repo} is not a file of a supported model. Supported: ${supported}`);
  }
  return candidates[0];
}

// ---- The loader -------------------------------------------------------------------------------

export type DownloadStatus = "downloading" | "done" | "failed" | "cancelled";

export interface FileProgress {
  dest: string;
  /** `present`: it was already there and was not touched. */
  status: "pending" | "downloading" | "done" | "present";
  receivedBytes: number;
  totalBytes: number;
}

/** Where a download stands — what `onProgress` gets and `GET /models` reports. */
export interface DownloadSnapshot {
  id: string;
  /** The family's model id. */
  model: string;
  /** The repository the pasted link named. */
  repo: string;
  status: DownloadStatus;
  files: FileProgress[];
  /** Bytes on disk and bytes in all, over the files this download fetches (files already present are not counted). */
  receivedBytes: number;
  totalBytes: number;
  /** Average speed of this run, once there is one. */
  bytesPerSec?: number;
  /** Seconds left at that speed (估計). */
  etaSec?: number;
  error?: string;
}

/** What `GET /models` says about one family. */
export interface FamilyStatus {
  id: string;
  label: string;
  repos: readonly string[];
  /** The size of everything it needs, from the whitelist. */
  totalBytes: number;
  /** Whether every file is in place — i.e. whether the model can be selected. */
  installed: boolean;
  files: { dest: string; bytes: number; present: boolean; partialBytes: number }[];
}

export interface ModelLoaderOptions {
  /** ComfyUI's `models/` directory. Must exist; the subfolders are created as needed. */
  modelsDir: string;
  /** Injectable for hermetic tests. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** The whitelist. Default `MODEL_FAMILIES`. */
  families?: readonly ModelFamily[];
  /** Called with every change of the download's state; byte progress at most every `progressIntervalMs`. */
  onProgress?: (snapshot: DownloadSnapshot) => void;
  /** Default 500 ms; `0` reports every chunk. */
  progressIntervalMs?: number;
  /** Free bytes on the volume holding a directory. Default: `statfs`. */
  freeBytes?: (dir: string) => Promise<number>;
  /** The clock, in ms. Default `Date.now`. */
  now?: () => number;
}

interface Plan {
  file: ModelFile;
  dest: string;
  progress: FileProgress;
}

interface Run {
  snapshot: DownloadSnapshot;
  controller: AbortController;
  finished: Promise<void>;
  /** Bytes received by this run (a resumed file's earlier bytes are not this run's speed). */
  sessionBytes: number;
  startedAt: number;
  lastReport: number;
}

export class ModelLoader {
  readonly modelsDir: string;
  #fetch: typeof fetch;
  #families: readonly ModelFamily[];
  #onProgress: ((snapshot: DownloadSnapshot) => void) | undefined;
  #progressIntervalMs: number;
  #freeBytes: (dir: string) => Promise<number>;
  #now: () => number;
  #run: Run | undefined;
  #counter = 0;
  /** The `start()` being prepared, if any: the next one waits for it. */
  #starting: Promise<unknown> = Promise.resolve();

  constructor(opts: ModelLoaderOptions) {
    if (typeof opts.modelsDir !== "string" || !isAbsolute(opts.modelsDir)) {
      throw new Error("model loader: modelsDir must be an absolute path (ComfyUI's models directory)");
    }
    this.modelsDir = resolve(opts.modelsDir);
    this.#fetch = opts.fetch ?? fetch;
    this.#families = opts.families ?? MODEL_FAMILIES;
    this.#onProgress = opts.onProgress;
    this.#progressIntervalMs = opts.progressIntervalMs ?? 500;
    this.#freeBytes = opts.freeBytes ?? defaultFreeBytes;
    this.#now = opts.now ?? Date.now;
  }

  /** The latest download — running, or how the last one ended. `undefined` before the first. */
  snapshot(): DownloadSnapshot | undefined {
    return this.#run ? structuredClone(this.#run.snapshot) : undefined;
  }

  /** Resolves when the current download (if any) has ended, one way or another. Never rejects. */
  async settled(): Promise<void> {
    await this.#run?.finished;
  }

  /** Every family of the whitelist, with what is on disk. Makes no network call. */
  async status(): Promise<FamilyStatus[]> {
    const list: FamilyStatus[] = [];
    for (const family of this.#families) {
      const files: FamilyStatus["files"] = [];
      for (const file of family.files) {
        const dest = this.#destination(file.dest);
        files.push({
          dest: file.dest,
          bytes: file.bytes,
          present: (await fileSize(dest)) !== undefined,
          partialBytes: (await fileSize(dest + PART_SUFFIX)) ?? 0,
        });
      }
      list.push({
        id: family.id,
        label: family.label,
        repos: family.repos,
        totalBytes: family.files.reduce((sum, file) => sum + file.bytes, 0),
        installed: files.every((file) => file.present),
        files,
      });
    }
    return list;
  }

  /**
   * Start downloading the family a pasted link means. Resolves as soon as the download is
   * under way (`status: "downloading"`), or at once with `status: "done"` when every file is
   * already there — in which case nothing was requested from anywhere.
   *
   * Throws a `ModelLoaderError`: 400 for a link that is not one, 422 for a model that is not
   * supported, 409 while another model is downloading, 507 without the disk space, 500 when
   * the models directory is not usable or a destination would leave it.
   */
  start(link: unknown): Promise<DownloadSnapshot> {
    // One at a time: between "is a download running?" and "this one is" lie several looks at
    // the disk, and two requests arriving together would both see none — and both write the
    // same `.part` file.
    const next = this.#starting.then(() => this.#start(link));
    this.#starting = next.catch(() => {});
    return next;
  }

  async #start(link: unknown): Promise<DownloadSnapshot> {
    const parsed = parseHfLink(link);
    const family = familyFor(parsed, this.#families);
    const running = this.#run?.snapshot.status === "downloading" ? this.#run : undefined;
    if (running) {
      if (running.snapshot.model === family.id) {
        return structuredClone(running.snapshot); // the same model again: the download that is running, not a second one
      }
      throw new ModelLoaderError(409, `${running.snapshot.model} is still downloading — wait for it, or cancel it first`);
    }

    // Every destination is checked before anything is fetched or written.
    const plans: Plan[] = family.files.map((file) => {
      const dest = this.#destination(file.dest);
      return { file, dest, progress: { dest: file.dest, status: "pending", receivedBytes: 0, totalBytes: file.bytes } };
    });
    const root = await stat(this.modelsDir).catch(() => undefined);
    if (!root?.isDirectory()) {
      throw new ModelLoaderError(500, `the models directory ${this.modelsDir} does not exist — is COMFY_MODELS_DIR ComfyUI's models folder?`);
    }

    let missing = 0;
    for (const plan of plans) {
      if ((await fileSize(plan.dest)) !== undefined) {
        plan.progress.status = "present";
        continue;
      }
      // What an interrupted download left behind counts as received.
      plan.progress.receivedBytes = Math.min((await fileSize(plan.dest + PART_SUFFIX)) ?? 0, plan.file.bytes);
      missing += plan.file.bytes - plan.progress.receivedBytes;
    }
    const todo = plans.filter((plan) => plan.progress.status !== "present");
    this.#counter += 1;
    const snapshot: DownloadSnapshot = {
      id: `download-${this.#counter}`,
      model: family.id,
      repo: parsed.repo,
      status: todo.length === 0 ? "done" : "downloading",
      files: plans.map((plan) => plan.progress),
      receivedBytes: 0,
      totalBytes: 0,
    };
    const run: Run = {
      snapshot,
      controller: new AbortController(),
      finished: Promise.resolve(),
      sessionBytes: 0,
      startedAt: this.#now(),
      lastReport: Number.NEGATIVE_INFINITY,
    };
    tally(run, this.#now());
    if (todo.length === 0) {
      this.#run = run;
      this.#report(run, true);
      return structuredClone(snapshot);
    }

    const free = await this.#freeBytes(this.modelsDir).catch(() => undefined);
    if (free !== undefined && free < missing + DISK_MARGIN_BYTES) {
      throw new ModelLoaderError(
        507,
        `not enough disk space in ${this.modelsDir}: ${gb(missing)} GB still to download, ${gb(free)} GB free (1 GB is kept spare)`,
      );
    }

    this.#run = run;
    this.#report(run, true);
    run.finished = this.#download(run, todo).then(
      () => {
        snapshot.status = "done";
      },
      (err: unknown) => {
        if (run.controller.signal.aborted) {
          snapshot.status = "cancelled";
        } else {
          snapshot.status = "failed";
          snapshot.error = err instanceof Error && err.message !== "" ? err.message : "download failed";
        }
      },
    ).then(() => {
      tally(run, this.#now());
      this.#report(run, true);
    });
    return structuredClone(snapshot);
  }

  /**
   * Stop the running download. What has arrived stays on disk as `<file>.part`, so starting
   * the same model again continues instead of starting over. Resolves to whether there was
   * one to stop — once it has stopped.
   */
  async cancel(): Promise<boolean> {
    const run = this.#run;
    if (!run || run.snapshot.status !== "downloading") {
      return false;
    }
    run.controller.abort();
    await run.finished;
    return true;
  }

  /** `relativePath` inside the models directory, or a `ModelLoaderError` when it would leave it. */
  #destination(relativePath: string): string {
    const refusal = new ModelLoaderError(500, `refusing to write outside the models directory: ${JSON.stringify(relativePath)}`);
    if (typeof relativePath !== "string" || relativePath === "" || relativePath.includes("\0") || relativePath.includes("\\") || isAbsolute(relativePath)) {
      throw refusal;
    }
    const target = resolve(this.modelsDir, relativePath);
    const inside = relative(this.modelsDir, target);
    if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw refusal;
    }
    return target;
  }

  async #download(run: Run, todo: Plan[]): Promise<void> {
    for (const plan of todo) {
      if (run.controller.signal.aborted) {
        throw new Error("cancelled"); // between two files: the next one is not started
      }
      plan.progress.status = "downloading";
      this.#report(run, true);
      await this.#downloadFile(run, plan);
      plan.progress.status = "done";
      tally(run, this.#now());
      this.#report(run, true);
    }
  }

  /** Fetch one file into `<dest>.part` — continuing one that is there — and move it into place when it is whole. */
  async #downloadFile(run: Run, plan: Plan): Promise<void> {
    const { file, dest, progress } = plan;
    const part = dest + PART_SUFFIX;
    const url = `${HF_ENDPOINT}/${file.repo}/resolve/main/${file.path.split("/").map(encodeURIComponent).join("/")}`;
    const { signal } = run.controller;
    await mkdir(dirname(dest), { recursive: true });

    let offset = (await fileSize(part)) ?? 0;
    let res = await this.#get(url, offset, signal);
    if (offset > 0 && res.status === 416) {
      // Nothing lies beyond what is on disk. `Content-Range: bytes */<size>` says how long the file is:
      const size = /^bytes \*\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
      await res.body?.cancel().catch(() => {});
      if (size && Number(size[1]) === offset) {
        // …exactly that long — it had arrived in full and only the move was missing. Not fetched again.
        progress.receivedBytes = offset;
        progress.totalBytes = offset;
        await rename(part, dest);
        return;
      }
      // …otherwise the partial file is not a prefix of this one (another version, another file): start it over.
      await rm(part, { force: true });
      offset = 0;
      res = await this.#get(url, 0, signal);
    }
    let total: number;
    if (res.status === 206 && offset > 0) {
      const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
      if (!range || Number(range[1]) !== offset) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`${file.dest}: the server answered the resume request with an unexpected range`);
      }
      total = Number(range[2]);
    } else if (res.status === 200) {
      offset = 0; // no resume on offer: the whole file comes again, over the partial one
      const length = Number(res.headers.get("content-length"));
      // Without a length from the server, the whitelist's size is what "whole" is measured by.
      total = Number.isFinite(length) && length > 0 ? length : file.bytes;
    } else {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${file.dest}: GET ${url} → HTTP ${res.status}`);
    }
    if (!res.body) {
      throw new Error(`${file.dest}: GET ${url} returned no body`);
    }
    progress.totalBytes = total;
    progress.receivedBytes = offset;

    const handle = await open(part, offset > 0 ? "a" : "w");
    try {
      for await (const chunk of res.body) {
        await handle.write(chunk);
        progress.receivedBytes += chunk.byteLength;
        run.sessionBytes += chunk.byteLength;
        this.#report(run, false);
      }
    } finally {
      await handle.close();
    }
    // A file that arrived in full is kept even when the cancel came in with its last bytes.
    if (progress.receivedBytes !== total) {
      if (signal.aborted) {
        throw new Error("cancelled");
      }
      throw new Error(`${file.dest}: the download ended at ${progress.receivedBytes} of ${total} bytes — start it again to continue`);
    }
    progress.totalBytes = progress.receivedBytes;
    await rename(part, dest);
  }

  /** One GET from Hugging Face, asking for the rest of the file when `offset` is not 0. Redirects (to its CDN) are followed. */
  async #get(url: string, offset: number, signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { Accept: "*/*", "User-Agent": "vivid-model-loader" };
    if (offset > 0) {
      headers.Range = `bytes=${offset}-`;
    }
    const doFetch = this.#fetch;
    try {
      return await doFetch(url, { headers, signal, redirect: "follow" });
    } catch (err) {
      if (signal.aborted) {
        throw new Error("cancelled");
      }
      throw new Error(`cannot reach Hugging Face (GET ${url}): ${err instanceof Error && err.message !== "" ? err.message : "no response"}`);
    }
  }

  /** Tell `onProgress`; byte progress (`force` false) is held back to one report per interval. */
  #report(run: Run, force: boolean): void {
    const now = this.#now();
    if (!force && now - run.lastReport < this.#progressIntervalMs) {
      return;
    }
    run.lastReport = now;
    tally(run, now);
    if (this.#onProgress) {
      try {
        this.#onProgress(structuredClone(run.snapshot));
      } catch {
        // A listener's trouble is not the download's.
      }
    }
  }
}

/** Bring the totals, the speed and the ETA of `run`'s snapshot up to date. */
function tally(run: Run, now: number): void {
  const { snapshot } = run;
  const fetched = snapshot.files.filter((file) => file.status !== "present");
  snapshot.receivedBytes = fetched.reduce((sum, file) => sum + file.receivedBytes, 0);
  snapshot.totalBytes = fetched.reduce((sum, file) => sum + file.totalBytes, 0);
  const elapsedSec = (now - run.startedAt) / 1000;
  if (run.sessionBytes > 0 && elapsedSec > 0) {
    snapshot.bytesPerSec = Math.round(run.sessionBytes / elapsedSec);
    const left = Math.max(0, snapshot.totalBytes - snapshot.receivedBytes);
    snapshot.etaSec = snapshot.bytesPerSec > 0 ? Math.ceil(left / snapshot.bytesPerSec) : undefined;
  }
  if (snapshot.status !== "downloading") {
    snapshot.etaSec = undefined;
  }
}

/** The size of the file at `path`, or `undefined` when there is none. */
async function fileSize(path: string): Promise<number | undefined> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : undefined;
  } catch {
    return undefined;
  }
}

async function defaultFreeBytes(dir: string): Promise<number> {
  const info = await statfs(dir);
  return info.bavail * info.bsize;
}

function gb(bytes: number): string {
  return (bytes / 1e9).toFixed(1);
}
