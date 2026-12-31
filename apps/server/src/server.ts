import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { join, sep } from "node:path";

import {
  COMFY_MODEL,
  ComfyProvider,
  FalProvider,
  HIGGSFIELD_MCP_MAX_IMAGE_BYTES,
  HIGGSFIELD_MCP_MODEL,
  HIGGSFIELD_MODEL,
  HiggsfieldMcpProvider,
  HiggsfieldProvider,
  PikaProvider,
  parseHiggsfieldCredential,
} from "../../../packages/providers/src/index.ts";
import type { ComfyOptions, HiggsfieldMcpModel, HiggsfieldOptions, Job, VideoProvider, VideoRequest } from "../../../packages/providers/src/index.ts";
import { HIGGSFIELD_MCP_BATCH_MAX, HIGGSFIELD_MCP_MAX_PROJECT_NAME_CHARS, HIGGSFIELD_MCP_MAX_SCRIPT_CHARS } from "../../../packages/providers/src/higgsfield-mcp.ts";
import type { HiggsfieldMcpAppliedState, HiggsfieldMcpBreakdown, HiggsfieldMcpBreakdownCharacter } from "../../../packages/providers/src/higgsfield-mcp.ts";
import { LAZY_CHARS_PER_SCENE_RANGE, lazySplit } from "./lazy-split.ts";
import { MAX_CHARACTER_DESCRIPTION_CHARS, MAX_CHARACTER_NAME_CHARS, MAX_PLAN_CHARACTERS, isLoopbackUrl, llmFetch as defaultLlmFetch, splitScenes } from "./llm.ts";
import type { LlmConfig, LlmUnloader, LocalLlmHint, MatureMode, ScenePlan } from "./llm.ts";
import { McpError, listMcpTools } from "./mcp.ts";
import type { McpOptions } from "./mcp.ts";
import { MODEL_FAMILIES, ModelLoaderError } from "./model-loader.ts";
import type { ModelLoader } from "./model-loader.ts";
import { HIGGSFIELD_MCP_URL, OAuthError, createOAuthClient, isLoopbackAddress } from "./oauth.ts";
import type { OAuthOptions } from "./oauth.ts";
import { FfmpegMissingError, runFfmpeg, stitchClips } from "./stitch.ts";
import type { FfmpegRunner } from "./stitch.ts";
import { TEST_PAGE } from "./testpage.ts";

/** Builds an adapter that works with the caller's own API key (BYOK). A local provider gets `""`. */
export type ProviderFactory = (apiKey: string) => VideoProvider;

export interface ServerOptions {
  /**
   * Provider id → adapter factory. Default: the fal and pika adapters, the local `comfy` one,
   * and — when `higgsfield` is set — the Higgsfield one.
   */
  providers?: Record<string, ProviderFactory>;
  /** Options for the built-in `comfy` adapter (ComfyUI's address, the memory guard, the workflow). Unused when `providers` is given. */
  comfy?: ComfyOptions;
  /**
   * Turns the built-in `higgsfield` adapter on (Higgsfield API, Wan 3.0 text-to-video), with
   * these options — `{}` for the real API. The credential is not one of them: it comes with
   * each request, as `apiKey` (`KEY_ID:KEY_SECRET`). Default: off (`main.ts` always sets it).
   * Unused when `providers` is given.
   *
   * With it on, a `higgsfield` request that carries no `apiKey` is generated with the Higgsfield
   * account logged in on this server instead (`oauth`), through Higgsfield's MCP server (`mcp`).
   */
  higgsfield?: Omit<HiggsfieldOptions, "apiKey">;
  /**
   * Providers that generate on this machine instead of calling a paid API. They take no API
   * key (one that is sent is neither used nor kept), and a batch's scenes are polled one at a
   * time, never side by side. Default: `["comfy"]`.
   */
  localProviders?: readonly string[];
  /** Jobs kept in memory; the oldest is evicted (with its key) on overflow. Default 100. */
  maxJobs?: number;
  /** Batches kept in memory; the oldest is evicted (keys and stitched video included) on overflow. Default 20. */
  maxBatches?: number;
  /** Sink for request log lines (`METHOD path status ms`). Default `console.log`. */
  log?: (line: string) => void;
  /** `fetch` used for the scene-splitting LLM call. Default: `llmFetch` — `fetch`, except for an LLM on this machine. */
  llmFetch?: typeof fetch;
  /** Give up on the scene-splitting LLM call after this long. Default: 120 s, and 10 min for an LLM on this machine. */
  llmTimeoutMs?: number;
  /**
   * Frees the local LLM's memory. Run before anything is handed to a local provider — a batch,
   * a single clip, a regenerated scene: on one memory pool the LLM and the video model must
   * not be loaded together. When it rejects, nothing is generated and the caller gets a `503`
   * that says why. Default: none (`main.ts` always sets one; see `createLlmUnloader`).
   */
  llmUnload?: LlmUnloader;
  /** Downloads model weights by Hugging Face link (`/models`). Default: none — `/models/download` answers `501`. */
  models?: ModelLoader;
  /** Runs ffmpeg for stitching. Default: `ffmpeg` from PATH. */
  ffmpeg?: FfmpegRunner;
  /**
   * What `POST /studio/render/stitch` holds a film to (brief 030). `downloadTimeoutMs`: how long
   * one clip may take to download before the film is given up on — a download that never answers
   * (a firewall still deciding, say) must not leave the panel waiting without end; default 2
   * minutes. `maxClipBytes` and `maxFilmBytes`: the largest clip that is taken, and the most all
   * clips of one film may come to — a film is held in memory; defaults 256 MB and 1 GB.
   */
  stitchLimits?: { downloadTimeoutMs?: number; maxClipBytes?: number; maxFilmBytes?: number };
  /**
   * The Higgsfield account login (`/auth/*`, `/oauth/callback`): OAuth 2.1 + PKCE as a public
   * client. Default: Higgsfield's own authorization server, found through its metadata when a
   * login starts — nothing is called before that. The tokens stay in this server's memory.
   */
  oauth?: OAuthOptions;
  /**
   * The MCP endpoint of the logged-in account: shown the tools of (`GET /mcp/tools`), and
   * generated through when a `higgsfield` request has no `apiKey`. Default: Higgsfield's.
   */
  mcp?: McpOptions;
  /**
   * How long the list of video models read from the account (`models_explore`) is trusted before
   * it is read again. A model a generation by login names is checked against that list.
   * Default: 5 minutes; `0` reads it every time.
   */
  modelListTtlMs?: number;
}

/**
 * What the server remembers about one generation. Memory only: the key is needed to poll.
 * A job generated with the account login has no key (`""`) and the provider `higgsfield-mcp`;
 * the login's token is never part of a record — it is asked for when it is needed.
 */
interface JobRecord {
  job: Job;
  apiKey: string;
  providerId: string;
}

/** One scene of a batch. Its job is also in the job store under the scene id. */
interface SceneRecord {
  id: string;
  request: VideoRequest;
  record: JobRecord;
  /** Polls spent on a finished scene waiting for the provider to settle its cost. */
  costPolls: number;
}

/** A chapter's worth of scenes, generated with one provider and one key. Memory only. */
interface BatchRecord {
  providerId: string;
  apiKey: string;
  scenes: SceneRecord[];
  /** The stitched video, once `POST /batches/{id}/stitch` has run. */
  stitched?: Uint8Array;
  /** Bumped whenever a scene is replaced or removed; a stitch that raced with that is discarded. */
  revision: number;
  /** A batch by login: which login it was made with (`accountEpoch`). The reference image of its scenes is that login's. */
  accountEpoch?: number;
}

/**
 * The adapters a server has when it is given none. The cloud ones are built per request, with
 * the caller's key; the local one is a single instance for the whole server — its queue is
 * what keeps local generation to one job at a time.
 */
function defaultProviders(
  comfy: ComfyOptions = {},
  higgsfield?: Omit<HiggsfieldOptions, "apiKey">,
): Record<string, ProviderFactory> {
  const local = new ComfyProvider(comfy);
  const providers: Record<string, ProviderFactory> = {
    fal: (apiKey) => new FalProvider({ apiKey }),
    pika: (apiKey) => new PikaProvider({ apiKey }),
    comfy: () => local,
  };
  if (higgsfield) {
    providers.higgsfield = (apiKey) => new HiggsfieldProvider({ ...higgsfield, apiKey });
  }
  return providers;
}

/**
 * Built-in providers whose key has a shape of its own. It is checked when a request comes in —
 * a malformed one is the caller's mistake (`400`), not a failed job — and the check throws an
 * `Error` that says what is wrong without quoting the key.
 */
const DEFAULT_CREDENTIAL_CHECKS: Record<string, (apiKey: string) => unknown> = {
  higgsfield: parseHiggsfieldCredential,
};

const DEFAULT_LOCAL_PROVIDERS: readonly string[] = ["comfy"];

/** The provider a request names to generate with Higgsfield — by API key, or by the account login when it has none. */
const HIGGSFIELD_ID = "higgsfield";
/**
 * The provider of a generation made with the account login. Not one a request can name, and
 * not listed by `/health`: a `higgsfield` request without an `apiKey` is given it while a login is held.
 */
const HIGGSFIELD_MCP_ID = "higgsfield-mcp";
/** What a generation by login says once the login is gone (logged out, expired, the server restarted). */
export const NEED_LOGIN_OR_KEY = "請先登入 Higgsfield，或輸入 API key（keyId:secret）";

/** The model a batch uses when the request names none: the first suggestion of the test page. */
const DEFAULT_MODELS: Record<string, string> = {
  fal: "fal-ai/kling-video/v3/pro/text-to-video",
  pika: "pika/pika-h3-flex/text-to-video",
  comfy: COMFY_MODEL,
  higgsfield: HIGGSFIELD_MODEL,
  "higgsfield-mcp": HIGGSFIELD_MCP_MODEL,
};

/**
 * What a generation by login is told besides the clip itself — the `account` of a request body,
 * after the server has checked it (`accountChoice`): never the caller's words passed along.
 */
interface AccountChoice {
  /** The model `generate_video` is given: `auto`, or an id of the account's own video list. */
  model: string;
  /** `params.medias` for the character reference image, when the request asked for it: its media id, never a URL. */
  medias?: Media[];
}

/** The character reference image of the login that is held: what Higgsfield calls it. The bytes are not kept. */
interface CharacterImage {
  mediaId: string;
  type: string;
  bytes: number;
}

/** One entry of `params.medias`: a media id the server holds, as an image reference. Never made from a caller's words. */
type Media = { value: string; role: "image" };

/**
 * The image Higgsfield made of one character of a plan (brief 025, `POST /characters/images`):
 * the media id a scene's `medias` names, and where the image is served (for a thumbnail).
 */
interface CharacterSheet {
  mediaId: string;
  imageUrl: string;
}

/** The media id held for a character's name, or `undefined`: the only way a name becomes a media id. */
type MediaLookup = (name: string) => string | undefined;

/** One scene of a body, read: the request it makes, and the media ids of the characters it names (by login only). */
interface SceneInput {
  request: VideoRequest;
  medias: Media[];
}

/** Characters whose images a login holds at once; the one made longest ago goes first. */
const MAX_HELD_CHARACTER_IMAGES = 32;

/**
 * A Studio project this server made for the login that is held (brief 027): what is needed to ask
 * about it again. Memory only, and never the text that was written into it.
 */
interface StudioProject {
  workspaceId: string;
  studioUrl: string;
  /** The breakdown Higgsfield last named for the project; `""` until it names one. */
  breakdownId: string;
  /** The breakdown Higgsfield last reported as `ready`: the only one that may be previewed or applied. `""` until one is. */
  readyBreakdownId: string;
  /** The folder generations go to so as to land in the project: `default_folder_id`, as `create_project` answered it. Not there for a project this server did not make. */
  defaultFolderId?: string;
  /**
   * The folder `POST /studio/adopt` was handed for a project that was loaded (brief 029): the
   * `default_folder_id` the picker read from `list_projects`. A caller relayed it, so it is the
   * last word on the folder, not the first: it never stands in for what `create_project`
   * answered, and Higgsfield's state is asked before it is used (`studioRender`).
   */
  listedFolderId?: string;
  /**
   * Taken back through `POST /studio/adopt` (brief 029): what was done to it before — in Studio,
   * or by a server that has since restarted — is not this server's to know, so Higgsfield's state
   * is asked before its breakdown is applied.
   */
  adopted?: boolean;
  /** The clips generated from the project's breakdown (brief 028): one render per breakdown, started once. */
  render?: StudioRender;
  /** A `POST /studio/render` for the project is on its way: a second one is refused, so one press is one batch. */
  renderStarting?: boolean;
  /** The clips of `render` in one MP4 (brief 030), once `POST /studio/render/stitch` has made it: discarded when another render takes the place of that one. */
  stitch?: StudioStitch;
  /** A stitch of `render` that is on its way: a second request for the same clips of the same render (`of`) waits for this one, and downloads nothing itself. */
  stitching?: { render: StudioRender; of: string; outcome: Promise<StitchOutcome> };
}

/** Where the words of a clip's prompt came from, besides the episode's title and the characters: the episode's own text, the script (a breakdown of one episode), or nothing more. */
export type StudioPromptSource = "episode" | "script" | "title";

/** One clip of a render: the episode it is of, the prompt it was submitted with, and its job — whose own copy of the prompt is dropped (`withoutPrompt`). */
interface StudioClip {
  /** Its place among the episodes of the breakdown, from 0. */
  index: number;
  ordinal: number;
  title: string;
  /** Not there for an episode no prompt could be made for: nothing was submitted for it. */
  promptSource?: StudioPromptSource;
  /**
   * The prompt the clip's job was submitted with, exactly (brief 031): what `episodePrompt` wrote,
   * or what the owner made of it for a retry. `""` for an episode no prompt could be made for.
   * Memory only, and shown only for a clip that failed (`renderView`).
   */
  prompt: string;
  /** The prompt is the owner's edit: the clip was sent again through `POST /studio/render/retry`. */
  edited?: boolean;
  /** A retry of this clip is on its way to Higgsfield: a second one is refused, so one press is one generation. */
  retrying?: boolean;
  record: JobRecord;
}

/** The clips of a project's breakdown (brief 028). Memory only, gone with the login. */
interface StudioRender {
  breakdownId: string;
  clips: StudioClip[];
  /** How many episodes the breakdown has, and how many of them were left out because one render makes at most `STUDIO_RENDER_MAX_CLIPS`. */
  episodes: number;
  skipped: number;
  /** The names of the fields Higgsfield's episode entries carried — never their values. */
  episodeFields: string[];
  /** What the state said of the apply when the render was started. */
  applied: HiggsfieldMcpAppliedState;
  /** The project's folder the clips were placed into (`folder_id`): a retry of one of them goes to the same (brief 031). */
  folderId: string;
  /** The prompt limit the clips were written to (`renderPromptMax`): what an edited prompt is held to as well. */
  promptMax: number;
}

/** The clips of a render, stitched into one MP4 (brief 030). Memory only: gone with the render, the project and the login. */
interface StudioStitch {
  /** The breakdown of the render it was cut from. */
  breakdownId: string;
  bytes: Uint8Array;
  /** How many clips are in it. */
  clips: number;
  /** Which clips are in it, in order (`clipsKey`): a film of other clips than the render now has is not its film (brief 031). */
  of: string;
  /** When it was made, as a count: of more than `MAX_HELD_STUDIO_STITCHES`, the one made longest ago goes. */
  at: number;
}

/** How a stitch ended: the status and the body `POST /studio/render/stitch` answers with. */
interface StitchOutcome {
  status: number;
  body: Record<string, unknown>;
}

/** The stitched videos kept at a time, over all projects: each is a whole film in memory. */
export const MAX_HELD_STUDIO_STITCHES = 3;
/** How long a stitch waits for one clip's download when the server is not told otherwise. */
const DEFAULT_STITCH_DOWNLOAD_TIMEOUT_MS = 120_000;
/** The largest clip a stitch takes, and the most the clips of one film may come to, when the server is not told otherwise. */
export const DEFAULT_STITCH_MAX_CLIP_BYTES = 256 * 1024 * 1024;
export const DEFAULT_STITCH_MAX_FILM_BYTES = 1024 * 1024 * 1024;
/** What a stitch answers when the server's machine has no `ffmpeg`: the panel says it in its own words. */
export const STITCH_NEEDS_FFMPEG = "ffmpeg_missing";

/** The clips one render makes at most: what one `generate_video_batch` call takes. Episodes beyond that are not generated, and said. */
export const STUDIO_RENDER_MAX_CLIPS = HIGGSFIELD_MCP_BATCH_MAX;
/** The longest prompt a render writes when the account's model list reports no limit for `auto`. A cap of this server's own. */
export const STUDIO_PROMPT_FALLBACK_CHARS = 2000;

/**
 * The prompt of one clip of a render (brief 028), made of Higgsfield's own words and nothing
 * else: the episode's title, what the episode says of itself (`text`) — or, for a breakdown of
 * exactly one episode, the script, which is then all that episode's (`script`; the caller passes
 * `""` otherwise) — and the characters Higgsfield described, in its order. No style, no shot
 * description, no summary of this server's; the only words added are the label `Characters:`.
 *
 * Never longer than `max`: the title first; then whole characters, as many as fit into half of
 * what is left (all of it when there is no other text); the text gets the rest and is cut at its
 * end — a cut to the model's limit, not a division of the text into parts. `undefined` for an
 * episode with neither a title nor a text: no prompt is made up for it.
 */
export function episodePrompt(
  episode: { title: string; text: string },
  characters: readonly HiggsfieldMcpBreakdownCharacter[],
  script: string,
  max: number,
): { prompt: string; source: StudioPromptSource } | undefined {
  const limit = Math.max(1, Math.floor(max));
  const own = episode.text.trim();
  const material = own !== "" ? own : script.trim();
  const source: StudioPromptSource = own !== "" ? "episode" : material !== "" ? "script" : "title";
  const head = clip(episode.title.trim(), limit);
  if (head === "" && material === "") {
    return undefined;
  }
  const glue = "\n\n";
  const room = limit - head.length;
  const castRoom = material === "" ? room : Math.floor(room / 2);
  let cast = "";
  for (const character of characters) {
    const description = character.description?.trim() ?? "";
    if (description === "") {
      continue; // a name alone says nothing of how a character looks
    }
    const next = cast === "" ? `Characters: ${character.name} — ${description}` : `${cast}; ${character.name} — ${description}`;
    if (next.length + (head === "" ? 0 : glue.length) > castRoom) {
      break;
    }
    cast = next;
  }
  const others = [head, cast].filter((part) => part !== "");
  const bodyRoom = limit - others.reduce((sum, part) => sum + part.length + glue.length, 0);
  const body = material !== "" && bodyRoom > 0 ? clip(material, bodyRoom) : "";
  const prompt = [head, body, cast].filter((part) => part !== "").join(glue);
  return prompt === "" ? undefined : { prompt, source };
}

/** What an edited prompt may not hold: control characters other than a line break and a tab. A prompt is plain text. */
const NOT_PLAIN_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * The prompt a caller wrote for a retry (brief 031), as it is submitted and kept: a text — line
 * breaks as `\n`, no white space around it — that says something, holds no control character and
 * is no longer than `max`, the limit the render's own prompts were written to. It is never cut to
 * fit: what the owner did not write is not sent in their name. Otherwise why not, to be answered.
 */
export function retryPrompt(value: unknown, max: number): { prompt: string } | { error: string } {
  if (typeof value !== "string") {
    return { error: "prompt must be a string: the plain text to generate this clip from" };
  }
  const prompt = value.replace(/\r\n?/g, "\n").trim();
  if (prompt === "") {
    return { error: "prompt must not be empty: nothing was generated" };
  }
  if (NOT_PLAIN_TEXT.test(prompt)) {
    return { error: "prompt must be plain text: it holds a control character. Nothing was generated" };
  }
  if (prompt.length > max) {
    return { error: `prompt is ${prompt.length} characters, and this render takes at most ${max}: shorten it. Nothing was generated` };
  }
  return { prompt };
}

/**
 * `job` without the adapter's copy of what was submitted (`raw.submit`: the `params`, prompt and
 * all). A render's prompt may hold the owner's text: it is kept once, on the clip (`StudioClip.prompt`,
 * brief 031), and not a second time inside the job. What `poll()` needs to find the job again (`raw.wait`) stays.
 */
function withoutPrompt(job: Job): Job {
  const raw = asRecord(job.raw);
  if (!raw || !Object.hasOwn(raw, "submit")) {
    return job;
  }
  const { submit: _prompt, ...rest } = raw;
  return { ...job, raw: rest };
}

/** `work`, or a rejection saying `what` when it has not settled after `ms`. The work itself is not stopped — only no longer waited for. */
function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(what)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Whether `bytes` begin as an MP4 file does (ISO base media file format): a first box named `ftyp`
 * of a size such a box has — its header, a brand, a version and whole brands after, so 16 bytes
 * at least and a multiple of four — that lies within the file and is followed by the header of
 * another box. What a stitch hands to ffmpeg is held to this: a text that ffmpeg would take for a
 * playlist or a concat script, and follow to other files or hosts, does not begin so. It says
 * nothing of what comes after — whether the film in it can be read is ffmpeg's to find.
 */
function isMp4(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 24 || bytes[4] !== 0x66 || bytes[5] !== 0x74 || bytes[6] !== 0x79 || bytes[7] !== 0x70) {
    return false;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = view.getUint32(0);
  if (size < 16 || size % 4 !== 0 || size + 8 > bytes.byteLength) {
    return false;
  }
  // The next box: a size that a box can have (0: to the end of the file; 1: a 64-bit size follows), and a name of four printable characters.
  const next = view.getUint32(size);
  const named = [4, 5, 6, 7].every((at) => bytes[size + at] >= 0x20 && bytes[size + at] <= 0x7e);
  return named && (next === 0 || next === 1 || next >= 8);
}

/** What ffmpeg is told before its input when it stitches clips that were downloaded (`heldToMp4`). */
const STITCH_FFMPEG_GUARD = ["-xerror", "-protocol_whitelist", "file", "-format_whitelist", "concat,mov,mp4,m4a,3gp,3g2,mj2"];

/**
 * `runner`, held to what a stitch of downloaded clips may do. `-xerror`: a clip that cannot be
 * read ends the run with an error — left to itself ffmpeg skips it, exits 0 and leaves a film of
 * the others, which would be answered as the film of all. The two whitelists: nothing is opened
 * but local files, and they are read as the list they are named in or as MP4 and its kin —
 * whatever else a file may be made to look like, it is not followed to another file or host.
 */
function heldToMp4(runner: FfmpegRunner): FfmpegRunner {
  return (args) => runner([...STITCH_FFMPEG_GUARD, ...args]);
}

/** `bytes` in MB (2^20), to one decimal place at most. */
function megabytes(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

/** `text` with the query and fragment of every address in it cut off: a signed address is said by its path, not by its signature. */
function withoutQuery(text: string): string {
  return text.replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, "$1");
}

/** The first `limit` characters of `value`, never ending on half a surrogate pair. */
function clip(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }
  const code = value.charCodeAt(limit - 1);
  return value.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit);
}

/**
 * Whether a clip's address may be handed to the browser to play and download: a plain `https:`
 * URL — no credentials in it, no white space or control character, not longer than 2048
 * characters. Stricter than what the adapter downloads from (`isDownloadable` also takes plain
 * http from the MCP host): the panel shows nothing else.
 */
function isPlayableUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048 || /[\s\x00-\x1f\x7f]/.test(value)) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "";
}

/** The Studio projects the server keeps track of at a time; the one made longest ago goes first. */
const MAX_HELD_STUDIO_PROJECTS = 20;
/** The status a breakdown is answered with while Higgsfield reports none for it: there is nothing to show yet. */
export const STUDIO_PENDING = "pending";

/**
 * What `generate_image` is asked for, for a character described as `description`: one clean
 * reference sheet. The character's name is not part of it — the look is what is drawn.
 */
export function characterSheetPrompt(description: string): string {
  return (
    "Clean character reference sheet of a single character: full body, front view, and a close-up of the face, " +
    "neutral expression, plain light-grey background, soft even light, consistent look in every view, " +
    `no text, no captions, no logos, no other people. The character: ${description.trim()}`
  );
}

/** A scene (or a request) names a character the login holds no image of. */
const UNKNOWN_CHARACTER = (where: string, name: string): string =>
  `${where}: 未知的角色 ${JSON.stringify(name).slice(0, 100)} — 這個登入沒有它的角色圖（登出、重新登入或 server 重新啟動後要重新產生）。請先產生角色圖，或不要在這裡指定這個角色`;

/**
 * The characters a scene (or a `/generate` request) names — `value`, its `characters` — as the
 * media ids the server holds for them: at most `MAX_PLAN_CHARACTERS` names, each a string, each
 * one the login has an image of (`mediaOf`). Returns what is wrong, as a string, otherwise:
 * a name that is not known is an error, never a guess — and since only a name is looked up, a
 * media id or a URL written there is one more unknown name. `where` names the field.
 */
function characterMedias(value: unknown, where: string, mediaOf: MediaLookup): Media[] | string {
  if (!Array.isArray(value) || value.length > MAX_PLAN_CHARACTERS || !value.every(isNonEmptyString)) {
    return `${where} must be an array of at most ${MAX_PLAN_CHARACTERS} character names (strings)`;
  }
  const medias: Media[] = [];
  for (const entry of value as string[]) {
    const mediaId = mediaOf(entry.trim());
    if (mediaId === undefined) {
      return UNKNOWN_CHARACTER(where, entry.trim());
    }
    if (!medias.some((media) => media.value === mediaId)) {
      medias.push({ value: mediaId, role: "image" });
    }
  }
  return medias;
}

/**
 * `request` as the provider it goes to takes it. A generation with the account login names no
 * model through `model`: whatever the request said there (the popup names the API's Wan 3.0,
 * which the MCP tool does not know), the model is the checked `choice` — `auto` without one.
 * The reference images go along as `providerOptions.medias`: made here, by the server, from
 * the media ids it holds — the one image of the settings first (`choice.medias`), then those of
 * the characters this scene names (`sceneMedias`, brief 025), each id once. Whatever
 * `providerOptions` the request carried is not passed on.
 */
function forProvider(providerId: string, request: VideoRequest, choice?: AccountChoice, sceneMedias: Media[] = []): VideoRequest {
  if (providerId !== HIGGSFIELD_MCP_ID) {
    return request;
  }
  const medias: Media[] = [];
  for (const media of [...(choice?.medias ?? []), ...sceneMedias]) {
    if (!medias.some((listed) => listed.value === media.value)) {
      medias.push(media);
    }
  }
  const { providerOptions: _notPassedOn, ...rest } = request;
  return { ...rest, model: choice?.model ?? HIGGSFIELD_MCP_MODEL, ...(medias.length > 0 ? { providerOptions: { medias } } : {}) };
}

/**
 * The `request` of a `/generate` that goes out with the account login, built field by field:
 * the model is the checked `choice` (`auto` unless the body's `account` named another), and of
 * what the caller sent in `request` only the prompt, the clip length and the aspect ratio are
 * taken. Nothing else reaches the tool — no other model, none of the caller's `providerOptions`
 * (the escape hatch belongs to a caller who brings a key, and pays with it). A resolution, a
 * seed and an audio flag have no field there and are dropped. `request.characters` (brief 025)
 * names characters the login holds images of: each becomes its media id (`mediaOf`) — the one
 * way a caller has a say in `medias`. Returns what is wrong, as a string, for a field that is
 * not what it has to be.
 */
function loginRequest(request: Record<string, unknown>, choice: AccountChoice, mediaOf: MediaLookup): VideoRequest | string {
  if (request.imageUrl !== undefined) {
    return "request.imageUrl is not supported when generating with the Higgsfield login (text-to-video only)";
  }
  const named = request.characters === undefined ? [] : characterMedias(request.characters, "request.characters", mediaOf);
  if (typeof named === "string") {
    return named;
  }
  const video: VideoRequest = forProvider(HIGGSFIELD_MCP_ID, { model: HIGGSFIELD_MCP_MODEL, prompt: request.prompt as string }, choice, named);
  if (request.durationSec !== undefined) {
    if (typeof request.durationSec !== "number" || !Number.isFinite(request.durationSec) || request.durationSec <= 0) {
      return "request.durationSec must be a positive number of seconds";
    }
    video.durationSec = request.durationSec;
  }
  if (request.aspectRatio !== undefined) {
    if (!isNonEmptyString(request.aspectRatio)) {
      return "request.aspectRatio must be a non-empty string";
    }
    video.aspectRatio = request.aspectRatio.trim();
  }
  return video;
}

/** A model the account's list does not have. */
const UNKNOWN_MODEL = (model: string): string =>
  `未知的 Higgsfield 模型 ${JSON.stringify(model).slice(0, 120)}：不在 models_explore 的影片模型清單裡。請在設定重新選擇模型，或改用 auto`;
/** A generation that asks for the character reference image when none is held. */
export const NO_CHARACTER_IMAGE = "沒有角色參考圖：請先在設定上傳一張，或取消「生成時使用角色參考圖」";
/** What the account's tools say to a caller when no login is held. */
export const NEED_LOGIN = "請先登入 Higgsfield";
const DEFAULT_MODEL_LIST_TTL_MS = 5 * 60 * 1000;

const MAX_BODY_BYTES = 1024 * 1024;
/**
 * The body of `POST /studio/start` (brief 027) may be larger: it carries a whole text of up to
 * `HIGGSFIELD_MCP_MAX_SCRIPT_CHARS` characters, three bytes each in Chinese, more where JSON escapes one.
 */
const MAX_STUDIO_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SPLIT_TEXT_CHARS = 100_000;
const MAX_BATCH_SCENES = 20;
/** Extra polls a succeeded scene gets while its cost is unsettled (pika bills a little after the clip is done). */
const MAX_COST_POLLS = 10;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

/** Local jobs asked about before a keyless `/split` decides whether local generation is still running. */
const MAX_LOCAL_REFRESH = 40;

/**
 * The Higgsfield account: these answer this machine only — a caller on the loopback interface
 * that also names the server by a loopback host. The login belongs to whoever sits at this
 * machine (the redirect comes back to `127.0.0.1`); a server opened to a LAN does not lend it out.
 */
const ACCOUNT_GET_PATHS: readonly string[] = ["/auth/start", "/auth/status", "/oauth/callback", "/mcp/tools"];
const ACCOUNT_POST_PATHS: readonly string[] = ["/auth/logout"];
/**
 * The tools of the logged-in account (brief 020): its video models, a quote in credits, the
 * credits it has left, and its character reference image. They read — and `/character` writes —
 * through the login, so they are served as a generation by login is (`accountCaller`): to the
 * extension or this server's own page, on this machine, and only while a login is held.
 */
const TOOL_ROUTES: Record<string, readonly string[]> = {
  "/mcp/models": ["GET"],
  "/credits": ["GET"],
  "/quote": ["POST"],
  "/character": ["GET", "POST", "DELETE"],
  // Brief 025: one image per character of a plan, made by Higgsfield (POST — it spends credits), and which are held (GET).
  "/characters/images": ["GET", "POST"],
  // Brief 027: the whole text handed to Higgsfield's Studio — a project, its script, its breakdown; then how that stands; then applying it.
  "/studio/start": ["POST"],
  "/studio/status": ["GET"],
  "/studio/last": ["GET"],
  "/studio/restart": ["POST"],
  "/studio/adopt": ["POST"],
  "/studio/projects": ["GET"],
  "/studio/apply": ["POST"],
  // Brief 028: the clips of a project's breakdown — started once (POST), then asked about (GET).
  "/studio/render": ["GET", "POST"],
  // Brief 030: the finished clips of a render in one MP4 — stitched on this machine (POST), then served from memory (GET).
  "/studio/render/stitch": ["POST"],
  "/studio/render/video": ["GET"],
  // Brief 031: one failed clip of a render, sent again with the prompt the owner corrected (POST — it spends credits).
  "/studio/render/retry": ["POST"],
};
/** The page the browser lands on after the login: nothing may be loaded by it, kept of it, or told by it to another site. */
const CALLBACK_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'",
  "X-Content-Type-Options": "nosniff",
};

const JOB_PATH = /^\/jobs\/([^/]+)(\/video)?$/;
const BATCH_PATH = /^\/batches\/([^/]+)(?:\/(stitch|video))?$/;
const SCENE_PATH = /^\/batches\/([^/]+)\/scenes\/([^/]+)$/;

/**
 * The local generation API: a browser hands over its own provider key per request and the
 * server drives the adapters with it. Nothing listens until the caller calls `.listen()`.
 *
 * Provider keys live only in the in-memory job and batch records; an LLM key is used for its
 * one `/split` call and not kept at all. Keys are never logged, never persisted and never
 * sent back. A local provider (`comfy`) has no key: its record holds `""`. An LLM on this
 * machine (a loopback base URL) needs none either — the fully local path has no key at all.
 * `/split-lazy` makes a scene plan with no LLM whatsoever.
 *
 * A Higgsfield account login (`/auth/*`) is the one thing held for longer than a job: its
 * OAuth tokens, in memory only, under the same rules — never logged, never persisted, never
 * sent back. They are gone when the process ends. While a login is held, a `higgsfield`
 * request without an `apiKey` is generated with it — for a caller on this machine only.
 */
export function createServer(opts: ServerOptions = {}): http.Server {
  const providers = opts.providers ?? defaultProviders(opts.comfy, opts.higgsfield);
  // The checks belong to the built-in adapters: a caller's own `providers` judge their keys themselves.
  const credentialChecks = opts.providers ? {} : DEFAULT_CREDENTIAL_CHECKS;
  const localProviders = new Set(opts.localProviders ?? DEFAULT_LOCAL_PROVIDERS);
  const maxJobs = Math.max(1, opts.maxJobs ?? 100);
  const maxBatches = Math.max(1, opts.maxBatches ?? 20);
  const log = opts.log ?? ((line: string) => console.log(line));
  const llmFetch = opts.llmFetch ?? defaultLlmFetch;
  const oauth = createOAuthClient(opts.oauth);
  /**
   * Generation with the account login, through Higgsfield's MCP server: one adapter for the
   * whole server (its MCP session is reused), there whenever the built-in `higgsfield` adapter
   * is. It asks for the token before every call — refreshed when it is about to end — and
   * holds none itself.
   */
  const account =
    !opts.providers && opts.higgsfield
      ? new HiggsfieldMcpProvider({
          url: opts.mcp?.url ?? HIGGSFIELD_MCP_URL,
          fetch: opts.mcp?.fetch,
          timeoutMs: opts.mcp?.timeoutMs,
          accessToken: async () => {
            try {
              return await oauth.accessToken();
            } catch (err) {
              // No login any more: said the way the popup says it. Anything else (the refresh could not be asked for) passes.
              throw err instanceof OAuthError && err.status === 401 ? new Error(NEED_LOGIN_OR_KEY) : err;
            }
          },
        })
      : undefined;
  const modelListTtlMs = Math.max(0, opts.modelListTtlMs ?? DEFAULT_MODEL_LIST_TTL_MS);
  /** The video models of the login that is held, and when they were read: gone with the login. */
  let accountModels: { at: number; models: HiggsfieldMcpModel[] } | undefined;
  /** The character reference image of the login that is held: gone with the login. Memory only. */
  let character: CharacterImage | undefined;
  /**
   * The images made of a plan's characters for the login that is held (brief 025), by the
   * character's name: gone with the login. Memory only — never on disk, never in a log.
   * Insertion-ordered, so the first entry is the one made longest ago.
   */
  const characterSheets = new Map<string, CharacterSheet>();
  /**
   * The Studio projects made for the login that is held (brief 027), by project id: gone with the
   * login. Memory only. A project id a caller names is only ever looked up here — one this server
   * did not make is not passed on to Higgsfield. Insertion-ordered: the first is the oldest.
   */
  const studioProjects = new Map<string, StudioProject>();
  /** The last project this server made, for the read-only `GET /studio/last` diagnostic. Memory only. */
  let lastStudioProjectId = "";
  /** Bumped whenever a login ends or a new one begins: what was asked of the old one is not kept for the new. */
  let accountEpoch = 0;
  /** Counts the stitched videos made (brief 030), so the one made longest ago can be told. */
  let stitchesMade = 0;
  const stitchDownloadTimeoutMs = Math.max(1, opts.stitchLimits?.downloadTimeoutMs ?? DEFAULT_STITCH_DOWNLOAD_TIMEOUT_MS);
  const stitchMaxClipBytes = Math.max(1, opts.stitchLimits?.maxClipBytes ?? DEFAULT_STITCH_MAX_CLIP_BYTES);
  const stitchMaxFilmBytes = Math.max(1, opts.stitchLimits?.maxFilmBytes ?? DEFAULT_STITCH_MAX_FILM_BYTES);

  /** A login ended, or another began: nothing read from, or uploaded to, the account before is used after. */
  function forgetAccount(): void {
    accountEpoch += 1;
    accountModels = undefined;
    character = undefined;
    characterSheets.clear();
    studioProjects.clear();
    lastStudioProjectId = "";
  }

  /** The media id of the image held for the character `name` — the only thing a name a caller sends is ever turned into. */
  const characterMedia: MediaLookup = (name) => characterSheets.get(name)?.mediaId;

  /**
   * The video models the account can generate with (`models_explore`), read through the login
   * and kept for `modelListTtlMs` — one list per login. Throws when it cannot be read.
   */
  async function modelList(tools: HiggsfieldMcpProvider): Promise<HiggsfieldMcpModel[]> {
    if (accountModels && Date.now() - accountModels.at < modelListTtlMs) {
      return accountModels.models;
    }
    const epoch = accountEpoch;
    const models = await tools.listModels();
    if (epoch === accountEpoch) {
      accountModels = { at: Date.now(), models };
    }
    return models;
  }

  /**
   * The `account` of a body that generates (or quotes) with the login: `{ model?, image? }`,
   * checked. The model is `auto`, or an id of the account's own list — anything else is refused,
   * so no caller's text reaches the tool as a model. `image: true` asks for the character
   * reference image the server holds. Resolves to `undefined` after answering `400` (or `502`
   * when the list could not be read).
   */
  async function accountChoice(input: Record<string, unknown>, tools: HiggsfieldMcpProvider, res: http.ServerResponse): Promise<AccountChoice | undefined> {
    const refuse = (error: string, status = 400): undefined => void sendJson(res, status, { error });
    if (input.account === undefined) {
      return { model: HIGGSFIELD_MCP_MODEL };
    }
    const asked = asRecord(input.account);
    if (!asked) {
      return refuse("account must be an object: { model?, image? }");
    }
    const unknown = Object.keys(asked).find((key) => key !== "model" && key !== "image");
    if (unknown !== undefined) {
      return refuse(`account has no field ${JSON.stringify(unknown).slice(0, 60)}: it takes model and image`);
    }
    if (asked.model !== undefined && !isNonEmptyString(asked.model)) {
      return refuse("account.model must be a non-empty string");
    }
    if (asked.image !== undefined && typeof asked.image !== "boolean") {
      return refuse("account.image must be true or false");
    }
    const choice: AccountChoice = { model: typeof asked.model === "string" ? asked.model.trim() : HIGGSFIELD_MCP_MODEL };
    if (choice.model !== HIGGSFIELD_MCP_MODEL) {
      let models: HiggsfieldMcpModel[];
      try {
        models = await modelList(tools);
      } catch (err) {
        const failure = toolFailure(err, "the model list could not be read");
        return refuse(`the model could not be checked against the account's list: ${failure.error}`, failure.status);
      }
      if (!models.some((model) => model.id === choice.model)) {
        return refuse(UNKNOWN_MODEL(choice.model));
      }
    }
    if (asked.image === true) {
      if (!character) {
        return refuse(NO_CHARACTER_IMAGE);
      }
      choice.medias = [{ value: character.mediaId, role: "image" }];
    }
    return choice;
  }

  /** What a tool of the account says went wrong: free of the tokens, and `401` when it is the login that is gone. */
  function toolFailure(err: unknown, fallback: string): { status: number; error: string } {
    const error = oauth.redact(errorMessage(err, fallback));
    return error === NEED_LOGIN_OR_KEY ? { status: 401, error: NEED_LOGIN } : { status: 502, error };
  }

  /** Insertion-ordered, so the first entry is the oldest job. */
  const jobs = new Map<string, JobRecord>();
  /** Insertion-ordered as well. */
  const batches = new Map<string, BatchRecord>();
  /** The local LLM the last keyless `/split` used: no key in it, and all the unloader has to go by. */
  let lastLocalLlm: LocalLlmHint | undefined;
  /** Keyless `/split` calls that are waiting for the local LLM right now: it is loaded, and busy. */
  let localSplits = 0;
  /** Local generation requests between "unload the LLM" and "the jobs exist": no job shows yet, but the memory is spoken for. */
  let localStarts = 0;
  /**
   * Local jobs this server no longer shows (scene deleted or replaced, batch or job evicted)
   * that had not ended: a clip ComfyUI already has renders to its end regardless.
   */
  let abandonedLocal: JobRecord[] = [];

  /**
   * Before a local provider is given work: get the local LLM out of memory. Returns a function
   * to call once the work has been handed over (or has failed to be); `undefined` when
   * generation may not start — it has then answered `409` or `503`, and nothing must be submitted.
   */
  async function readyForLocal(providerId: string, res: http.ServerResponse): Promise<(() => void) | undefined> {
    if (!localProviders.has(providerId)) {
      return () => {};
    }
    if (localSplits > 0) {
      // Unloading now would pull the model out from under the plan; starting without unloading would load both.
      sendJson(res, 409, {
        error:
          "not started: a scene plan is still being made by the local LLM, which shares its memory with the video model. " +
          "Wait for the plan, then start again.",
      });
      return undefined;
    }
    // From here until the caller is done, a keyless /split is refused: see `split`.
    localStarts += 1;
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        localStarts -= 1;
      }
    };
    if (!opts.llmUnload) {
      return release;
    }
    try {
      await opts.llmUnload(lastLocalLlm);
      return release;
    } catch (err) {
      release();
      sendJson(res, 503, {
        error:
          `not started: the local LLM could not be unloaded first (${errorMessage(err, "no reason given")}). ` +
          "This machine has one memory pool for the LLM and the video model, and it freezes when the pool runs out — " +
          "so nothing was queued. Check that the LLM server is running (or stop it yourself), then try again. " +
          "If no LLM runs on this machine, start the server with LLM_UNLOAD_URL=off.",
      });
      return undefined;
    }
  }

  /**
   * Whether a local provider still has a job that has not ended. Jobs that looked unfinished
   * the last time anyone asked are asked about again first, one at a time, so a batch that
   * finished while nobody was polling does not block anything.
   */
  async function localGenerationRunning(): Promise<boolean> {
    const open = [...abandonedLocal, ...jobs.values()].filter(
      (record) => localProviders.has(record.providerId) && !isTerminal(record.job.status),
    );
    for (const record of open.slice(0, MAX_LOCAL_REFRESH)) {
      try {
        await refreshJob(record);
      } catch {
        // It cannot be asked about: it still counts as running.
      }
    }
    abandonedLocal = abandonedLocal.filter((record) => !isTerminal(record.job.status));
    return open.some((record) => !isTerminal(record.job.status));
  }

  /** `record` is about to drop out of `jobs`: if it is a local job that has not ended, it is still watched. */
  function keepWatching(record: JobRecord): void {
    if (localProviders.has(record.providerId) && !isTerminal(record.job.status) && !abandonedLocal.includes(record)) {
      abandonedLocal.push(record);
    }
  }

  /** The adapter of a record: one of `providers`, built with the record's key — or the account's, which has none. */
  function adapterOf(providerId: string, apiKey: string): VideoProvider {
    return account && providerId === HIGGSFIELD_MCP_ID ? account : providers[providerId](apiKey);
  }

  /**
   * Whether `req` comes from someone the account is lent to: only a caller on this machine that
   * names the server by a loopback host — the same rule as the account routes. A server opened
   * to a LAN does not lend the account out: there, a key is needed.
   *
   * What goes through the login spends, or shows, the account's credits, so a browser caller is
   * held to more than the rest of the server asks: the extension, or a page of this server
   * itself (the test page). A page served by anything else on this machine — another port — is
   * not lent the account. (A caller that is no browser sends no `Origin`: it is a program on
   * this machine, like `curl`.)
   */
  function accountCaller(req: http.IncomingMessage): boolean {
    const host = req.headers.host ?? "";
    if (!isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackUrl(`http://${host}`)) {
      return false;
    }
    const { origin } = req.headers;
    return origin === undefined ? req.headers["sec-fetch-site"] !== "cross-site" : origin.startsWith("chrome-extension://") || origin === `http://${host}`;
  }

  /** Whether `req` may generate with the account login: an `accountCaller`, and only while a login is held. */
  async function loginServes(req: http.IncomingMessage): Promise<boolean> {
    if (!account || !accountCaller(req)) {
      return false;
    }
    if (!(await oauth.status()).authenticated) {
      forgetAccount(); // the login ended on its own (expired, refused): what was kept for it goes too
      return false;
    }
    return true;
  }

  /**
   * The gate of the account's tools (`TOOL_ROUTES`): resolves to the account's adapter for a
   * caller the account is lent to while a login is held — and to `undefined` after answering
   * `403` (not such a caller), `401` (no login) or `501` (a server without the account path).
   * Nothing of the request is read before it has passed.
   */
  async function accountTools(req: http.IncomingMessage, res: http.ServerResponse): Promise<HiggsfieldMcpProvider | undefined> {
    const refuse = (status: number, error: string): undefined => {
      req.resume(); // the body is not wanted; drain it so the client can read the answer
      sendJson(res, status, { error });
      return undefined;
    };
    if (!account) {
      return refuse(501, "this server has no Higgsfield account path (its built-in higgsfield adapter is off)");
    }
    if (!accountCaller(req)) {
      return refuse(403, "the tools of the Higgsfield account are only served to the ViVid extension and to this server's own page, on this machine");
    }
    if (!(await oauth.status()).authenticated) {
      forgetAccount();
      return refuse(401, NEED_LOGIN);
    }
    return account;
  }

  /**
   * A batch by login, submitted together (`generate_video_batch`, in groups of twelve): one job
   * per request, in order — a request the adapter gave no job for is a failed one, never a gap.
   */
  async function submitTogether(tools: HiggsfieldMcpProvider, requests: VideoRequest[]): Promise<Job[]> {
    let made: Job[] = [];
    let failure = "the provider returned no job for this scene";
    try {
      made = await tools.submitBatch(requests);
    } catch (err) {
      failure = errorMessage(err);
    }
    return requests.map((_, at) => made[at] ?? { provider: HIGGSFIELD_MCP_ID, jobId: "", status: "failed", error: failure });
  }

  /** Hand `request` to the provider. Throws on a transport error; a rejected job is a result. */
  async function submitJob(providerId: string, apiKey: string, request: VideoRequest): Promise<JobRecord> {
    const job = await adapterOf(providerId, apiKey).submit(request);
    return { job, apiKey, providerId };
  }

  function storeJob(id: string, record: JobRecord): void {
    jobs.set(id, record);
    while (jobs.size > maxJobs) {
      const oldest = jobs.entries().next().value;
      if (oldest === undefined) {
        break;
      }
      keepWatching(oldest[1]);
      jobs.delete(oldest[0]);
    }
  }

  /**
   * A job nobody will ask about again (its scene was deleted or replaced, its batch evicted).
   * A provider that can drop work it has not started is told so — local generation would
   * otherwise spend minutes on a clip no one can reach. Best effort: never an error.
   */
  function abandonJob(record: JobRecord): void {
    if (isTerminal(record.job.status)) {
      return;
    }
    // Dropping it below only works for a job the provider has not started; one it has runs on.
    keepWatching(record);
    try {
      const provider = adapterOf(record.providerId, record.apiKey) as VideoProvider & {
        cancel?: (job: Job) => unknown;
      };
      if (typeof provider.cancel === "function") {
        Promise.resolve(provider.cancel(record.job)).catch(() => {});
      }
    } catch {
      // The job is gone from this server either way.
    }
  }

  /** Poll the provider and keep the refreshed job. Throws on a transport error. */
  async function refreshJob(record: JobRecord): Promise<void> {
    // Terminal jobs are polled too: pika settles the cost after the clip is done. The one
    // exception is a job the provider rejected at submit without an id: there is nothing to ask.
    const pollable = !(record.job.status === "failed" && record.job.jobId === "");
    if (pollable) {
      record.job = await adapterOf(record.providerId, record.apiKey).poll(record.job);
    }
  }

  /**
   * The `provider` and `apiKey` of a request body, or `undefined` after answering 400.
   * A local provider needs no key, and one that came along is dropped here. A key with a shape
   * of its own (Higgsfield's `KEY_ID:KEY_SECRET`) is refused here when it does not have it.
   *
   * Higgsfield without a key: generated with the account login when this server holds one
   * (`loginServes`) — the answer then names `higgsfield-mcp`, with no key. A key that is sent
   * always wins: it is the caller saying which of the two to use.
   */
  async function readCredentials(
    input: Record<string, unknown>,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<{ providerId: string; apiKey: string } | undefined> {
    const providerId = input.provider;
    if (typeof providerId !== "string" || !Object.hasOwn(providers, providerId)) {
      sendJson(res, 400, { error: `unknown provider (expected one of: ${Object.keys(providers).join(", ")})` });
      return undefined;
    }
    if (localProviders.has(providerId)) {
      return { providerId, apiKey: "" };
    }
    const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (apiKey === "") {
      if (providerId === HIGGSFIELD_ID && (await loginServes(req))) {
        return { providerId: HIGGSFIELD_MCP_ID, apiKey: "" };
      }
      sendJson(res, 400, { error: "apiKey must be a non-empty string" });
      return undefined;
    }
    if (Object.hasOwn(credentialChecks, providerId)) {
      try {
        credentialChecks[providerId](apiKey);
      } catch (err) {
        sendJson(res, 400, { error: redact(errorMessage(err, "apiKey is malformed"), apiKey) });
        return undefined;
      }
    }
    return { providerId, apiKey };
  }

  async function generate(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const credentials = await readCredentials(input, req, res);
    if (!credentials) {
      return;
    }
    const { providerId, apiKey } = credentials;
    const request = asRecord(input.request);
    if (!request) {
      return sendJson(res, 400, { error: "request must be an object" });
    }
    if (!isNonEmptyString(request.model)) {
      return sendJson(res, 400, { error: "request.model must be a non-empty string" });
    }
    if (!isNonEmptyString(request.prompt)) {
      return sendJson(res, 400, { error: "request.prompt must be a non-empty string" });
    }
    // With a key the request is the caller's own to shape. With the login it is the account's: only what the mapping names.
    let video: VideoRequest | string = request as unknown as VideoRequest;
    if (account && providerId === HIGGSFIELD_MCP_ID) {
      const choice = await accountChoice(input, account, res);
      if (!choice) {
        return;
      }
      video = loginRequest(request, choice, characterMedia);
    }
    if (typeof video === "string") {
      return sendJson(res, 400, { error: video });
    }

    const started = await readyForLocal(providerId, res);
    if (!started) {
      return;
    }
    let record: JobRecord;
    const id = randomUUID();
    try {
      record = await submitJob(providerId, apiKey, video);
      storeJob(id, record);
    } catch (err) {
      return sendJson(res, 502, { error: redact(errorMessage(err), apiKey) });
    } finally {
      started();
    }

    const { costUsd: _costUsd, ...view } = jobView(id, record);
    sendJson(res, 201, view);
  }

  async function status(id: string, res: http.ServerResponse): Promise<void> {
    const record = jobs.get(id);
    if (!record) {
      return sendJson(res, 404, { error: "unknown job" });
    }
    try {
      await refreshJob(record);
    } catch (err) {
      return sendJson(res, 502, { error: redact(errorMessage(err), record.apiKey) });
    }
    sendJson(res, 200, jobView(id, record));
  }

  /** `download` asks for a save-as answer; the default plays inline. Same bytes either way. */
  async function video(id: string, res: http.ServerResponse, download: boolean): Promise<void> {
    const record = jobs.get(id);
    if (!record) {
      return sendJson(res, 404, { error: "unknown job" });
    }
    if (record.job.status !== "succeeded") {
      return sendJson(res, 409, { error: "not ready" });
    }
    let bytes: Uint8Array;
    try {
      bytes = await adapterOf(record.providerId, record.apiKey).fetch(record.job);
    } catch (err) {
      return sendJson(res, 502, { error: redact(errorMessage(err), record.apiKey) });
    }
    // `id` is one of our own UUIDs here (the lookup above matched), so it is header-safe.
    send(res, 200, "video/mp4", bytes, download ? { "Content-Disposition": `attachment; filename="vivid-${id}.mp4"` } : {});
  }

  /** `POST /split`: one LLM call turns the text into a scene plan. The LLM key is not kept. */
  async function split(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const { text, targetScenes, mature } = input;
    if (!isNonEmptyString(text) || text.length > MAX_SPLIT_TEXT_CHARS) {
      return sendJson(res, 400, { error: `text must be a string of 1 to ${MAX_SPLIT_TEXT_CHARS} characters` });
    }
    const llm = readLlm(input, res);
    if (!llm) {
      return;
    }
    if (targetScenes !== undefined && !(Number.isInteger(targetScenes) && (targetScenes as number) > 0)) {
      return sendJson(res, 400, { error: "targetScenes must be a positive integer" });
    }
    if (mature !== undefined && mature !== "adapt" && mature !== "off") {
      return sendJson(res, 400, { error: 'mature must be "adapt" or "off"' });
    }
    const local = isLoopbackUrl(llm.baseUrl);
    if (local) {
      // An LLM on this machine shares its memory with local video generation: not both at once.
      // Counted before the first await, so a generation request arriving meanwhile sees it
      // (`readyForLocal`), and one that is already past its own check is seen here.
      localSplits += 1;
    }
    try {
      if (local) {
        if (localStarts > 0 || (await localGenerationRunning())) {
          return sendJson(res, 409, {
            error:
              "local video generation is still running: the local LLM would load into the same memory pool. " +
              "Wait until the clips have finished, then make the scene plan.",
          });
        }
        lastLocalLlm = { baseUrl: llm.baseUrl, model: llm.model };
      }
      let plan: ScenePlan;
      try {
        plan = await splitScenes(text, llm, llmFetch, {
          targetScenes: targetScenes as number | undefined,
          mature: mature as MatureMode | undefined,
          timeoutMs: opts.llmTimeoutMs,
        });
      } catch (err) {
        return sendJson(res, 502, { error: redact(errorMessage(err, "LLM request failed"), llm.apiKey) });
      }
      // Brief 025: the recurring characters, when the LLM listed them (each scene then names those seen in it).
      sendJson(res, 200, { style: plan.style, scenes: plan.scenes, ...(plan.characters ? { characters: plan.characters } : {}) });
    } finally {
      if (local) {
        localSplits -= 1;
      }
    }
  }

  /**
   * `POST /split-lazy`: the scene plan without an LLM — the text itself, cut into scenes on
   * this server. No key is read, nothing is called, and no memory is shared with a video
   * model, so it is never refused for local generation's sake. Answers like `/split`.
   */
  async function splitLazy(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const { text, maxScenes, charsPerScene } = input;
    if (!isNonEmptyString(text) || text.length > MAX_SPLIT_TEXT_CHARS) {
      return sendJson(res, 400, { error: `text must be a string of 1 to ${MAX_SPLIT_TEXT_CHARS} characters` });
    }
    // Any count may be asked for; the plan never has more than `LAZY_MAX_SCENES`.
    if (maxScenes !== undefined && !(Number.isInteger(maxScenes) && (maxScenes as number) > 0)) {
      return sendJson(res, 400, { error: "maxScenes must be a positive integer" });
    }
    const { min, max } = LAZY_CHARS_PER_SCENE_RANGE;
    if (charsPerScene !== undefined && !(Number.isInteger(charsPerScene) && (charsPerScene as number) >= min && (charsPerScene as number) <= max)) {
      return sendJson(res, 400, { error: `charsPerScene must be an integer from ${min} to ${max}` });
    }
    const plan = lazySplit(text, { maxScenes: maxScenes as number | undefined, charsPerScene: charsPerScene as number | undefined });
    if (plan.scenes.length === 0) {
      return sendJson(res, 400, { error: "text has nothing to make a scene from: only markup or white space" });
    }
    sendJson(res, 200, { style: plan.style, scenes: plan.scenes });
  }

  /** `POST /batches`: submit one job per scene, in order. */
  async function createBatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const credentials = await readCredentials(input, req, res);
    if (!credentials) {
      return;
    }
    const { providerId, apiKey } = credentials;
    // Scenes carry no model of their own: the batch names one, or the provider's default applies.
    const model = input.model === undefined ? DEFAULT_MODELS[providerId] : input.model;
    if (!isNonEmptyString(model)) {
      return sendJson(res, 400, { error: "model must be a non-empty string" });
    }
    // By login: the model and the reference image are the account's — checked, then put on every scene —
    // and a scene may name characters the login holds images of (brief 025). By key, a scene names none.
    const together = account && providerId === HIGGSFIELD_MCP_ID ? account : undefined;
    const scenesRead = readScenes(input, res, model.trim(), together ? characterMedia : undefined);
    if (!scenesRead) {
      return;
    }
    let requests = scenesRead.map((scene) => scene.request);
    const epoch = accountEpoch;
    if (together) {
      const choice = await accountChoice(input, together, res);
      if (!choice) {
        return;
      }
      requests = scenesRead.map((scene) => forProvider(providerId, scene.request, choice, scene.medias));
    }

    // The whole batch or none of it: without the LLM out of memory, no scene is queued.
    const started = await readyForLocal(providerId, res);
    if (!started) {
      return;
    }
    const scenes: SceneRecord[] = [];
    try {
      // By login the scenes go out together, twelve to a call; every other provider takes them one by one.
      const made = together ? await submitTogether(together, requests) : undefined;
      for (const [at, request] of requests.entries()) {
        let record: JobRecord;
        if (made) {
          record = { job: made[at], apiKey, providerId };
        } else {
          try {
            record = await submitJob(providerId, apiKey, request);
          } catch (err) {
            // A transport failure costs this scene only: it is failed (and can be regenerated later).
            const job: Job = { provider: providerId, jobId: "", status: "failed", error: errorMessage(err) };
            record = { job, apiKey, providerId };
          }
        }
        const scene: SceneRecord = { id: randomUUID(), request, record, costPolls: 0 };
        storeJob(scene.id, record);
        scenes.push(scene);
      }
    } finally {
      started();
    }

    const id = randomUUID();
    batches.set(id, { providerId, apiKey, scenes, revision: 0, ...(together ? { accountEpoch: epoch } : {}) });
    while (batches.size > maxBatches) {
      const oldest = batches.entries().next().value;
      if (oldest === undefined) {
        break;
      }
      for (const scene of oldest[1].scenes) {
        abandonJob(scene.record);
        jobs.delete(scene.id);
      }
      batches.delete(oldest[0]);
    }
    sendJson(res, 201, { id, scenes: scenes.map((scene) => sceneView(scene, false)) });
  }

  /** `GET /batches/{id}`: refresh the scenes that can still change, then report all of them. */
  async function batchStatus(id: string, res: http.ServerResponse): Promise<void> {
    const batch = batches.get(id);
    if (!batch) {
      return sendJson(res, 404, { error: "unknown batch" });
    }
    const reportsCost = adapterOf(batch.providerId, batch.apiKey).capabilities.reportsCost;
    const due = batch.scenes.filter((scene) => {
      const { job } = scene.record;
      if (!isTerminal(job.status)) {
        return true;
      }
      // A finished scene is asked again only while its cost is unsettled, and only a few times.
      const awaitsCost =
        job.status === "succeeded" && job.costUsd === undefined && reportsCost && scene.costPolls < MAX_COST_POLLS;
      if (awaitsCost) {
        scene.costPolls += 1;
      }
      return awaitsCost;
    });
    // Every due scene is polled even when one poll fails; the first failure is the answer then.
    // Cloud scenes are asked side by side; local ones in turn — one machine, one job at a time.
    const polls = localProviders.has(batch.providerId)
      ? await settleInTurn(due.map((scene) => () => refreshJob(scene.record)))
      : await Promise.allSettled(due.map((scene) => refreshJob(scene.record)));
    for (const poll of polls) {
      if (poll.status === "rejected") {
        return sendJson(res, 502, { error: redact(errorMessage(poll.reason), batch.apiKey) });
      }
    }
    const statuses = batch.scenes.map((scene) => scene.record.job.status);
    sendJson(res, 200, {
      id,
      // `failed` = no scene succeeded (a batch whose scenes were all deleted counts as that too).
      status: !statuses.every(isTerminal) ? "running" : statuses.includes("succeeded") ? "done" : "failed",
      scenes: batch.scenes.map((scene) => sceneView(scene, true)),
      stitched: batch.stitched !== undefined,
    });
  }

  /** `POST /batches/{id}/stitch`: download the finished clips and concatenate them. */
  async function stitch(id: string, res: http.ServerResponse): Promise<void> {
    const batch = batches.get(id);
    if (!batch) {
      return sendJson(res, 404, { error: "unknown batch" });
    }
    if (!batch.scenes.every((scene) => isTerminal(scene.record.job.status))) {
      return sendJson(res, 409, { error: "not ready: scenes are still generating" });
    }
    const finished = batch.scenes.filter((scene) => scene.record.job.status === "succeeded");
    if (finished.length === 0) {
      return sendJson(res, 409, { error: "nothing to stitch: no scene succeeded" });
    }
    const { revision } = batch;

    const clips: Uint8Array[] = [];
    try {
      const provider = adapterOf(batch.providerId, batch.apiKey);
      for (const scene of finished) {
        clips.push(await provider.fetch(scene.record.job));
      }
    } catch (err) {
      return sendJson(res, 502, { error: redact(errorMessage(err), batch.apiKey) });
    }

    let bytes: Uint8Array;
    let workDir: string | undefined;
    try {
      workDir = await mkdtemp(join(os.tmpdir(), "vivid-stitch-"));
      bytes = await stitchClips(clips, workDir, opts.ffmpeg);
    } catch (err) {
      if (err instanceof FfmpegMissingError) {
        return sendJson(res, 501, { error: err.message });
      }
      return sendJson(res, 502, { error: redact(errorMessage(err, "stitching failed"), batch.apiKey) });
    } finally {
      if (workDir !== undefined) {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    // A scene replaced or removed (or the batch evicted) meanwhile: this cut is already stale.
    if (batch.revision !== revision || batches.get(id) !== batch) {
      return sendJson(res, 409, { error: "the batch changed while stitching — stitch again" });
    }
    batch.stitched = bytes;
    sendJson(res, 200, { ok: true, scenes: finished.length, bytes: bytes.byteLength });
  }

  function batchVideo(id: string, res: http.ServerResponse, download: boolean): void {
    const batch = batches.get(id);
    if (!batch) {
      return sendJson(res, 404, { error: "unknown batch" });
    }
    if (!batch.stitched) {
      return sendJson(res, 409, { error: "not stitched" });
    }
    // `id` is one of our own UUIDs here (the lookup above matched), so it is header-safe.
    const extra = download ? { "Content-Disposition": `attachment; filename="vivid-batch-${id}.mp4"` } : {};
    send(res, 200, "video/mp4", batch.stitched, extra);
  }

  /** `POST /batches/{id}/scenes/{sceneId}`: generate the scene again, optionally with a new prompt. */
  async function regenerateScene(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    batchId: string,
    sceneId: string,
  ): Promise<void> {
    const batch = batches.get(batchId);
    if (!batch) {
      return sendJson(res, 404, { error: "unknown batch" });
    }
    const scene = batch.scenes.find((candidate) => candidate.id === sceneId);
    if (!scene) {
      return sendJson(res, 404, { error: "unknown scene" });
    }
    const input = await readJsonObject(req, res, true);
    if (!input) {
      return;
    }
    const prompt = input.prompt === undefined ? scene.request.prompt : input.prompt;
    if (!isNonEmptyString(prompt)) {
      return sendJson(res, 400, { error: "prompt must be a non-empty string" });
    }
    const request: VideoRequest = { ...scene.request, prompt };
    if (batch.accountEpoch !== undefined && batch.accountEpoch !== accountEpoch) {
      // The login this batch was made with is gone, and its reference image with it: the media id is not sent for another login.
      delete request.providerOptions;
    }

    const started = await readyForLocal(batch.providerId, res);
    if (!started) {
      return; // nothing was replaced
    }
    let record: JobRecord;
    try {
      try {
        record = await submitJob(batch.providerId, batch.apiKey, request);
      } catch (err) {
        // Nothing was replaced: the scene keeps its job and the batch its stitched video.
        return sendJson(res, 502, { error: redact(errorMessage(err), batch.apiKey) });
      }
      if (batches.get(batchId) !== batch || !batch.scenes.includes(scene)) {
        abandonJob(record); // deleted or evicted while submitting: the new job has no scene to belong to
        return sendJson(res, 404, { error: "unknown scene" });
      }
      abandonJob(scene.record); // the job being replaced, if it had not finished
      scene.request = request;
      scene.record = record;
      scene.costPolls = 0;
      storeJob(scene.id, record);
    } finally {
      started();
    }
    invalidateStitch(batch);
    sendJson(res, 200, sceneView(scene, false));
  }

  function deleteScene(res: http.ServerResponse, batchId: string, sceneId: string): void {
    const batch = batches.get(batchId);
    if (!batch) {
      return sendJson(res, 404, { error: "unknown batch" });
    }
    const index = batch.scenes.findIndex((candidate) => candidate.id === sceneId);
    if (index === -1) {
      return sendJson(res, 404, { error: "unknown scene" });
    }
    abandonJob(batch.scenes[index].record);
    batch.scenes.splice(index, 1);
    jobs.delete(sceneId);
    invalidateStitch(batch);
    sendJson(res, 200, { ok: true });
  }

  /**
   * `GET /models`: the supported model families, which of them are on disk, and the download
   * that is running (or how the last one ended). Without a models directory the list is still
   * given — nothing is known to be installed, and nothing can be downloaded.
   */
  async function listModels(res: http.ServerResponse): Promise<void> {
    const loader = opts.models;
    if (!loader) {
      const families = MODEL_FAMILIES.map((family) => ({
        id: family.id,
        label: family.label,
        repos: family.repos,
        totalBytes: family.files.reduce((sum, file) => sum + file.bytes, 0),
      }));
      return sendJson(res, 200, { configured: false, families, download: null });
    }
    let families: unknown;
    try {
      families = await loader.status();
    } catch (err) {
      return sendJson(res, err instanceof ModelLoaderError ? err.status : 500, { error: errorMessage(err, "cannot read the models directory") });
    }
    sendJson(res, 200, { configured: true, modelsDir: loader.modelsDir, families, download: loader.snapshot() ?? null });
  }

  /** `POST /models/download` `{url}`: start downloading the model a Hugging Face link means. */
  async function downloadModel(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const loader = opts.models;
    if (!loader) {
      return sendJson(res, 501, {
        error: "model downloads are not set up: start the server with COMFY_MODELS_DIR=<ComfyUI>/models",
      });
    }
    try {
      const download = await loader.start(input.url);
      // 202: under way. 200: every file was already there — nothing was fetched.
      sendJson(res, download.status === "downloading" ? 202 : 200, { download });
    } catch (err) {
      if (err instanceof ModelLoaderError) {
        return sendJson(res, err.status, { error: err.message });
      }
      sendJson(res, 500, { error: errorMessage(err, "the download could not be started") });
    }
  }

  /** `DELETE /models/download`: stop the running download; what has arrived is kept for the next attempt. */
  async function cancelDownload(res: http.ServerResponse): Promise<void> {
    const loader = opts.models;
    const cancelled = loader ? await loader.cancel() : false;
    sendJson(res, 200, { ok: true, cancelled, download: loader?.snapshot() ?? null });
  }

  /**
   * `GET /mcp/models`: the video models the account can generate with, as `{ id, purpose }` —
   * plus `promptMax`, the longest prompt the model takes, for a model that reports one — and the
   * default, `auto`.
   */
  async function accountModelList(tools: HiggsfieldMcpProvider, res: http.ServerResponse): Promise<void> {
    try {
      sendJson(res, 200, { default: HIGGSFIELD_MCP_MODEL, models: await modelList(tools) });
    } catch (err) {
      const { status, error } = toolFailure(err, "the model list could not be read");
      sendJson(res, status, { error });
    }
  }

  /**
   * `POST /quote` `{ scenes, account? }`: what generating these scenes with the login would cost,
   * in Higgsfield credits (`estimate_video_cost`) — never USD, and no price is made of it.
   * Nothing is submitted. The scenes and `account` are read as `/batches` reads them; one
   * estimate is asked per distinct clip length and number of reference images (a scene's cost is
   * taken not to depend on its words, nor on which images they are).
   */
  async function quote(req: http.IncomingMessage, res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const scenes = readScenes(input, res, HIGGSFIELD_MCP_MODEL, characterMedia);
    if (!scenes) {
      return;
    }
    const choice = await accountChoice(input, tools, res);
    if (!choice) {
      return;
    }
    const lengths = new Map<string, { request: VideoRequest; count: number }>();
    for (const scene of scenes) {
      const request = forProvider(HIGGSFIELD_MCP_ID, scene.request, choice, scene.medias);
      const kind = `${request.durationSec}|${(request.providerOptions?.medias as Media[] | undefined)?.length ?? 0}`;
      const entry = lengths.get(kind);
      if (entry) {
        entry.count += 1;
      } else {
        lengths.set(kind, { request, count: 1 });
      }
    }
    let credits = 0;
    try {
      for (const { request, count } of lengths.values()) {
        credits += (await tools.estimateCredits(request)) * count;
      }
    } catch (err) {
      const { status, error } = toolFailure(err, "the quote could not be read");
      return sendJson(res, status, { error });
    }
    sendJson(res, 200, { credits: Math.round(credits * 10_000) / 10_000, scenes: scenes.length });
  }

  /** `GET /credits`: the credits the account has left (`balance`). */
  async function credits(tools: HiggsfieldMcpProvider, res: http.ServerResponse): Promise<void> {
    try {
      sendJson(res, 200, { credits: await tools.balance() });
    } catch (err) {
      const { status, error } = toolFailure(err, "the balance could not be read");
      sendJson(res, status, { error });
    }
  }

  /** What the browser is told of the character reference image: that there is one, its type and size — not its media id. */
  function characterView(): Record<string, unknown> {
    return character ? { present: true, type: character.type, bytes: character.bytes } : { present: false };
  }

  /**
   * `POST /character`: the request body is the image — `Content-Type: image/*`, at most 10 MB.
   * It is handed to Higgsfield (`media_upload`, a PUT of the bytes, `media_confirm`) and what is
   * kept is the media id it answers with, for as long as the login lasts. The bytes are in
   * memory for the upload only, and never on disk.
   */
  async function uploadCharacter(req: http.IncomingMessage, res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (!/^image\/[a-z0-9][a-z0-9.+-]*$/.test(type)) {
      req.resume();
      return sendJson(res, 415, { error: "the character reference must be an image: send its bytes with Content-Type: image/*" });
    }
    const bytes = await readBytes(req, HIGGSFIELD_MCP_MAX_IMAGE_BYTES);
    if (bytes === undefined) {
      return sendJson(res, 413, { error: `the character reference image is too large (limit ${HIGGSFIELD_MCP_MAX_IMAGE_BYTES / (1024 * 1024)} MB)` });
    }
    if (bytes.byteLength === 0) {
      return sendJson(res, 400, { error: "the character reference image is empty" });
    }
    const epoch = accountEpoch;
    let mediaId: string;
    try {
      mediaId = await tools.uploadImage(bytes, type, `character.${type.slice("image/".length).replace(/[^a-z0-9]/g, "").slice(0, 8) || "img"}`);
    } catch (err) {
      const { status, error } = toolFailure(err, "the image could not be uploaded");
      return sendJson(res, status, { error });
    }
    if (epoch !== accountEpoch) {
      // Uploaded to the account that was logged in when it began: not this one's to use.
      return sendJson(res, 409, { error: "the Higgsfield login changed while the image was uploading: upload it again" });
    }
    character = { mediaId, type, bytes: bytes.byteLength };
    sendJson(res, 201, characterView());
  }

  /** What the browser is told of the character images that are held: each name and where its image is served — for a thumbnail. */
  function heldCharacterImages(): Record<string, unknown>[] {
    return [...characterSheets].map(([name, sheet]) => ({ name, imageUrl: sheet.imageUrl }));
  }

  /**
   * `POST /characters/images` `{ characters: [{ name, description }] }` (brief 025): one image
   * per character, made by Higgsfield with the login — which spends its credits. For each, in
   * turn: `generate_image` (model `auto`, a reference-sheet prompt from the description), then
   * `media_import_url` for the image it answers with; the media id is kept under the character's
   * name, in memory, for as long as the login lasts. Answers `{ characters: [{ name, mediaId,
   * imageUrl }] }`, in the order asked.
   *
   * A character whose image could not be made, or could not be imported, is answered as
   * `{ name, error }` — no id is made up for it, nothing is kept for it (an image held for that
   * name from before stays), and the others still go. When none came of it at all the answer is
   * `502` with the first reason. A login that ended on the way stops it (`401`), and one that
   * changed on the way keeps nothing (`409`).
   */
  async function makeCharacterImages(req: http.IncomingMessage, res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const refuse = (error: string): void => sendJson(res, 400, { error });
    const list = input.characters;
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_PLAN_CHARACTERS) {
      return refuse(`characters must be an array of 1 to ${MAX_PLAN_CHARACTERS} characters: [{ name, description }]`);
    }
    const asked: { name: string; description: string }[] = [];
    for (const [i, entry] of list.entries()) {
      const record = asRecord(entry);
      if (!record) {
        return refuse(`characters[${i}] must be an object: { name, description }`);
      }
      // A media id, a URL, a prompt of the caller's own: there is no field for any of them.
      const unknown = Object.keys(record).find((key) => key !== "name" && key !== "description");
      if (unknown !== undefined) {
        return refuse(`characters[${i}] has no field ${JSON.stringify(unknown).slice(0, 60)}: it takes name and description`);
      }
      if (!isNonEmptyString(record.name) || record.name.trim().length > MAX_CHARACTER_NAME_CHARS) {
        return refuse(`characters[${i}].name must be a non-empty string of at most ${MAX_CHARACTER_NAME_CHARS} characters`);
      }
      if (!isNonEmptyString(record.description) || record.description.length > MAX_CHARACTER_DESCRIPTION_CHARS) {
        return refuse(`characters[${i}].description must be a non-empty string of at most ${MAX_CHARACTER_DESCRIPTION_CHARS} characters`);
      }
      const name = record.name.trim();
      if (asked.some((character) => character.name === name)) {
        return refuse(`characters[${i}].name repeats ${JSON.stringify(name).slice(0, 100)}: each character once`);
      }
      asked.push({ name, description: record.description.trim() });
    }

    const epoch = accountEpoch;
    const changed = (): void => sendJson(res, 409, { error: "the Higgsfield login changed while the character images were being made: make them again" });
    const results: Record<string, unknown>[] = [];
    let made = 0;
    let firstFailure = "";
    for (const [i, { name, description }] of asked.entries()) {
      let sheet: CharacterSheet;
      try {
        const imageUrl = await tools.generateImage(characterSheetPrompt(description));
        const mediaId = await tools.importImage(imageUrl, `character-${i + 1}.png`);
        sheet = { mediaId, imageUrl };
      } catch (err) {
        const failure = toolFailure(err, "the character image could not be made");
        if (failure.status === 401) {
          return sendJson(res, 401, { error: failure.error }); // the login is gone: the rest cannot be made either
        }
        if (epoch !== accountEpoch) {
          return changed();
        }
        firstFailure ||= failure.error;
        results.push({ name, error: failure.error });
        continue;
      }
      if (epoch !== accountEpoch) {
        // Made with, and imported into, the account that was logged in when it began: not this one's to use.
        return changed();
      }
      characterSheets.delete(name); // made again: it is the newest now
      characterSheets.set(name, sheet);
      while (characterSheets.size > MAX_HELD_CHARACTER_IMAGES) {
        const oldest = characterSheets.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        characterSheets.delete(oldest);
      }
      made += 1;
      results.push({ name, mediaId: sheet.mediaId, imageUrl: sheet.imageUrl });
    }
    if (made === 0) {
      return sendJson(res, 502, { error: firstFailure, characters: results });
    }
    sendJson(res, 200, { characters: results });
  }

  /** What the browser is told of a breakdown: its status, its characters and episodes, its id — and why it failed, when Higgsfield says. */
  function breakdownView(breakdown: HiggsfieldMcpBreakdown): Record<string, unknown> {
    return {
      status: breakdown.status === "" ? STUDIO_PENDING : breakdown.status,
      characters: breakdown.characters,
      episodes: breakdown.episodes,
      breakdownId: breakdown.id,
      ...(breakdown.error === undefined ? {} : { error: breakdown.error }),
    };
  }

  /** Keep `project` as the last Studio project of the login; of more than `MAX_HELD_STUDIO_PROJECTS`, the one held longest goes. */
  function holdStudioProject(projectId: string, project: StudioProject): void {
    studioProjects.set(projectId, project);
    lastStudioProjectId = projectId;
    while (studioProjects.size > MAX_HELD_STUDIO_PROJECTS) {
      const oldest = studioProjects.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      studioProjects.delete(oldest);
    }
  }

  /**
   * `POST /studio/start` `{ text, name? }` (brief 027): hand the whole text to Higgsfield's Studio.
   * In turn: the workspace the account has selected (`list_workspaces`), a new `cinematic_studio`
   * project in it (`create_project`, with an idempotency key made here and held only until that
   * call has returned), the text written into it as it is (`update_project_script`, `write` — one
   * call, no cutting, no storyboard of this server's, nothing added), and its breakdown started
   * (`start_breakdown`). Answers `201 { projectId, workspaceId, studioUrl, breakdownId }`.
   *
   * The body takes `text` and `name` and nothing else: a workspace or a project is never the
   * caller's to name. The text is held for the one write and kept nowhere — not in memory after
   * it, never on disk, never in a log. What is kept is the project's ids, for as long as the login lasts.
   */
  async function studioStart(req: http.IncomingMessage, res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
    const input = await readJsonObject(req, res, false, MAX_STUDIO_BODY_BYTES);
    if (!input) {
      return;
    }
    const refuse = (error: string, status = 400): void => sendJson(res, status, { error });
    const unknown = Object.keys(input).find((key) => key !== "text" && key !== "name");
    if (unknown !== undefined) {
      return refuse(`the body has no field ${JSON.stringify(unknown).slice(0, 60)}: it takes text and name — the workspace and the project are the server's to choose`);
    }
    const { text } = input;
    if (!isNonEmptyString(text)) {
      return refuse("text must be a non-empty string: the whole text to hand to Higgsfield Studio");
    }
    if (text.length > HIGGSFIELD_MCP_MAX_SCRIPT_CHARS) {
      return refuse(`text is too long for Higgsfield Studio: it has ${text.length} characters, the limit is ${HIGGSFIELD_MCP_MAX_SCRIPT_CHARS}`, 413);
    }
    if (input.name !== undefined && (!isNonEmptyString(input.name) || input.name.trim().length > HIGGSFIELD_MCP_MAX_PROJECT_NAME_CHARS)) {
      return refuse(`name must be a non-empty string of at most ${HIGGSFIELD_MCP_MAX_PROJECT_NAME_CHARS} characters (or left out)`);
    }
    const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : `ViVid ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;

    const epoch = accountEpoch;
    const changed = (): void => sendJson(res, 409, { error: "the Higgsfield login changed while the text was being handed to Studio: start again" });
    let step = "the selected workspace could not be read";
    let made: { projectId: string; studioUrl: string } | undefined;
    try {
      const workspace = await tools.selectedWorkspace();
      step = "the Studio project could not be created";
      // Made here, for this one request, and gone when the call has returned: a retry inside it carries the same key.
      const project = await tools.createStudioProject(name, workspace, randomUUID());
      made = { projectId: project.projectId, studioUrl: project.studioUrl };
      step = "the text could not be written into the Studio project";
      await tools.writeProjectScript(project.workspaceId, project.projectId, text);
      step = "the breakdown could not be started";
      const breakdownId = await tools.startBreakdown(project.workspaceId, project.projectId);
      if (epoch !== accountEpoch) {
        // Made in the account that was logged in when it began: not this one's to ask about.
        return changed();
      }
      holdStudioProject(project.projectId, {
        workspaceId: project.workspaceId,
        studioUrl: project.studioUrl,
        breakdownId,
        readyBreakdownId: "",
        ...(project.defaultFolderId === undefined ? {} : { defaultFolderId: project.defaultFolderId }),
      });
      sendJson(res, 201, { projectId: project.projectId, workspaceId: project.workspaceId, studioUrl: project.studioUrl, breakdownId });
    } catch (err) {
      const failure = toolFailure(err, step);
      if (failure.status === 401) {
        return sendJson(res, 401, { error: failure.error });
      }
      if (epoch !== accountEpoch) {
        return changed();
      }
      // A project that exists but was not finished is said, with where to find it: starting again makes another.
      const left = made ? ` — the project ${JSON.stringify(name)} was created at Higgsfield and is left as it is; starting again makes a new one` : "";
      sendJson(res, failure.status, { error: `${step}: ${failure.error}${left}`, ...(made && made.studioUrl !== "" ? { studioUrl: made.studioUrl } : {}) });
    }
  }

  /** The Studio project a caller names — one this server made for the login that is held — or `undefined` after answering `400` or `404`. */
  function studioProject(id: unknown, res: http.ServerResponse): StudioProject | undefined {
    if (!isNonEmptyString(id)) {
      sendJson(res, 400, { error: "the Studio project is not named: its id, as POST /studio/start answered it" });
      return undefined;
    }
    const project = studioProjects.get(id);
    if (!project) {
      sendJson(res, 404, { error: "unknown Studio project: this server holds only the projects it made for the current Higgsfield login (they are forgotten on logout and on restart)" });
    }
    return project;
  }

  /** `GET /studio/projects`: names and ids of this account's Studio projects, for the panel's switcher. */
   async function studioProjectList(res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
     try {
       const workspaceId = await tools.selectedWorkspace();
       const projects = await tools.studioProjects(workspaceId);
       // Never fabricate a Studio address: a wrong one is worse than no "open in Studio" button.
       sendJson(res, 200, { projects });
     } catch (err) {
       const { status, error } = toolFailure(err, "the projects could not be listed");
       sendJson(res, status, { error });
     }
   }

   /**
    * `POST /studio/adopt` `{ projectId, studioUrl?, defaultFolderId? }`: register a project that
    * exists at Higgsfield — one this server made before it restarted, or one picked from
    * `GET /studio/projects`. Reading `get_project_script` proves Higgsfield knows it for the login
    * that is held; a project it does not answer for is not registered. Nothing is written,
    * applied, generated or bought.
    *
    * `defaultFolderId` (brief 029) is the folder `list_projects` named for the project, as the
    * picker read it: kept on the record (`listedFolderId`), it is where `/studio/render` places
    * the project's clips when neither `create_project` nor Higgsfield's state names the folder.
    * It is taken as a plain id or not at all, and never made up — a project loaded without one is
    * rendered only if Higgsfield's state names its folder. It comes from the caller, so it never
    * replaces a folder this server was told by Higgsfield itself.
    *
    * A project this server already holds stays the same record: the folder it knew and the clips
    * it started are kept, so loading a project again is not a way to generate it twice.
    */
   async function studioAdopt(req: http.IncomingMessage, res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
     const input = await readJsonObject(req, res);
     if (!input) {
       return;
     }
     const projectId = input.projectId;
     const plainId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
     if (typeof projectId !== "string" || !plainId.test(projectId)) {
       return sendJson(res, 400, { error: "projectId must be a plain project id: the one /studio/start answered" });
     }
     let studioUrl = "";
     if (typeof input.studioUrl === "string" && input.studioUrl !== "") {
       try {
         const parsed = new URL(input.studioUrl);
         if (parsed.protocol !== "https:" || !(parsed.hostname === "higgsfield.ai" || parsed.hostname.endsWith(".higgsfield.ai"))) {
           throw new Error("not a Higgsfield https address");
         }
         studioUrl = parsed.href;
       } catch {
         return sendJson(res, 400, { error: "studioUrl, when given, must be the https Higgsfield address /studio/start answered" });
       }
     }
     let folderId: string | undefined;
     if (input.defaultFolderId !== undefined && input.defaultFolderId !== "") {
       // An id and nothing else: it becomes the `folder_id` of every clip of the project.
       if (typeof input.defaultFolderId !== "string" || !plainId.test(input.defaultFolderId)) {
         return sendJson(res, 400, { error: "defaultFolderId, when given, must be a plain folder id: the default_folder_id GET /studio/projects listed for the project" });
       }
       folderId = input.defaultFolderId;
     }
     const epoch = accountEpoch;
     try {
       const workspaceId = await tools.selectedWorkspace();
       const state = await tools.studioState(workspaceId, projectId);
       if (state.state.project_id !== projectId) {
         return sendJson(res, 404, { error: "Higgsfield does not know that project for this login: nothing was registered" });
       }
       if (epoch !== accountEpoch) {
         // Read in the account that was logged in when it began: not this one's to register.
         return sendJson(res, 409, { error: "the Higgsfield login changed while the project was being read: nothing was registered" });
       }
       const breakdown = state.state.breakdown && typeof state.state.breakdown === "object" ? state.state.breakdown as Record<string, unknown> : {};
       const breakdownId = typeof breakdown.id === "string" && plainId.test(breakdown.id) ? breakdown.id : "";
       const ready = breakdown.status === "ready" && breakdownId !== "";
       // The record this server holds for the project stays the one it is — a render on its way writes into it.
       const held = studioProjects.get(projectId);
       const project: StudioProject = held !== undefined && held.workspaceId === workspaceId ? held : { workspaceId, studioUrl: "", breakdownId: "", readyBreakdownId: "" };
       if (studioUrl !== "") {
         project.studioUrl = studioUrl;
       }
       project.breakdownId = breakdownId;
       project.readyBreakdownId = ready ? breakdownId : "";
       project.adopted = true;
       if (folderId !== undefined) {
         project.listedFolderId = folderId;
       }
       holdStudioProject(projectId, project);
       sendJson(res, 200, { projectId, workspaceId, studioUrl: project.studioUrl, breakdownId, status: typeof breakdown.status === "string" ? breakdown.status : "pending", scriptChars: state.script.chars });
     } catch (err) {
       const { status, error } = toolFailure(err, "the project could not be re-registered");
       sendJson(res, status, { error });
     }
   }

   /** `POST /studio/restart`: ask Higgsfield to supersede a stuck analysis of the last project.
   * The tool's own contract allows `start_breakdown` to replace an active analysis; the script is
   * already on the server side, so nothing is re-uploaded and no generation is started.
   */
  async function studioRestart(res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
    const project = studioProjects.get(lastStudioProjectId);
    if (!project) {
      return sendJson(res, 404, { error: "this server holds no Studio project to re-analyse" });
    }
    try {
      const breakdownId = await tools.startBreakdown(project.workspaceId, lastStudioProjectId);
      project.breakdownId = breakdownId;
      project.readyBreakdownId = "";
      sendJson(res, 200, { breakdownId, status: "pending" });
    } catch (err) {
      const { status, error } = toolFailure(err, "the breakdown could not be restarted");
      sendJson(res, status, { error });
    }
  }

  /**
   * Read-only diagnostic for the last project this server made: `GET /studio/last`. Answers the
   * project id, the script's length (never its text), and `get_project_script(view:"state")` with
   * repeated script removed. A normal browser navigation on this machine can read it; nothing is
   * started, applied or bought.
   */
  async function studioLastState(res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
    const project = studioProjects.get(lastStudioProjectId);
    if (!project) {
      return sendJson(res, 404, { error: "this server holds no Studio project: log in, press 交給 Higgsfield Studio again, then read /studio/last" });
    }
    try {
      const state = await tools.studioState(project.workspaceId, lastStudioProjectId);
      sendJson(res, 200, { projectId: lastStudioProjectId, workspaceId: project.workspaceId, breakdownId: project.breakdownId, ...state });
    } catch (err) {
      const { status, error } = toolFailure(err, "the project state could not be read");
      sendJson(res, status, { error });
    }
  }

  /**
   * `GET /studio/status?project=<id>` (brief 027): how the breakdown of a project stands — one
   * `get_project_script` (`view: "breakdown"`), nothing started. Answers `{ status, characters:
   * [{ name, description? }], episodes: [{ key, ordinal, title }], breakdownId }`: the status is
   * Higgsfield's own word (it reaches `ready` or `failed`, and a failed one carries `error` when
   * Higgsfield says why), or `pending` while it reports no breakdown.
   */
  async function studioStatus(res: http.ServerResponse, tools: HiggsfieldMcpProvider, query: string): Promise<void> {
    const projectId = new URLSearchParams(query).get("project");
    const project = studioProject(projectId, res);
    if (!project) {
      return;
    }
    const epoch = accountEpoch;
    let breakdown: HiggsfieldMcpBreakdown;
    try {
      breakdown = await tools.projectBreakdown(project.workspaceId, projectId as string, project.breakdownId === "" ? undefined : project.breakdownId);
    } catch (err) {
      const { status, error } = toolFailure(err, "the breakdown could not be read");
      return sendJson(res, status, { error });
    }
    if (epoch !== accountEpoch) {
      return sendJson(res, 409, { error: "the Higgsfield login changed while the breakdown was being read: start again" });
    }
    if (breakdown.id !== "") {
      project.breakdownId = breakdown.id;
      if (breakdown.status === "ready") {
        project.readyBreakdownId = breakdown.id;
      }
    }
    sendJson(res, 200, breakdownView(breakdown));
  }

  /**
   * `POST /studio/apply` `{ projectId, breakdownId, confirm? }` (brief 027): what applying the
   * breakdown would create, and — only with `confirm: true` — applying it.
   *
   * Always first: `get_project_script` with `view: "apply_preview"`. Without `confirm: true` that
   * is all: `200 { applied: false, preview }`, for the owner to read. With it, and only when the
   * preview could be read, `update_project_script` with `action: { type: "apply" }` follows:
   * `200 { applied: true, preview, studioUrl }`. Nothing applies on its own, nothing is bought,
   * and nothing is generated: that is done in Higgsfield's Studio.
   *
   * The breakdown is the one this server last saw `ready` for that project — any other id is refused.
   *
   * A project that was loaded (`POST /studio/adopt`, brief 029) is asked about first when it is to
   * be applied: `get_project_script` with `view: "state"`. When the state shows links of an apply
   * — episodes, elements, or an undo — nothing is previewed and nothing applied: `200 { applied:
   * true, already: true, verified: "state", episodes, elements, preview: {}, studioUrl }`. The
   * state does not say which breakdown those links are of: a project that was applied and then
   * analysed again is left as it is, not applied a second time.
   */
  async function studioApply(req: http.IncomingMessage, res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const unknown = Object.keys(input).find((key) => key !== "projectId" && key !== "breakdownId" && key !== "confirm");
    if (unknown !== undefined) {
      return sendJson(res, 400, { error: `the body has no field ${JSON.stringify(unknown).slice(0, 60)}: it takes projectId, breakdownId and confirm` });
    }
    if (input.confirm !== undefined && typeof input.confirm !== "boolean") {
      return sendJson(res, 400, { error: "confirm must be true (apply) or false or left out (preview only)" });
    }
    if (!isNonEmptyString(input.breakdownId)) {
      return sendJson(res, 400, { error: "breakdownId must be a non-empty string: the breakdown GET /studio/status reported as ready" });
    }
    const project = studioProject(input.projectId, res);
    if (!project) {
      return;
    }
    if (project.readyBreakdownId === "" || input.breakdownId !== project.readyBreakdownId) {
      return sendJson(res, 409, { error: "this breakdown is not one GET /studio/status has reported as ready for the project: nothing was previewed or applied" });
    }
    const projectId = input.projectId as string;
    const epoch = accountEpoch;
    const changed = (): void => sendJson(res, 409, { error: "the Higgsfield login changed on the way: nothing more was done — start again" });
    if (input.confirm === true && project.adopted) {
      // Brief 029. A project that was loaded may have been applied before — in Studio, or by a server that has
      // since restarted. Higgsfield's state is asked first, and what it shows as applied is not applied again.
      let before: HiggsfieldMcpAppliedState;
      try {
        before = await tools.appliedState(project.workspaceId, projectId);
      } catch (err) {
        const { status, error } = toolFailure(err, "the project's state could not be read");
        return sendJson(res, status, { error: status === 401 ? error : `nothing was applied — whether this project's breakdown was applied before could not be read: ${error}` });
      }
      if (epoch !== accountEpoch) {
        return changed();
      }
      if (before.applied) {
        return sendJson(res, 200, { applied: true, already: true, verified: "state", episodes: before.episodes, elements: before.elements, preview: {}, studioUrl: project.studioUrl });
      }
    }
    let preview: Record<string, unknown>;
    try {
      preview = await tools.applyPreview(project.workspaceId, projectId, project.readyBreakdownId);
    } catch (err) {
      const { status, error } = toolFailure(err, "the preview could not be read");
      return sendJson(res, status, { error: status === 401 ? error : `nothing was applied — what applying would create could not be read: ${error}` });
    }
    if (epoch !== accountEpoch) {
      return changed();
    }
    if (input.confirm !== true) {
      return sendJson(res, 200, { applied: false, preview });
    }
    try {
      await tools.applyBreakdown(project.workspaceId, projectId, project.readyBreakdownId);
    } catch (err) {
      const { status, error } = toolFailure(err, "the breakdown could not be applied");
      // Higgsfield refuses to let a script action be repeated when it cannot tell whether it landed.
      // Obey that: read state once. This happened live with 5 episodes/31 elements already created.
      if (/outcome unknown/i.test(error)) {
        let applied;
        try {
          applied = await tools.appliedState(project.workspaceId, projectId);
        } catch (checkErr) {
          const failed = toolFailure(checkErr, "the breakdown could not be applied");
          return sendJson(res, failed.status, { error: `${error}; the state could not be read either: ${failed.error}. Do not press 確認套用 again.` });
        }
        if (applied.applied) {
          return sendJson(res, 200, { applied: true, preview, studioUrl: project.studioUrl, verified: "state", episodes: applied.episodes, elements: applied.elements });
        }
        return sendJson(res, status, { error: `${error}; the state shows no episodes or elements, so nothing was applied. Do not press 確認套用 again — open Studio and check.` });
      }
      return sendJson(res, status, { error });
    }
    sendJson(res, 200, { applied: true, preview, studioUrl: project.studioUrl });
  }

  /**
   * The longest prompt a render may write for `auto`, as the popup's `promptMaxFor` reads the
   * account's list: the limit of an entry `auto` itself when there is one, else the smallest limit
   * any listed model reports — a prompt that fits it fits whichever model Higgsfield picks. When
   * the list cannot be read, or reports no limit, `STUDIO_PROMPT_FALLBACK_CHARS`.
   */
  async function renderPromptMax(tools: HiggsfieldMcpProvider): Promise<number> {
    try {
      const models = await modelList(tools);
      const limits = models.map((model) => model.promptMax).filter((limit): limit is number => limit !== undefined);
      const max = models.find((model) => model.id === HIGGSFIELD_MCP_MODEL)?.promptMax ?? (limits.length > 0 ? Math.min(...limits) : undefined);
      if (max !== undefined && max >= 1) {
        return max;
      }
    } catch {
      // The list is a courtesy here: without it the server's own cap stands.
    }
    return STUDIO_PROMPT_FALLBACK_CHARS;
  }

  /**
   * What the browser is told of a render: `{ projectId, breakdownId, status, clips, episodes,
   * skipped, episodeFields, applied }`. A clip is `{ index, jobId, status, episode, title,
   * promptSource?, url?, error?, prompt?, promptMax?, edited? }` — `url` only for a clip that
   * succeeded and whose address is a plain https one (`isPlayableUrl`); a clip that succeeded with
   * any other address is `failed` and says so. No `raw`, no token. `status` is `running` until
   * every clip has ended, then `done` when at least one has a `url`, else `failed`.
   *
   * Brief 031: a clip that is `failed` here — and only such a clip — carries `prompt`, the exact
   * text it was submitted with (`""` when none could be made), and `promptMax`, the length an
   * edit of it may have: what `POST /studio/render/retry` takes back. A JSON string, plain text:
   * whoever shows it puts it into a text field, never into markup. `edited: true` marks a clip
   * whose prompt is the owner's — it was sent again.
   */
  function renderView(projectId: string, render: StudioRender): Record<string, unknown> {
    const clips = render.clips.map((entry) => {
      const { job } = entry.record;
      const url = job.status === "succeeded" && isPlayableUrl(job.videoUrl) ? job.videoUrl : undefined;
      const unplayable = job.status === "succeeded" && url === undefined;
      const error = unplayable ? "finished, but its video address is not a plain https one: it is not shown" : job.error === undefined ? undefined : oauth.redact(job.error);
      const failed = unplayable || job.status === "failed";
      return {
        index: entry.index,
        jobId: job.jobId,
        status: unplayable ? "failed" : job.status,
        episode: entry.ordinal,
        title: entry.title,
        ...(entry.promptSource === undefined ? {} : { promptSource: entry.promptSource }),
        ...(url === undefined ? {} : { url }),
        ...(error === undefined ? {} : { error }),
        ...(failed ? { prompt: entry.prompt, promptMax: render.promptMax } : {}),
        ...(entry.edited ? { edited: true } : {}),
      };
    });
    const ended = render.clips.every((entry) => isTerminal(entry.record.job.status));
    return {
      projectId,
      breakdownId: render.breakdownId,
      status: !ended ? "running" : clips.some((entry) => entry.url !== undefined) ? "done" : "failed",
      clips,
      episodes: render.episodes,
      skipped: render.skipped,
      episodeFields: render.episodeFields,
      applied: { applied: render.applied.applied, episodes: render.applied.episodes, elements: render.applied.elements },
    };
  }

  /**
   * `POST /studio/render` `{ projectId, breakdownId }` (brief 028): generate the clips of a
   * project's breakdown — one per episode, at most `STUDIO_RENDER_MAX_CLIPS` — and answer
   * `201` with the render (`renderView`). This spends the account's credits, so it is started
   * once: a second request for the same project and breakdown answers `200` with the render that
   * is held (`resumed: true`) and generates nothing; one that arrives while the first is on its
   * way is refused (`409`).
   *
   * In turn, and nothing is submitted before all of it is read: the breakdown as Higgsfield's
   * state holds it (`renderMaterial`: `get_project_script`, `view: "state"`), the script only for
   * a breakdown of one episode that says nothing of itself (`view: "content"`), the prompt limit
   * (`models_explore`, as far as it can be read). Then one `generate_video_batch` with
   * `{ model: "auto", prompt, duration, aspect_ratio, folder_id }` per clip — `folder_id` is the
   * project's `default_folder_id`, without which nothing is generated: what `create_project`
   * answered, else what the state names, else what `POST /studio/adopt` was handed for a
   * project that was loaded (brief 029) — in that order, and never a guess.
   *
   * The prompts are Higgsfield's words (`episodePrompt`): no scene plan of this server's, no
   * `/split`, no cutting of the text into parts. An episode with neither a title nor a text gets
   * no clip and no made-up prompt; a breakdown with none that has one is refused (`409`).
   * The breakdown is the one this server last saw `ready` for the project, as `/studio/apply` has it.
   */
  async function studioRender(req: http.IncomingMessage, res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const unknown = Object.keys(input).find((key) => key !== "projectId" && key !== "breakdownId");
    if (unknown !== undefined) {
      return sendJson(res, 400, { error: `the body has no field ${JSON.stringify(unknown).slice(0, 60)}: it takes projectId and breakdownId — the prompts, the model and the folder are not the caller's to name` });
    }
    if (!isNonEmptyString(input.breakdownId)) {
      return sendJson(res, 400, { error: "breakdownId must be a non-empty string: the breakdown GET /studio/status reported as ready" });
    }
    const project = studioProject(input.projectId, res);
    if (!project) {
      return;
    }
    const projectId = input.projectId as string;
    if (project.render && project.render.breakdownId === input.breakdownId) {
      // Started before: what is held is answered, and nothing is generated a second time.
      return sendJson(res, 200, { ...renderView(projectId, project.render), resumed: true });
    }
    if (project.readyBreakdownId === "" || input.breakdownId !== project.readyBreakdownId) {
      return sendJson(res, 409, { error: "this breakdown is not one GET /studio/status has reported as ready for the project: nothing was generated" });
    }
    if (project.renderStarting) {
      return sendJson(res, 409, { error: "the clips of this project are already being started: nothing was generated a second time" });
    }
    project.renderStarting = true;
    const epoch = accountEpoch;
    const changed = (): void => sendJson(res, 409, { error: "the Higgsfield login changed on the way: start again" });
    try {
      let step = "the breakdown could not be read";
      let clips: StudioClip[];
      let render: StudioRender;
      try {
        const material = await tools.renderMaterial(project.workspaceId, projectId, project.readyBreakdownId);
        if (material.episodes.length === 0) {
          return sendJson(res, 409, { error: "nothing was generated: Higgsfield's breakdown lists no episodes for this project", episodeFields: material.episodeFields });
        }
        // Higgsfield's own word first — what create_project answered, then what the state names — and only then the id a caller relayed from the list.
        const folderId = project.defaultFolderId ?? material.defaultFolderId ?? project.listedFolderId;
        if (folderId === undefined) {
          return sendJson(res, 409, {
            error:
              "nothing was generated: this server does not know the project's folder (default_folder_id is answered by create_project, and Higgsfield's state names none for this project) — " +
              "a project taken back after a restart has none, and neither has one whose entry in Higgsfield's list names no folder. " +
              "Load it again from 進階 → 其他專案… (the list carries the folder when Higgsfield names one), or hand the text over again to make a project whose clips can be placed.",
          });
        }
        const chosen = material.episodes.slice(0, STUDIO_RENDER_MAX_CLIPS);
        // The script is that of the one episode there is — and only then is it anyone's in particular.
        const alone = material.episodes.length === 1 && chosen[0].text === "";
        step = "the script could not be read";
        const max = await renderPromptMax(tools);
        const script = alone ? await tools.projectScript(project.workspaceId, projectId, max) : "";
        if (epoch !== accountEpoch) {
          return changed();
        }
        const written = chosen.map((episode) => episodePrompt(episode, material.characters, script, max));
        const requests: VideoRequest[] = written.flatMap((entry) => (entry === undefined ? [] : [{ model: HIGGSFIELD_MCP_MODEL, prompt: entry.prompt, providerOptions: { folder_id: folderId } }]));
        if (requests.length === 0) {
          return sendJson(res, 409, {
            error: `nothing was generated: Higgsfield's breakdown gives none of its ${chosen.length} episodes a title or a text, and no prompt is made up for one`,
            episodeFields: material.episodeFields,
          });
        }
        step = "the clips could not be started";
        const made = await submitTogether(tools, requests);
        let next = 0;
        clips = chosen.map((episode, index) => {
          const entry = written[index];
          const job: Job =
            entry === undefined
              ? { provider: HIGGSFIELD_MCP_ID, jobId: "", status: "failed", error: "not generated: Higgsfield's breakdown gives this episode neither a title nor a text, and no prompt is made up for it" }
              : withoutPrompt(made[next++]);
          return {
            index,
            ordinal: episode.ordinal,
            title: episode.title,
            ...(entry === undefined ? {} : { promptSource: entry.source }),
            // Brief 031: the words this clip was asked for with, kept beside it — what a retry shows the owner to correct.
            prompt: entry?.prompt ?? "",
            record: { job, apiKey: "", providerId: HIGGSFIELD_MCP_ID },
          };
        });
        render = {
          breakdownId: project.readyBreakdownId,
          clips,
          episodes: material.episodes.length,
          skipped: material.episodes.length - chosen.length,
          episodeFields: material.episodeFields,
          applied: material.applied,
          folderId,
          promptMax: max,
        };
      } catch (err) {
        const { status, error } = toolFailure(err, step);
        return sendJson(res, status, { error: status === 401 ? error : `nothing was generated — ${step}: ${error}` });
      }
      if (epoch !== accountEpoch) {
        // Started in the account that was logged in when it began: not this one's to ask about.
        return changed();
      }
      project.render = render;
      // Brief 030: what was stitched is of the clips before these — it goes with them.
      project.stitch = undefined;
      sendJson(res, 201, renderView(projectId, render));
    } finally {
      project.renderStarting = false;
    }
  }

  /**
   * `GET /studio/render?project=<id>` (brief 028): how the clips of a project's render stand.
   * Every clip that has not ended is asked about once (`jobs_wait`, through the adapter's
   * `poll()`), side by side; nothing is generated. Answers the render (`renderView`); `404` for a
   * project no render was started for; `502` when a clip could not be asked about — the clips
   * are kept, and the next request asks again.
   */
  async function studioRenderStatus(res: http.ServerResponse, query: string): Promise<void> {
    const projectId = new URLSearchParams(query).get("project");
    const project = studioProject(projectId, res);
    if (!project) {
      return;
    }
    const { render } = project;
    if (!render) {
      return sendJson(res, 404, { error: "no clips were started for this Studio project on this server" });
    }
    const epoch = accountEpoch;
    const polls = await Promise.allSettled(render.clips.filter((entry) => !isTerminal(entry.record.job.status)).map((entry) => refreshJob(entry.record)));
    if (epoch !== accountEpoch) {
      return sendJson(res, 409, { error: "the Higgsfield login changed while the clips were being asked about: start again" });
    }
    for (const poll of polls) {
      if (poll.status === "rejected") {
        const { status, error } = toolFailure(poll.reason, "the clips could not be asked about");
        return sendJson(res, status, { error });
      }
    }
    heldStitch(project); // brief 031: a clip that was sent again and has now succeeded leaves the film without it — not held on
    sendJson(res, 200, renderView(projectId as string, render));
  }

  /** What the browser is told of a stitched video: where this server serves it — a path of its own, never an address of anyone else's — and how large it is. */
  function stitchView(projectId: string, stitch: StudioStitch): Record<string, unknown> {
    return {
      status: "done",
      videoUrl: `/studio/render/video?project=${encodeURIComponent(projectId)}&breakdown=${encodeURIComponent(stitch.breakdownId)}`,
      bytes: stitch.bytes.byteLength,
      clips: stitch.clips,
    };
  }

  /**
   * The clips of `render` that go into its film, in episode order (by the episode's number, then
   * by its place in the breakdown): the ones `renderView` shows as succeeded — finished, at a
   * plain https address — and no other.
   */
  function stitchable(render: StudioRender): StudioClip[] {
    return render.clips
      .filter((entry) => entry.record.job.status === "succeeded" && isPlayableUrl(entry.record.job.videoUrl))
      .sort((a, b) => a.ordinal - b.ordinal || a.index - b.index);
  }

  /** Which clips `clips` are, in their order: the ids of their jobs. Two lists with the same key are the same film. */
  function clipsKey(clips: StudioClip[]): string {
    return JSON.stringify(clips.map((entry) => entry.record.job.jobId));
  }

  /**
   * The film held for `project`'s render — as long as it is the film of the clips the render has
   * now. One of other clips (brief 031: a failed clip was sent again and succeeded, so the film
   * lacks it) is let go of here, and `undefined` is the answer: it must be stitched again.
   */
  function heldStitch(project: StudioProject): StudioStitch | undefined {
    const { render, stitch } = project;
    if (stitch && render && stitch.breakdownId === render.breakdownId && stitch.of !== clipsKey(stitchable(render))) {
      project.stitch = undefined;
    }
    return project.stitch;
  }

  /**
   * Download `clips` — one after the other, through the adapter's `fetch()`: no header, so no
   * token, and every redirect held to https; each is given `stitchDownloadTimeoutMs` to answer,
   * must be an MP4 file (`isMp4`) and may not be larger than `stitchMaxClipBytes`, nor all of them
   * together than `stitchMaxFilmBytes` — and concatenate them with ffmpeg (`stitchClips`).
   * (The size is known only once a clip has been read: the adapter's `fetch()` reads it whole.)
   * Never rejects: what went wrong is the outcome, said so that it can be shown, and nothing is
   * kept of a stitch that failed. Nothing is generated, polled or bought on the way.
   */
  async function stitchRender(tools: HiggsfieldMcpProvider, projectId: string, project: StudioProject, render: StudioRender, clips: StudioClip[]): Promise<StitchOutcome> {
    const epoch = accountEpoch;
    const kept = "the clips are as they were: each can still be played and downloaded on its own";
    const downloaded: Uint8Array[] = [];
    let total = 0;
    for (const entry of clips) {
      try {
        const bytes = await within(tools.fetch(entry.record.job), stitchDownloadTimeoutMs, `no answer within ${stitchDownloadTimeoutMs / 1000} s`);
        if (bytes.byteLength === 0) {
          throw new Error("the download was empty");
        }
        if (bytes.byteLength > stitchMaxClipBytes) {
          throw new Error(`it is ${megabytes(bytes.byteLength)} MB, and a stitch takes clips of at most ${megabytes(stitchMaxClipBytes)} MB`);
        }
        // Only an MP4 file is handed to ffmpeg: it goes by what a file holds, not by its name, and a playlist or a script would be read as one.
        if (!isMp4(bytes)) {
          throw new Error("what was downloaded is not an MP4 file");
        }
        total += bytes.byteLength;
        if (total > stitchMaxFilmBytes) {
          throw new Error(`with it the clips come to more than the ${megabytes(stitchMaxFilmBytes)} MB one film may hold`);
        }
        downloaded.push(bytes);
      } catch (err) {
        const reason = withoutQuery(oauth.redact(errorMessage(err, "the download failed")));
        return { status: 502, body: { error: `nothing was stitched — the clip of episode ${entry.ordinal} could not be downloaded (${reason}); ${kept}`, episode: entry.ordinal } };
      }
    }
    let bytes: Uint8Array;
    let workDir: string | undefined;
    try {
      workDir = await mkdtemp(join(os.tmpdir(), "vivid-stitch-"));
      bytes = await stitchClips(downloaded, workDir, heldToMp4(opts.ffmpeg ?? runFfmpeg));
      if (bytes.byteLength === 0) {
        throw new Error("ffmpeg wrote an empty file");
      }
    } catch (err) {
      if (err instanceof FfmpegMissingError) {
        // Not a failure of the clips or of Higgsfield: this machine has no ffmpeg. Said as that, with a word the panel can go by.
        return { status: 409, body: { error: `nothing was stitched — ${err.message}; ${kept}`, code: STITCH_NEEDS_FFMPEG } };
      }
      // What ffmpeg said names its files where they lay: said by their names alone (`clip-001.mp4` is the second clip of the film), not by a folder of this machine that is gone again.
      const said = oauth.redact(errorMessage(err, "stitching failed"));
      return { status: 502, body: { error: `nothing was stitched — ${workDir === undefined ? said : said.replaceAll(workDir + sep, "")}; ${kept}` } };
    } finally {
      if (workDir !== undefined) {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    // The login ended, the project was dropped or another render took this one's place meanwhile: a cut of clips that are no longer held.
    // Brief 031: or one of the render's clips was sent again and succeeded meanwhile — this is then a film without it.
    if (epoch !== accountEpoch || studioProjects.get(projectId) !== project || project.render !== render || clipsKey(stitchable(render)) !== clipsKey(clips)) {
      return { status: 409, body: { error: "the clips changed while they were being stitched: nothing was kept — ask again for the clips there are now" } };
    }
    stitchesMade += 1;
    project.stitch = { breakdownId: render.breakdownId, bytes, clips: clips.length, of: clipsKey(clips), at: stitchesMade };
    // A film is large: only the last few are kept, whichever projects they are of.
    const held = [...studioProjects.values()].filter((other) => other.stitch !== undefined).sort((a, b) => (b.stitch?.at ?? 0) - (a.stitch?.at ?? 0));
    for (const other of held.slice(MAX_HELD_STUDIO_STITCHES)) {
      other.stitch = undefined;
    }
    return { status: 200, body: stitchView(projectId, project.stitch) };
  }

  /**
   * `POST /studio/render/stitch` `{ projectId, breakdownId }` (brief 030): the finished clips of
   * the project's render in one MP4. Answers `200 { status: "done", videoUrl, bytes, clips }` —
   * `videoUrl` is this server's own `/studio/render/video?project=…&breakdown=…`, never an
   * address of Higgsfield's or a CDN's — once the film is held in memory.
   *
   * Refused (`409`) unless the project has a render of that breakdown whose every clip has ended
   * and at least two of them succeeded: one clip is its own film already. The clips that
   * succeeded are downloaded in episode order (`stitchable`) and concatenated with ffmpeg on this
   * machine (`stitchClips`); a clip that failed is left out. A clip that cannot be downloaded is a
   * `502` that names its episode; a machine without ffmpeg a `409` with `code: "ffmpeg_missing"`.
   * Whatever goes wrong, nothing is kept and the clips stay as they were.
   *
   * Nothing is generated, applied or bought here, however often it is asked: a film that is held
   * is answered as it is (`resumed: true`), and a request that arrives while one is being made
   * waits for that one. A film that failed is not remembered: asking again tries again.
   */
  async function studioStitch(req: http.IncomingMessage, res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const unknown = Object.keys(input).find((key) => key !== "projectId" && key !== "breakdownId");
    if (unknown !== undefined) {
      return sendJson(res, 400, { error: `the body has no field ${JSON.stringify(unknown).slice(0, 60)}: it takes projectId and breakdownId — which clips go into the film, and from where, is not the caller's to name` });
    }
    if (!isNonEmptyString(input.breakdownId)) {
      return sendJson(res, 400, { error: "breakdownId must be a non-empty string: the breakdown whose clips GET /studio/render reported" });
    }
    const project = studioProject(input.projectId, res);
    if (!project) {
      return;
    }
    const projectId = input.projectId as string;
    const { render } = project;
    if (!render || render.breakdownId !== input.breakdownId) {
      return sendJson(res, 409, { error: "nothing was stitched: this server holds no clips for that breakdown of the project (a newer render, a logout or a restart replaces them)" });
    }
    const held = heldStitch(project);
    if (held && held.breakdownId === render.breakdownId) {
      // Made before: answered as it is held — nothing is downloaded or stitched a second time.
      return sendJson(res, 200, { ...stitchView(projectId, held), resumed: true });
    }
    if (!render.clips.every((entry) => isTerminal(entry.record.job.status))) {
      return sendJson(res, 409, { error: "nothing was stitched: the clips are still being made — ask GET /studio/render until every clip has ended" });
    }
    const clips = stitchable(render);
    if (clips.length < 2) {
      return sendJson(res, 409, { error: `nothing was stitched: ${clips.length === 0 ? "no clip succeeded" : "only one clip succeeded — it is the whole film already, and can be downloaded as it is"}` });
    }
    let running = project.stitching;
    const of = clipsKey(clips);
    if (!running || running.render !== render || running.of !== of) {
      const started = { render, of, outcome: stitchRender(tools, projectId, project, render, clips) };
      project.stitching = started;
      running = started;
      void started.outcome.then(() => {
        if (project.stitching === started) {
          project.stitching = undefined;
        }
      });
    }
    const { status, body } = await running.outcome;
    sendJson(res, status, body);
  }

  /**
   * `POST /studio/render/retry` `{ projectId, breakdownId, index, prompt }` (brief 031): one clip
   * of the project's render that failed, generated again from the prompt the owner corrected.
   * This spends the account's credits, so it is one `generate_video` for one request: nothing is
   * repeated on its own, and a second request for a clip whose retry is on its way is refused.
   *
   * Refused — and Higgsfield hears nothing — unless the project has a render of that breakdown
   * (`409`), the render has a clip at `index` (`404`) and that clip is `failed` as `renderView`
   * shows it: failed, or finished at an address that is not shown (`409`). A clip that succeeded,
   * or is still being made, is not sent again. The prompt is the caller's one word here
   * (`retryPrompt`): plain text, no longer than the render's own prompts could be; the model, the
   * length, the format and the folder are what they were for the render — `folder_id` is the
   * folder the render's clips went to, never one a caller names.
   *
   * Answers the render (`renderView`): `201` when Higgsfield took the clip — it is `queued` under
   * a new job, and `GET /studio/render` asks about it (`jobs_wait`) like any other until it has
   * ended; `200` when Higgsfield refused it at once — the clip stays `failed`, with the new
   * reason. Either way the clip keeps the edited prompt, so it can be corrected again. When the
   * call itself failed (`502`) the outcome is unknown and said so; the clip stays `failed` with
   * that, and the edit. No other clip is touched, no project is made, nothing is applied, and
   * the film of the clips (brief 030) stays the film of the clips it was cut from — it is let
   * go of when the retried clip succeeds (`heldStitch`), and must then be stitched again.
   */
  async function studioRetry(req: http.IncomingMessage, res: http.ServerResponse, tools: HiggsfieldMcpProvider): Promise<void> {
    const input = await readJsonObject(req, res);
    if (!input) {
      return;
    }
    const unknown = Object.keys(input).find((key) => key !== "projectId" && key !== "breakdownId" && key !== "index" && key !== "prompt");
    if (unknown !== undefined) {
      return sendJson(res, 400, { error: `the body has no field ${JSON.stringify(unknown).slice(0, 60)}: it takes projectId, breakdownId, index and prompt — the model, the folder and the other clips are not the caller's to name` });
    }
    if (!isNonEmptyString(input.breakdownId)) {
      return sendJson(res, 400, { error: "breakdownId must be a non-empty string: the breakdown whose clips GET /studio/render reported" });
    }
    const { index } = input;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      return sendJson(res, 400, { error: "index must be a whole number from 0: the index of the failed clip, as GET /studio/render reported it" });
    }
    const project = studioProject(input.projectId, res);
    if (!project) {
      return;
    }
    const projectId = input.projectId as string;
    const { render } = project;
    if (!render || render.breakdownId !== input.breakdownId) {
      return sendJson(res, 409, { error: "nothing was generated: this server holds no clips for that breakdown of the project (a newer render, a logout or a restart replaces them)" });
    }
    const entry = render.clips.find((clip) => clip.index === index);
    if (!entry) {
      return sendJson(res, 404, { error: `nothing was generated: the render has no clip ${index}` });
    }
    const { job } = entry.record;
    if (job.status === "succeeded" && isPlayableUrl(job.videoUrl)) {
      return sendJson(res, 409, { error: `nothing was generated: the clip of episode ${entry.ordinal} succeeded — only a clip that failed is sent again` });
    }
    if (!isTerminal(job.status)) {
      return sendJson(res, 409, { error: `nothing was generated: the clip of episode ${entry.ordinal} is still being made — only a clip that failed is sent again` });
    }
    if (entry.retrying) {
      return sendJson(res, 409, { error: `nothing was generated a second time: the clip of episode ${entry.ordinal} is already being sent again` });
    }
    const written = retryPrompt(input.prompt, render.promptMax);
    if ("error" in written) {
      return sendJson(res, 400, { error: written.error });
    }
    const { prompt } = written;
    entry.retrying = true;
    const epoch = accountEpoch;
    /** Whether the clip is still the one this request is about: the same login, project and render. */
    const held = (): boolean => epoch === accountEpoch && studioProjects.get(projectId) === project && project.render === render;
    try {
      let made: Job;
      try {
        // The one path a single clip is generated by: `generate_video`, with what the render's batch sent for it — and the corrected prompt.
        made = await tools.submit({ model: HIGGSFIELD_MCP_MODEL, prompt, providerOptions: { folder_id: render.folderId } });
      } catch (err) {
        const { status, error } = toolFailure(err, "the clip could not be started");
        if (status === 401 || !held()) {
          return sendJson(res, status, { error });
        }
        // The call got no answer that can be read: whether Higgsfield started anything is not known. Said on the clip, with the edit kept.
        const said = `the clip of episode ${entry.ordinal} could not be sent again: ${error}`;
        entry.prompt = prompt;
        entry.edited = true;
        entry.record = { job: { provider: HIGGSFIELD_MCP_ID, jobId: "", status: "failed", error: said }, apiKey: "", providerId: HIGGSFIELD_MCP_ID };
        return sendJson(res, status, { error: said });
      }
      if (!held()) {
        // Started in the account that was logged in when it began, for clips this server no longer holds: not this one's to show.
        return sendJson(res, 409, { error: "the Higgsfield login or the clips changed on the way: the clip that was sent is not shown here — look in the project's folder at Higgsfield before sending it again" });
      }
      entry.prompt = prompt;
      entry.edited = true;
      entry.record = { job: withoutPrompt(made), apiKey: "", providerId: HIGGSFIELD_MCP_ID };
      sendJson(res, made.status === "failed" ? 200 : 201, renderView(projectId, render));
    } finally {
      entry.retrying = false;
    }
  }

  /**
   * `GET /studio/render/video?project=<id>&breakdown=<id>` (brief 030): the stitched MP4, from
   * memory — `video/mp4`, with a file name; `&download=1` asks for a save-as answer. `404` for a
   * project this server does not hold, `409` when no film is held for that breakdown (never
   * stitched, or discarded since: a newer render, a logout, a restart, or newer films of other
   * projects). Nothing is asked of Higgsfield, and no address of a clip is in the answer.
   */
  function studioStitchedVideo(res: http.ServerResponse, query: string): void {
    const params = new URLSearchParams(query);
    const projectId = params.get("project");
    const project = studioProject(projectId, res);
    if (!project) {
      return;
    }
    const breakdownId = params.get("breakdown");
    if (!isNonEmptyString(breakdownId)) {
      return sendJson(res, 400, { error: "the breakdown is not named: its id, as POST /studio/render/stitch answered it in videoUrl" });
    }
    const stitch = heldStitch(project);
    if (!stitch || stitch.breakdownId !== breakdownId) {
      return sendJson(res, 409, { error: "no stitched video is held for that breakdown of the project: ask POST /studio/render/stitch (it is discarded by a newer render, a clip that was sent again and succeeded, a logout and a restart)" });
    }
    // The id is a caller's word that matched a project: only what is safe in a header and a file name is taken from it.
    const name = `vivid-${(projectId as string).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80)}.mp4`;
    send(res, 200, "video/mp4", stitch.bytes, {
      "Content-Disposition": `${params.get("download") === "1" ? "attachment" : "inline"}; filename="${name}"`,
      "Cache-Control": "no-store",
    });
  }

  /** What an account route says went wrong: an `OAuthError` or `McpError` is written to be shown; anything else is not trusted to be. */
  function accountFailure(err: unknown, fallback: string): { status: number; error: string } {
    if (err instanceof OAuthError || err instanceof McpError) {
      return { status: err.status, error: oauth.redact(err.message) };
    }
    return { status: 502, error: fallback };
  }

  /** `GET /auth/start`: a new Higgsfield login — the URL to open in a tab, and the single-use state it will come back with. */
  async function authStart(res: http.ServerResponse): Promise<void> {
    try {
      const { url, state } = await oauth.start();
      sendJson(res, 200, { url, state });
    } catch (err) {
      const { status, error } = accountFailure(err, "the login could not be started");
      sendJson(res, status, { error });
    }
  }

  /**
   * `GET /oauth/callback`: where Higgsfield sends the browser back to. The state is checked and
   * spent, the code is traded for tokens, and the tab is told how it went — never with a token,
   * and the query (code and state) is in no log line: only the path is logged.
   */
  async function oauthCallback(res: http.ServerResponse, query: string): Promise<void> {
    try {
      await oauth.finish(new URLSearchParams(query));
      forgetAccount(); // a new login: the models and the reference image of the one before are not its
    } catch (err) {
      const { status, error } = accountFailure(err, "the login could not be completed");
      return sendPage(res, status, "登入失敗", [error, "請回到 ViVid 的設定，再按一次「用 Higgsfield 登入」。"]);
    }
    sendPage(res, 200, "登入成功，可關閉此分頁", ["ViVid 已連結你的 Higgsfield 帳號。登入資料只放在這台機器上 ViVid server 的記憶體裡：server 重新啟動後需要重新登入。"]);
  }

  /** `GET /auth/status`: `{ authenticated, expiresAt? }` — whether a login is held, and until when its current token lasts. */
  async function authStatus(res: http.ServerResponse): Promise<void> {
    sendJson(res, 200, await oauth.status());
  }

  /** `POST /auth/logout`: revoke the tokens at Higgsfield and forget them here — forgotten even when the revoking fails. */
  async function authLogout(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    req.resume(); // no body is read
    forgetAccount(); // the model list and the character reference image go with the login
    const { revoked } = await oauth.logout();
    sendJson(res, 200, { ok: true, revoked });
  }

  /**
   * `GET /mcp/tools`: what Higgsfield's MCP server offers the logged-in account — the result of
   * `initialize` and every tool of `tools/list`, as sent. Nothing is called: no generation, no spend.
   */
  async function mcpTools(res: http.ServerResponse): Promise<void> {
    try {
      const token = await oauth.accessToken();
      const { initialize, tools } = await listMcpTools(token, opts.mcp);
      sendJson(res, 200, { initialize, tools });
    } catch (err) {
      const { status, error } = accountFailure(err, "the MCP tool list could not be read");
      sendJson(res, status, { error });
    }
  }

  async function route(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    path: string,
    query: string,
  ): Promise<void> {
    if (method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    const jobMatch = JOB_PATH.exec(path);
    const batchMatch = BATCH_PATH.exec(path);
    const sceneMatch = SCENE_PATH.exec(path);
    const allowed = Object.hasOwn(TOOL_ROUTES, path)
      ? TOOL_ROUTES[path]
      : path === "/generate" || path === "/split" || path === "/split-lazy" || path === "/batches" || ACCOUNT_POST_PATHS.includes(path)
        ? ["POST"]
        : path === "/models/download"
          ? ["POST", "DELETE"]
          : path === "/" || path === "/health" || path === "/models" || jobMatch || ACCOUNT_GET_PATHS.includes(path)
            ? ["GET"]
            : batchMatch
              ? [batchMatch[2] === "stitch" ? "POST" : "GET"]
              : sceneMatch
                ? ["POST", "DELETE"]
                : undefined;
    if (allowed === undefined) {
      return sendJson(res, 404, { error: "not found" });
    }
    if (!allowed.includes(method)) {
      res.setHeader("Allow", `${allowed.join(",")},OPTIONS`);
      return sendJson(res, 405, { error: "method not allowed" });
    }
    if (Object.hasOwn(TOOL_ROUTES, path)) {
      const tools = await accountTools(req, res);
      if (!tools) {
        return;
      }
      if (path === "/mcp/models") {
        return accountModelList(tools, res);
      }
      if (path === "/credits") {
        return credits(tools, res);
      }
      if (path === "/quote") {
        return quote(req, res, tools);
      }
      if (path === "/characters/images") {
        if (method === "POST") {
          return makeCharacterImages(req, res, tools);
        }
        req.resume(); // no body is read
        return sendJson(res, 200, { characters: heldCharacterImages() });
      }
      if (path === "/studio/start") {
        return studioStart(req, res, tools);
      }
      if (path === "/studio/status") {
        req.resume(); // no body is read
        return studioStatus(res, tools, query);
      }
      if (path === "/studio/last") {
        req.resume();
        return studioLastState(res, tools);
      }
      if (path === "/studio/restart") {
        req.resume();
        return studioRestart(res, tools);
      }
      if (path === "/studio/adopt") {
        return studioAdopt(req, res, tools);
      }
      if (path === "/studio/projects") {
        req.resume();
        return studioProjectList(res, tools);
      }
      if (path === "/studio/apply") {
        return studioApply(req, res, tools);
      }
      if (path === "/studio/render") {
        if (method === "POST") {
          return studioRender(req, res, tools);
        }
        req.resume(); // no body is read
        return studioRenderStatus(res, query);
      }
      if (path === "/studio/render/stitch") {
        return studioStitch(req, res, tools);
      }
      if (path === "/studio/render/video") {
        req.resume(); // no body is read
        return studioStitchedVideo(res, query);
      }
      if (path === "/studio/render/retry") {
        return studioRetry(req, res, tools);
      }
      if (method === "POST") {
        return uploadCharacter(req, res, tools);
      }
      req.resume(); // no body is read
      if (method === "DELETE") {
        character = undefined;
        return sendJson(res, 200, { ok: true, ...characterView() });
      }
      return sendJson(res, 200, characterView());
    }
    if (ACCOUNT_GET_PATHS.includes(path) || ACCOUNT_POST_PATHS.includes(path)) {
      if (!isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackUrl(`http://${req.headers.host ?? ""}`)) {
        req.resume();
        return sendJson(res, 403, {
          error: "the Higgsfield account login is only served on this machine: open the server as http://127.0.0.1:<port>, from the machine it runs on",
        });
      }
      // A browser says where a request comes from. One from another site that names no origin — an
      // image tag, a link, a form GET — is neither the extension nor a page of this machine. The
      // redirect back from Higgsfield is such a navigation by its nature: it is judged by its state.
      if (path !== "/oauth/callback" && req.headers["sec-fetch-site"] === "cross-site" && req.headers.origin === undefined) {
        req.resume();
        return sendJson(res, 403, { error: "cross-site requests to the Higgsfield account routes are refused" });
      }
      if (path === "/auth/start") {
        return authStart(res);
      }
      if (path === "/oauth/callback") {
        return oauthCallback(res, query);
      }
      if (path === "/auth/status") {
        return authStatus(res);
      }
      if (path === "/auth/logout") {
        return authLogout(req, res);
      }
      return mcpTools(res);
    }
    const download = new URLSearchParams(query).get("download") === "1";
    if (path === "/") {
      return send(res, 200, "text/html; charset=utf-8", TEST_PAGE);
    }
    if (path === "/health") {
      return sendJson(res, 200, { ok: true, providers: Object.keys(providers) });
    }
    if (path === "/generate") {
      return generate(req, res);
    }
    if (path === "/split") {
      return split(req, res);
    }
    if (path === "/split-lazy") {
      return splitLazy(req, res);
    }
    if (path === "/batches") {
      return createBatch(req, res);
    }
    if (path === "/models") {
      return listModels(res);
    }
    if (path === "/models/download") {
      return method === "DELETE" ? cancelDownload(res) : downloadModel(req, res);
    }
    if (jobMatch) {
      if (!jobMatch[2]) {
        return status(jobMatch[1], res);
      }
      return video(jobMatch[1], res, download);
    }
    if (batchMatch) {
      if (batchMatch[2] === "stitch") {
        return stitch(batchMatch[1], res);
      }
      if (batchMatch[2] === "video") {
        return batchVideo(batchMatch[1], res, download);
      }
      return batchStatus(batchMatch[1], res);
    }
    if (sceneMatch) {
      if (method === "DELETE") {
        return deleteScene(res, sceneMatch[1], sceneMatch[2]);
      }
      return regenerateScene(req, res, sceneMatch[1], sceneMatch[2]);
    }
  }

  return http.createServer((req, res) => {
    const started = performance.now();
    const method = req.method ?? "GET";
    // Routing and the log line use the path alone; the query goes along for the routes that read it.
    const url = req.url ?? "/";
    const queryAt = url.indexOf("?");
    const path = queryAt === -1 ? url : url.slice(0, queryAt);
    const query = queryAt === -1 ? "" : url.slice(queryAt + 1);
    res.on("finish", () => {
      log(`${method} ${path} ${res.statusCode} ${Math.round(performance.now() - started)}ms`);
    });
    // A page on any other site must not drive this server with the user's keys: a request
    // that names a foreign origin is refused before routing, and gets no CORS headers.
    const { origin } = req.headers;
    if (origin !== undefined && !isAllowedOrigin(origin)) {
      req.resume(); // the body is not wanted; drain it so the client can read the answer
      return sendJson(res, 403, { error: "origin not allowed" });
    }
    for (const [name, value] of Object.entries(CORS_HEADERS)) {
      res.setHeader(name, value);
    }
    route(req, res, method, path, query).catch(() => {
      // Nothing from the failure goes to the client or the log: it may carry request data.
      if (res.headersSent || res.destroyed) {
        res.destroy();
      } else {
        sendJson(res, 500, { error: "internal error" });
      }
    });
  });
}

/**
 * Who may call from a browser: the extension (`chrome-extension://…`) and pages served from
 * this machine (`http://127.0.0.1` or `http://localhost`, any port).
 */
function isAllowedOrigin(origin: string): boolean {
  if (origin.startsWith("chrome-extension://")) {
    return true;
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
}

/** The public shape of a job: no `raw`, no key. */
function jobView(id: string, record: JobRecord): Record<string, unknown> {
  const { job } = record;
  const view: Record<string, unknown> = { id, provider: record.providerId, status: job.status };
  if (job.videoUrl !== undefined) {
    view.videoUrl = job.videoUrl;
  }
  if (job.error !== undefined) {
    view.error = redact(job.error, record.apiKey);
  }
  if (job.costUsd !== undefined) {
    view.costUsd = job.costUsd;
  }
  return view;
}

/** The public shape of a batch scene; `full` adds what only a poll knows. No `raw`, no key. */
function sceneView(scene: SceneRecord, full: boolean): Record<string, unknown> {
  const { job, apiKey } = scene.record;
  const view: Record<string, unknown> = { id: scene.id, status: job.status };
  if (full && job.videoUrl !== undefined) {
    view.videoUrl = job.videoUrl;
  }
  if (job.error !== undefined) {
    view.error = redact(job.error, apiKey);
  }
  if (full && job.costUsd !== undefined) {
    view.costUsd = job.costUsd;
  }
  return view;
}

/** `Promise.allSettled` without the concurrency: each task starts when the one before it has settled. */
async function settleInTurn(tasks: (() => Promise<void>)[]): Promise<PromiseSettledResult<void>[]> {
  const results: PromiseSettledResult<void>[] = [];
  for (const task of tasks) {
    try {
      results.push({ status: "fulfilled", value: await task() });
    } catch (reason) {
      results.push({ status: "rejected", reason });
    }
  }
  return results;
}

/** Whatever was stitched no longer matches the scenes. */
function invalidateStitch(batch: BatchRecord): void {
  batch.stitched = undefined;
  batch.revision += 1;
}

function isTerminal(status: Job["status"]): boolean {
  return status === "succeeded" || status === "failed";
}

/**
 * Read the request body as a JSON object. Returns `undefined` after answering 413 or 400.
 * With `allowEmpty`, a request without a body counts as `{}`.
 */
async function readJsonObject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  allowEmpty = false,
  limit = MAX_BODY_BYTES,
): Promise<Record<string, unknown> | undefined> {
  const body = await readBody(req, limit);
  if (body === undefined) {
    sendJson(res, 413, { error: `request body too large (limit ${limit / (1024 * 1024)} MiB)` });
    return undefined;
  }
  if (allowEmpty && body.trim() === "") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    sendJson(res, 400, { error: "malformed JSON" });
    return undefined;
  }
  const input = asRecord(parsed);
  if (!input) {
    sendJson(res, 400, { error: "body must be a JSON object" });
  }
  return input;
}

/** What a scene has no field for: an image of the caller's own, by id or by address. Named, so that sending one is an error and not a silence. */
const SCENE_MEDIA_FIELDS: readonly string[] = ["medias", "media", "mediaId", "media_id", "mediaIds", "imageUrl", "image_url", "image", "providerOptions"];

/**
 * The `scenes` of a body — 1 to `MAX_BATCH_SCENES` of `{ prompt, durationSec?, resolution?,
 * characters? }` — as one request each, all naming `model`. Returns `undefined` after answering 400.
 *
 * `characters` (brief 025) names the characters seen in the scene: each is looked up with
 * `mediaOf` — the images the login holds — and becomes that scene's `medias`. It is taken only
 * where there is a `mediaOf` (a generation, or a quote, by login); an unknown name is a `400`.
 * A scene carries no media id and no image address of the caller's: those fields are refused.
 */
function readScenes(input: Record<string, unknown>, res: http.ServerResponse, model: string, mediaOf?: MediaLookup): SceneInput[] | undefined {
  const refuse = (error: string): undefined => void sendJson(res, 400, { error });
  const list = input.scenes;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_BATCH_SCENES) {
    return refuse(`scenes must be an array of 1 to ${MAX_BATCH_SCENES} scenes`);
  }
  const requests: SceneInput[] = [];
  for (const [i, entry] of list.entries()) {
    const scene = asRecord(entry);
    if (!scene || !isNonEmptyString(scene.prompt)) {
      return refuse(`scenes[${i}].prompt must be a non-empty string`);
    }
    const own = SCENE_MEDIA_FIELDS.find((field) => scene[field] !== undefined);
    if (own !== undefined) {
      return refuse(`scenes[${i}].${own} is not taken: a scene is { prompt, durationSec?, resolution?, characters? } — its images are the ones the server holds for the characters it names`);
    }
    let medias: Media[] = [];
    if (scene.characters !== undefined) {
      if (!mediaOf) {
        return refuse(`scenes[${i}].characters is only taken when generating with the Higgsfield login (character images are the login's)`);
      }
      const named = characterMedias(scene.characters, `scenes[${i}].characters`, mediaOf);
      if (typeof named === "string") {
        return refuse(named);
      }
      medias = named;
    }
    const request: VideoRequest = { model, prompt: scene.prompt };
    if (scene.durationSec !== undefined) {
      if (typeof scene.durationSec !== "number" || !Number.isFinite(scene.durationSec) || scene.durationSec <= 0) {
        return refuse(`scenes[${i}].durationSec must be a positive number of seconds`);
      }
      request.durationSec = scene.durationSec;
    }
    if (scene.resolution !== undefined) {
      if (!isNonEmptyString(scene.resolution)) {
        return refuse(`scenes[${i}].resolution must be a non-empty string`);
      }
      request.resolution = scene.resolution;
    }
    requests.push({ request, medias });
  }
  return requests;
}

/**
 * Read the request body as bytes, into memory. Returns `undefined` when it exceeds `limit`; the
 * rest of an oversized body is drained unbuffered so the client can still read the 413.
 */
async function readBytes(req: http.IncomingMessage, limit: number): Promise<Uint8Array | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      chunks.length = 0;
    } else {
      chunks.push(chunk);
    }
  }
  return size > limit ? undefined : new Uint8Array(Buffer.concat(chunks));
}

/**
 * Read the request body as text. Returns `undefined` when it exceeds the limit; the rest of
 * an oversized body is drained unbuffered so the client can still read the 413.
 */
async function readBody(req: http.IncomingMessage, limit = MAX_BODY_BYTES): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      chunks.length = 0;
    } else {
      chunks.push(chunk);
    }
  }
  return size > limit ? undefined : Buffer.concat(chunks).toString("utf8");
}

function send(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string | Uint8Array,
  extraHeaders: Record<string, string> = {},
): void {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  res.writeHead(status, { "Content-Type": contentType, "Content-Length": bytes.byteLength, ...extraHeaders });
  res.end(bytes);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(body));
}

/** The small page a login ends on: a heading and a few lines, every one of them escaped. */
function sendPage(res: http.ServerResponse, status: number, heading: string, lines: string[]): void {
  const body = lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("\n");
  const page = `<!doctype html>\n<html lang="zh-Hant">\n<head>\n<meta charset="utf-8">\n<title>ViVid</title>\n</head>\n<body>\n<h1>${escapeHtml(heading)}</h1>\n${body}\n</body>\n</html>\n`;
  send(res, status, "text/html; charset=utf-8", page, CALLBACK_HEADERS);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Belt and braces: a key must not reach a response even if an error message quotes it. */
function redact(text: string, apiKey: string): string {
  return apiKey === "" ? text : text.split(apiKey).join("[redacted]");
}

function errorMessage(err: unknown, fallback = "provider request failed"): string {
  return err instanceof Error && err.message !== "" ? err.message : fallback;
}

/**
 * The `llm` object of a request body, trimmed, or `undefined` after answering 400.
 *
 * The key is required for an LLM anywhere but on this machine. For a loopback base URL
 * (`isLoopbackUrl`) it may be left out or empty — a local LLM server has none — and the
 * config then carries `apiKey: ""`. One that is sent anyway is passed on as usual.
 */
function readLlm(input: Record<string, unknown>, res: http.ServerResponse): LlmConfig | undefined {
  const llm = asRecord(input.llm);
  if (!llm) {
    sendJson(res, 400, { error: "llm must be an object: { baseUrl, model, apiKey } (apiKey is optional for an LLM on this machine)" });
    return undefined;
  }
  // A key is needed unless the base URL turns out to be a loopback one — which only a valid URL can.
  const local = typeof llm.baseUrl === "string" && isApiBaseUrl(llm.baseUrl.trim()) && isLoopbackUrl(llm.baseUrl.trim());
  const keyGiven = llm.apiKey !== undefined && llm.apiKey !== null && llm.apiKey !== "";
  if (local ? keyGiven && typeof llm.apiKey !== "string" : !isNonEmptyString(llm.apiKey)) {
    sendJson(res, 400, {
      error: local
        ? "llm.apiKey must be a string (or left out, for an LLM on this machine)"
        : "llm.apiKey must be a non-empty string (only an LLM on this machine — a 127.0.0.1 or localhost base URL — needs none)",
    });
    return undefined;
  }
  for (const field of ["baseUrl", "model"]) {
    if (!isNonEmptyString(llm[field])) {
      sendJson(res, 400, { error: `llm.${field} must be a non-empty string` });
      return undefined;
    }
  }
  const baseUrl = (llm.baseUrl as string).trim();
  if (!isApiBaseUrl(baseUrl)) {
    sendJson(res, 400, { error: "llm.baseUrl must be an http:// or https:// URL without query or fragment" });
    return undefined;
  }
  const apiKey = typeof llm.apiKey === "string" ? llm.apiKey.trim() : "";
  return { apiKey, baseUrl, model: (llm.model as string).trim() };
}

/** An API root that `/chat/completions` can be appended to: http(s), no query, no fragment. */
function isApiBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === "http:" || url.protocol === "https:") && !value.includes("?") && !value.includes("#");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
