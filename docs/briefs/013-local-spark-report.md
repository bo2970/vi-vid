# Brief 013 run report — local generation on DGX Spark (Wan2.2 TI2V-5B via ComfyUI)

**Status: built, committed locally on `main` (7 commits, not pushed). Gates 1, 2, 3, 5 green
with evidence below; gate 4 (browser) is described for the orchestrator and was not run in a
real browser here; gate 6 honoured — no generation, no model download, no key used.**

Tests **222/222** (175 before, +47 new, 0 skipped, none removed). One existing assertion was
changed, because a gate requires it (see ambiguity 3). Zero new dependencies; no `package.json`
changed. Nothing is red.

**The one thing to keep in mind: nothing here has touched a real ComfyUI.** The adapter is
tested against a simulation whose shapes were read from ComfyUI's source. The first real run on
the Spark is the real test — the list of what it may shake loose is under "Unverifiable".

## What changed

- **`packages/providers/src/comfy.ts`** (new) — `ComfyProvider`, id `comfy`.
  - `submit → poll → fetch` over `POST /prompt`, `GET /history/{id}`, `GET /queue`,
    `GET /system_stats`, `GET /view`. No key, no credential header, `redirect: "manual"` and a
    deadline on every request; a 3xx is an error.
  - **One job at a time.** The adapter holds its own FIFO and sends ComfyUI the next prompt only
    when ComfyUI's queue is empty (its own previous job ended, and nobody else's prompt is
    there). A job that waits is `queued` and has not been sent anywhere. The queue moves on
    `submit()`, on `poll()`, and by a 5 s background timer — so a batch keeps going with the
    popup closed.
  - **Memory guard.** Before each prompt: `/system_stats` → first device's `vram_free` (else
    `system.ram_free`) must be ≥ `minFreeBytes` (default 32 GiB). Below it the job is `failed`
    with the numbers, the freeze warning and NVIDIA's `drop_caches` hint. No figure at all is
    also a refusal. `0` turns the guard off.
  - **Hard limits per job**, whatever the request says: ≤ 1280×704 pixels, ≤ 121 frames,
    ≤ 60 steps; at most 40 jobs waiting. A bigger job is how the box freezes.
  - Job-level failures are `failed` + `error` (memory refusal, workflow rejected with HTTP 400,
    execution error, interrupted, no video output, prompt lost). Transport errors throw — from
    `submit()` for the job whose turn it was, from `poll()` only for the job being asked about.
  - `costUsd: 0` on every finished job. `estimateComfyTime()` from the two frozen benchmark
    points, labelled `估計`; each job carries it in `raw.estimate`.
  - `cancel(job)` drops a job that is still waiting (outside the `VideoProvider` contract).
  - The workflow is a constant in this file, `WAN22_TI2V_5B_WORKFLOW`, marked as a configurable
    template; `ComfyOptions.workflow` replaces it.
- **Server** (`server.ts`, `main.ts`)
  - Default providers are now `fal`, `pika`, `comfy`; `comfy` is one shared instance per server.
  - `localProviders` (default `["comfy"]`): no `apiKey` needed (one that is sent is dropped
    before anything stores it), and a batch's scenes are polled in turn instead of with
    `Promise.allSettled`. Cloud providers: unchanged, key still required, still polled in parallel.
  - `DEFAULT_MODELS.comfy = "wan2.2-ti2v-5b"`.
  - A waiting local job is dropped when its scene is deleted or replaced, or its batch evicted.
  - `main.ts` reads `COMFY_BASE_URL`, `COMFY_MIN_FREE_GB`, `COMFY_WORKFLOW_FILE`; a bad value
    stops startup with one line saying which. It prints a notice when `HOST` is not loopback.
- **Extension** (`api.js`, `popup.html`, `popup.js`, `manifest.json`)
  - Provider list: `fal`, `pika` (still the default), `本機（ComfyUI）`. Choosing local hides the
    video-key block, shows a note in its place, disables the resolution select, caps seconds at 5.
  - No video key is demanded or sent for the local provider (a stored cloud key stays home).
  - Confirm step for local: `本機・$0・預估時間（估計）：N 段 × 約 M 分鐘 ≈ 總時間`, plus a note
    saying where the numbers come from. Still nothing starts before 開始生成.
  - Waits follow the estimate (3× + 30 min) instead of the cloud path's 10 / 30 min.
  - `host_permissions` unchanged (loopback); `optional_host_permissions: ["http://*/*"]`, and
    "檢查連線" asks Chrome for the single host of the Server URL (ambiguity 7).
  - "重新生成全部" on a local batch first drops what the old batch still had waiting.
- **Docs** — README (new "Local generation on a DGX Spark" section, server and extension
  sections updated), `docs/decisions.md` (new entry), this report.

## Gates

| # | Gate | Result |
| --- | --- | --- |
| 1 | `node --test packages/providers apps/server apps/extension` green, ≥ 175, new tests only, zero new deps | **222 pass / 0 fail / 0 skipped.** providers 47 → 75, server 75 → 83, extension 53 → 64. One existing assertion edited (ambiguity 3). No package file changed. |
| 2 | Hermetic adapter tests | **28 tests** in `packages/providers/test/comfy.test.ts`; mapping below. |
| 3 | Server: `/health`, `/generate`, `/batches` sequential | **8 tests** in `apps/server/test/server.test.ts`; below. |
| 4 | Browser | **Not run in a browser.** Steps below. The same flow was driven in Node with the real `popup.js` on a stub DOM (output below) — that is evidence about the wiring, not about Chrome. |
| 5 | Docs | README, `docs/decisions.md`, this report. |
| 6 | No live spend, no download, no key use | Honoured. The only network use was reading public source files and docs. |

### Gate 2 — where each required case is tested

| Required | Test (name starts with `comfy:`) |
| --- | --- |
| submit → queued → running → succeeded → fetch mp4 | `submit → queued → running → succeeded → fetch returns the mp4…` |
| history errors | `a run that fails in ComfyUI (history says error)…`; `a prompt ComfyUI has lost…` |
| HTTP 4xx/5xx | `HTTP 4xx/5xx at submit throws…`; `HTTP errors while polling throw…`; `a workflow ComfyUI rejects (HTTP 400 with an error)…` |
| timeout | `a call that never answers times out` (submit, poll and download) |
| missing output | `a run that finishes without a video file is a failed job` |
| 3xx not followed | `a 3xx is an error and is never followed` |
| serialized queue, never two in flight | `jobs are serialized…` (concurrent polls included); `the next job starts by itself…`; `while ComfyUI is busy with someone else's prompt…`; `a waiting job is not failed by trouble with the job ahead…` |
| `/system_stats` low-memory refusal | `too little free memory → the job is refused…`; `the memory guard is checked again for every job…`; `the memory threshold is configurable…` |
| key / baseURL validation | `there is no key — no request carries a credential…`; `baseUrl must be a plain http(s) URL…` |
| costUsd = 0 | `local generation costs nothing…` |
| time estimate, labelled 估計 | `the time estimate comes from the two frozen benchmark points and is labelled 估計` |

Also: the exact prompt sent (all 11 nodes), request mapping, limits, custom workflow, fetch
refusals, unknown job, queue cap, cancel.

### Gate 3 — server

- `GET /health lists the default providers` → `["fal", "pika", "comfy"]`.
- `comfy: /generate works through the same dispatch, without an API key, and costs $0`.
- `comfy: a key sent along is neither needed, used nor kept — and the cloud providers still require theirs`.
- `comfy: /batches runs local scenes one after another — ComfyUI never holds two — then stitches them`
  (real adapter on a simulated ComfyUI; asserts the order, `maxInFlight === 1`, stitch, download).
- `comfy: a single clip and a batch share the one queue; a failed scene does not stop the rest; 重生 queues again`.
- `comfy: too little free memory is a failed job with the reason; an unreachable ComfyUI is a 502`.
- `a local provider's batch is polled one scene at a time; a cloud batch is still polled side by side`
  (concurrency counted: local max 1, cloud max 4).
- `comfy: a scene that is deleted or replaced, or whose batch is evicted, is dropped…` and
  `abandoning a job never breaks the request…`. Both fail when `abandonJob` is disabled (checked).

### Gate 4 — browser verification (for the orchestrator)

Needs a server whose `comfy` provider answers without a real ComfyUI. Either mock the ViVid
server's HTTP API, or run the real server against a stand-in ComfyUI that answers:
`GET /queue` → `{"queue_running":[],"queue_pending":[]}`, `GET /system_stats` →
`{"system":{},"devices":[{"name":"x","vram_free":107374182400}]}`, `POST /prompt` →
`{"prompt_id":"p1","number":1,"node_errors":{}}`, `GET /history/p1` →
`{"p1":{"outputs":{"58":{"images":[{"filename":"a.mp4","subfolder":"video","type":"output"}]}},"status":{"status_str":"success","completed":true,"messages":[]}}}`,
`GET /view` → any mp4. `/split` needs an LLM answer: mock it, do not spend a key.

1. Reload the unpacked extension. Open the popup: **exactly two cards**, ① 抓出文本 and ② 製作影片.
2. Gear → 進階（模型）→ 影片 Provider has `fal`, `pika` (selected), `本機（ComfyUI）`.
3. Pick `本機（ComfyUI）`: the 影片 API key block disappears; a yellow note says no key is
   needed; 影片 Model becomes `wan2.2-ti2v-5b`; 解析度 is greyed out. Set 每段秒數 to `5`.
4. Server URL on another host → press 檢查連線: **Chrome should ask to allow that host.** This is
   the step most likely to behave differently than expected (see Unverifiable 9). With a
   loopback URL no prompt appears.
5. 完成 → paste text → 製作影片 (no video key is asked for; the LLM key still is).
6. The confirm box shows `本機・$0・預估時間（估計）：N 段 × 約 14 分鐘 ≈ …`, the note under it,
   and 開始生成. Nothing has been sent to ComfyUI yet.
7. 開始生成 → `生成中… 0/N 段完成（本機一次生成一段；關掉這個視窗也會繼續）` → scenes finish one by
   one → `完成：已合併 N/N 段` and **下載影片**.
8. Switch back to `pika`: the key block returns and 製作影片 without a key opens the settings on it.

What the Node run of the same flow printed (real `popup.js`, real server, real adapter,
simulated ComfyUI and LLM; scratch script outside the repo, not committed):

    health  : 連線正常（providers: fal, pika, comfy）
    confirm : 本機・$0・預估時間（估計）：3 段 × 約 14 分鐘 ≈ 42 分鐘
    status  : 分鏡好了：確認段數和預估時間後按「開始生成」。要改內容可以展開「分鏡」。
    progress: 生成中… 0/3 段完成（本機一次生成一段；關掉這個視窗也會繼續）
    done    : 完成：已合併 3/3 段
    link    : 下載影片 <server>/batches/<batch>/video?download=1&v=<t>
    single  : 本機・$0・預估時間（估計）：約 14 分鐘（一支短片）
    single  : 完成（0s） | 花費：本機・$0 | 下載影片
    cloud   : 還沒有影片 API key：請貼在這裡，按「完成」後再試一次。
    lan     : 連線失敗：Failed to fetch（區網主機：請在設定按「檢查連線」，並允許 ViVid 存取這台主機）

It also asserted: no prompt before 開始生成, three prompts in order at 121 frames, never two in
ComfyUI at once, the stitched bytes, no key in anything sent to ComfyUI or logged, and that
檢查連線 on `http://192.168.1.50:8787` requested exactly `http://192.168.1.50/*`.

## EXPECTED vs SAW

Nothing is red. No gate needed a second fix attempt. Three first-run failures, each fixed once:

- Adapter error text kept a trailing space from ComfyUI's message — fixed in the adapter.
- A new server test expected one more poll than the server needs — the test's expectation was
  wrong, corrected (new test, written this run; not an existing gate).
- A new test showed `hostPattern("http://*/")` returned the full wildcard — fixed in `api.js`
  (a `*` in the host now yields no pattern). A `*/` inside a JSDoc comment broke `api.js` once.

## Unverifiable workflow fields

**Checked against public sources fetched during this run** (2026-12-16):

| What | Source |
| --- | --- |
| Node types, links and values of the Wan2.2 5B workflow; the three file names and folders; shift 8, cfg 5, `uni_pc`, `simple`, denoise 1, 1280×704, 121 frames, 24 fps; negative prompt | `Comfy-Org/workflow_templates` → `templates/video_wan2_2_5B_ti2v.json`; file names also on `docs.comfy.org/tutorials/video/wan/wan2_2` |
| Input names of `UNETLoader`, `CLIPLoader` (type list includes `wan`), `VAELoader`, `KSampler`, `VAEDecode`, `CLIPTextEncode`, `ModelSamplingSD3` | `comfyanonymous/ComfyUI` **master**: `nodes.py`, `comfy_extras/nodes_model_advanced.py` |
| `Wan22ImageToVideoLatent`, `CreateVideo`, `SaveVideo` inputs | master **and** tag `v0.28.2` (`comfy_extras/nodes_wan.py`, `nodes_video.py`) |
| `/prompt`, `/history/{id}`, `/queue`, `/system_stats`, `/view` request and answer shapes; history `status`; `execution_error` message | master: `server.py`, `execution.py`, `main.py`, `comfy_api/latest/_ui.py` |
| Memory figures are bytes; `vram_free` = CUDA free + torch reserved − active | master: `comfy/model_management.py` |
| Install steps, port 8188, `cu130`, the `v0.28.2` pin, the `drop_caches` advice | `NVIDIA/dgx-spark-playbooks` → `nvidia/comfy-ui/README.md` |

**Not verified — treat as open until the first real run:**

1. **The workflow has never been executed.** Every field is read from source, none was run.
2. **The API-format translation is mine.** The official template is in the UI's graph format
   (positional `widgets_values`); I mapped positions to input names from the node definitions.
3. **`nodes.py` was read on master only**, not at `v0.28.2` — so `CLIPLoader.device` and
   `UNETLoader.weight_dtype` existing at the pinned tag is an assumption.
4. **`SaveVideo` `format`/`codec`**: plain strings `"auto"`/`"auto"`. Required plain combos at
   `v0.28.2` (read). On master `format` is a dynamic combo and top-level `codec` a hidden
   legacy input; that both strings are still accepted there is traced by reading the code, not
   by running it.
5. **History lists the saved video under `images`** — read on master (`PreviewVideo.as_dict`),
   not at `v0.28.2`. The adapter searches every list of every output node, so another key
   would still be found.
6. **30 steps.** The brief says ~30; ComfyUI's template says 20. Shipped 30.
7. **`/system_stats` on a GB10.** I have not seen a real answer from a unified-memory machine.
   If CUDA's "free" excludes reclaimable file cache there (NVIDIA's playbook hints at this),
   the guard may refuse while memory is in fact available; the error message carries the
   `drop_caches` remedy and `COMFY_MIN_FREE_GB` tunes it.
8. **The 32 GiB default threshold is a guess**, not a measurement.
9. **The benchmark figures (848 s / 330 s) and the fp8-not-int8 black-frame issue** are taken
   from the brief. I could not look for their sources (web search was not permitted in this
   run), and I do not know the step count the benchmarks used — if it was 20, real times at 30
   steps will be about 1.5× the estimate.
10. **"~40 GB disk"** is the brief's figure. The template's own note gives the three files as
    9.31 + 6.27 + 1.31 GB.

If ComfyUI rejects the built-in workflow, the job's error names the node and input; export a
working workflow in API format and set `COMFY_WORKFLOW_FILE`.

## Ambiguities and contradictions in the brief (and how each was resolved)

1. **"Benchmarks/playbooks found in this session's web search"** — that search was not in my
   session, and the search tool was declined here. I fetched known public URLs directly
   instead; the benchmark numbers come from the brief alone.
2. **"A checked-in JSON template"** vs the file list (only `comfy.ts` is new) — the template is
   a typed constant inside `comfy.ts`, not a `.json` file.
3. **"New tests only, none removed/weakened"** vs **"`/health` lists the new provider"** — the
   existing test `GET /health lists the default providers` asserted `["fal", "pika"]`. I
   changed that one expectation to `["fal", "pika", "comfy"]`. No other existing test changed.
4. **`/batches` tests** — `apps/server/test/batches.test.ts` is not in the file list, so the
   new batch tests are in `server.test.ts`.
5. **"Key validation"** for a provider with no key — read as: the adapter accepts no key and
   sends no credential; the server accepts `comfy` without `apiKey` and drops one that is sent;
   cloud providers still get `400` without theirs.
6. **`.env.example`** is not in the file list — `COMFY_*` variables are documented in the
   README only.
7. **"Minimum `host_permissions` (likely `http://*/*`)"** — I first shipped the static
   `http://*/*` (commit `1d45721`), then replaced it (`a626499`) with
   `optional_host_permissions` plus a runtime request for the one host: that is the smaller
   grant, and an automated security review flagged the static one. **Not verified in Chrome.**
   If the prompt does not appear, the fallback is one line: add `"http://*/*"` to
   `host_permissions`.
8. **"The adapter must serialize" + "check memory before submitting"** vs ComfyUI's own queue —
   ComfyUI already runs prompts one by one, but queueing them all at once would make the memory
   check for scenes 2..N measure a machine in the middle of scene 1. So the adapter holds the
   queue. Consequences: the queue is in the server's memory (a restart forgets waiting scenes),
   and there must be exactly one adapter instance per ComfyUI.
9. **`costUsd`** — the contract says "actual charged cost, when the provider reports it". Local
   reports `0` and `reportsCost: true`, so the popup's wait for a late cost ends at once.
10. **Clip length** — the owner chose "5s ≈14min", but the popup's existing default is 3 s
    (≈ 8 min, 73 frames). I did not change the user's setting when they pick the local
    provider; the estimate follows whatever is set, and the README says to set 5.
11. **Resolution** — the contract says "pass through"; the local workflow has one frame, so the
    setting is ignored (and disabled in the popup). Portrait (9:16) is supported by the adapter
    but the popup has no control for it.
12. **`types.ts` is normative and not in the file list**, so "local", "no key" and `cancel` are
    not in the contract: the server has a `localProviders` option and checks for `cancel` by
    duck typing. If more local providers come, these belong in the contract, in its own commit.
13. **Beyond the brief's letter**, each because the feature does not work without it:
    the background timer (otherwise a batch stalls when the popup closes); estimate-based waits
    in the popup (otherwise it gives up after 10 / 30 min); per-job hard limits and the queue
    cap (requests reach the adapter unvalidated); dropping waiting jobs.
14. **`CLAUDE.md` "Layout"** still says `apps/server` and `apps/extension` are not created.
    Stale; not in my file list; untouched.
15. **The server's test page** (`testpage.ts`, not in the file list) still lists only fal and pika.

## Security review findings (automated hook, after the first three commits)

- **Over-broad `http://*/*`** — fixed (ambiguity 7).
- **Unbounded local queue / orphaned jobs** — fixed: cap of 40, `cancel()` for waiting jobs,
  wired to scene delete, scene replace and batch eviction.
- **No authentication for the keyless local provider — NOT fixed, owner decision needed.**
  With `HOST=0.0.0.0` anyone on the LAN can queue clips on the Spark (bounded by the cap and
  the per-job limits, but still hours of compute), and the LLM key crosses the LAN in clear
  text. A shared token would add a settings field and change the frozen architecture, so I
  did not build it. Mitigations in place: startup notice, README warning, and the SSH tunnel
  alternative (`ssh -L 8787:127.0.0.1:8787 <spark>`, server stays on loopback, no manifest
  permission needed at all). **My recommendation: use the tunnel for the first trial.**

## DEAD ENDS

- Web search for the Spark benchmarks — tool permission declined; used direct fetches.
- `build.nvidia.com/spark/comfy-ui` (both URLs) — 404; the playbook's README on GitHub worked.
- A shared fake-ComfyUI helper under `packages/providers/test/` — `node --test` counts every
  file in a `test/` directory as a test; the fake is repeated in each test file instead.
- Letting ComfyUI's own queue do the serializing — defeats the per-job memory check (ambiguity 8).
- A queue that only moves when someone polls — stalls with the popup closed; added the timer.
- Static `http://*/*` host permission — committed, then replaced (ambiguity 7).
- A local `tsc` — none on this machine, and I did not download one.

## Files touched

- New: `packages/providers/src/comfy.ts`, `packages/providers/test/comfy.test.ts`,
  `docs/briefs/013-local-spark-report.md`.
- Changed: `packages/providers/src/index.ts`, `apps/server/src/server.ts`,
  `apps/server/src/main.ts`, `apps/server/test/server.test.ts`, `apps/extension/api.js`,
  `apps/extension/popup.html`, `apps/extension/popup.js`, `apps/extension/manifest.json`,
  `apps/extension/test/api.test.js`, `README.md`, `docs/decisions.md`.
- Not touched: `types.ts`, brief 012, `docs/research/`, `docs/briefs/013-local-spark.md`, the
  untracked dev scripts, any `package.json`, any git/ssh/gh configuration.
- Outside the repo: scratch files under `/tmp/vivid-scratch/` (the popup run above).

## Commits (local, `main`, not pushed)

    8041866 providers: comfy adapter (local Wan2.2 TI2V-5B via ComfyUI)
    a29b22b server: local comfy provider (no key, one scene at a time)
    1d45721 extension: local provider, time estimate in the confirm step
    8b3578e providers: comfy queue cap, and cancel for jobs still waiting
    806d2d3 server: drop a waiting local job when its scene or batch goes away
    a626499 extension: ask for the LAN host at runtime instead of http://*/*
    (this commit) docs: brief 013 run report, README Spark setup, decisions

## Commands run

- `node --test packages/providers apps/server apps/extension` — baseline 175, final 222; also
  per directory and per file while working.
- `node --check apps/extension/popup.js`, `node --check apps/extension/api.js`.
- `node apps/server/src/main.ts` with `PORT=0`/`18787` and good and bad `COMFY_*` values, plus
  one `curl http://127.0.0.1:18787/health` (loopback).
- `node /tmp/vivid-scratch/popup-e2e.mjs` — the popup run above (loopback only).
- A mutation check: `abandonJob` disabled → the two new server tests fail → restored.
- `git status`, `git log`, `git diff --stat`, `git add <named files>`, `git commit` (×7).
  `git add -A` was never used; no push.
- Read-only web fetches of the public sources in the table above.

## Unverifiable here

1. Everything about a real ComfyUI and a real Spark: the workflow, timings, memory behaviour.
2. Real Chrome: the popup's layout, the optional-permission prompt from a popup (whether it
   appears, and whether the popup closes while it does), and whether Chrome's local-network
   rules add a prompt of their own.
3. **Type checking** — no `tsc`; the tests run under Node's type stripping only (as in earlier
   briefs).
4. Node and ffmpeg on the Spark (arm64 Ubuntu): the server needs a Node that runs TypeScript
   directly; this was developed on Node 26.9 on macOS.
5. Whether a multi-hour batch survives in practice: the queue and batches are in the Node
   server's memory, and stitching happens when the popup is open at the end.

## Suggested first trial on the Spark (for the owner's checklist)

1. ComfyUI up, the three files in place, ComfyUI's own Wan2.2 5B template renders once.
2. Server on the Spark, reached through the SSH tunnel; 檢查連線 lists `comfy`.
3. 快速單支, 5 s: note the real time and peak memory (`free -h` during the run).
4. Set `COMFY_MIN_FREE_GB` from that; record the real seconds so the two benchmark points can
   be replaced by measured ones in a follow-up.
5. Only then a short chapter (2–3 scenes).
