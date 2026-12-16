# Brief 014 run report — zero-key local stack: installer, HF-link model loading, local LLM splitting

**Status: built, committed locally on `main` (four commits, listed under "Commits"), not
pushed. Gates 1–6 are green on the evidence below. Nothing is red.**

Tests **281/281** (222 before, +59 new, 0 skipped, none removed or edited — `git diff` shows
zero deleted lines in any existing test file). Zero new dependencies; no `package.json` changed.

Before the first commit the whole diff went to an independent reviewer (a second agent that
had not written any of it). It found nine defects; eight are fixed, each with a test that
failed first, and one is documented as a limitation. See "Review round" — it changed
behaviour in ways the brief does not ask for, so read it before the first Spark run.

**The one thing to keep in mind: none of this has touched real hardware or a real service.**
No Spark, no Ollama, no ComfyUI, no Hugging Face download, no Chrome. The installer is
**UNTESTED** — it passes `bash -n` and its own `--dry-run` on a Mac and has never run on Linux.
The list under "Unverifiable" is what the first Spark run may shake loose; "Spark checklist" at
the end is what to do and what to write down.

## What changed

- **`apps/server/src/llm.ts`**
  - `isLoopbackUrl(url)`: `localhost`, `127.0.0.0/8`, `[::1]`, by the host as written.
  - `apiKey: ""` is a valid `LlmConfig`: the request then has **no `Authorization` header**
    (not an empty `Bearer`). Fixed on the way: the error path did `message.split(apiKey)` —
    with `""` that shreds the message into single characters joined by `[redacted]`.
  - A loopback LLM gets a 10-minute deadline (`LOCAL_SPLIT_TIMEOUT_MS`) instead of 120 s,
    unless the server sets one.
  - `llmFetch`: a plain-http LLM on this machine is called with `node:http` instead of
    `fetch`, because `fetch` gives up after 300 s without response headers whatever the
    deadline says (review finding 1). Everything else still goes through `fetch`.
  - `createLlmUnloader({kind, url, body, …})`: the hook that frees the local LLM's memory.
    `ollama`: `GET /api/ps` → `POST /api/generate {model, keep_alive: 0}` per loaded model →
    `/api/ps` again until empty (20 × 500 ms by default). `post`: one POST to a configured
    URL. Every failure is a rejection with a message; there is no path that passes silently
    (a loaded model that `/api/ps` lists without a name is a failure too).
- **`apps/server/src/model-loader.ts`** (new)
  - `parseHfLink`: `https://huggingface.co/<owner>/<model>` (+ `/tree|blob|resolve/…`),
    `hf.co/…`, bare `<owner>/<model>`. Refuses other hosts, `http:`, ports, credentials,
    `datasets/`, `spaces/`, malformed ids.
  - `MODEL_FAMILIES`: the whitelist. One entry, `wan2.2-ti2v-5b` (= `COMFY_MODEL`), three
    files, 18 144 966 705 bytes. Accepted repo ids: `Wan-AI/Wan2.2-TI2V-5B`,
    `Comfy-Org/Wan-2.2`, `Comfy-Org/Wan_2.2_ComfyUI_Repackaged`.
  - `ModelLoader`: `status()`, `start(link)`, `cancel()`, `snapshot()`. Fetched URLs and
    written paths come **only from the whitelist**; the link selects a family. Downloads go to
    `<dest>.part`, are renamed when whole, resume with `Range`, are checked for length (the
    server's `Content-Length`, or the whitelist size when it sends none), and are never
    repeated for a file that is in place. Free disk is checked first. One download at a
    time — `start()` calls are serialised, so two requests arriving together cannot both
    begin one. No Hugging Face API call, no token, no `siblings[].size`.
- **`apps/server/src/server.ts`**
  - `readLlm`: key optional for a loopback base URL, still required otherwise.
  - `readyForLocal`: runs `ServerOptions.llmUnload` before `/generate`, `/batches` and scene
    regeneration **for local providers only**; on failure `503` and nothing is submitted.
  - A `/split` to a loopback LLM while local jobs are unfinished → `409` (unfinished jobs are
    re-polled first, so a batch that ended unobserved does not block). "Unfinished" includes
    a local start that is between its unload and its first job, and a clip ComfyUI is still
    rendering after its scene was deleted or replaced.
  - Local generation while a loopback `/split` is still waiting for its answer → `409`
    `not started: a scene plan is still being made by the local LLM…`.
  - `GET /models`, `POST /models/download`, `DELETE /models/download`. Same origin rule as
    the rest of the API: a page on another site cannot start a download.
- **`apps/server/src/main.ts`**: `COMFY_MODELS_DIR`, `LLM_UNLOAD_URL` (`off` to disable),
  `LLM_UNLOAD_KIND`, `LLM_UNLOAD_BODY`, `LLM_TIMEOUT_SEC`. The unload hook is **on by default**
  (Ollama at `127.0.0.1:11434`, or wherever the last keyless `/split` went). Two startup lines
  say what is configured.
- **Extension** (`api.js`, `popup.html`, `popup.js`; `manifest.json` untouched)
  - Text-LLM Base URL and Model moved out of "進階" into the settings proper, default
    `http://127.0.0.1:11434/v1` + `hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL`, with
    "本機（Ollama）" / "OpenRouter" preset buttons.
  - The LLM key block is hidden for a loopback Base URL; `buildLlm` neither requires nor sends
    a key there (a stored cloud key is not sent to the local server).
  - `llmDefaults`: a fresh install is local; an install that already stores an LLM key stays
    on OpenRouter (and that is then written to storage).
  - **全本機模式**: provider `comfy`, 5 s, local LLM — one click.
  - **本機影片模型**: link box, 下載, 取消, progress line with size / percent / speed / ETA,
    and the installed list. Polls `GET /models` every 2 s while a download runs and the
    settings are open.
  - No new persisted key, no new card, no new permission.
- **`scripts/spark-install.sh`** (new): see gate 4.
- **Docs**: README ("Zero keys: everything on one DGX Spark", server API, extension settings),
  `docs/decisions.md` (new entry), this report.

## Gates

| # | Gate | Result |
| --- | --- | --- |
| 1 | suite green, ≥ 222, new tests only, no `package.json` | **281 pass / 0 fail / 0 skipped / 0 todo.** providers 75 → 75, server 83 → 129, extension 64 → 77. Existing test files: only `api.test.js` changed, by appending (584 insertions, 0 deletions). |
| 2 | the listed tests | all present — table below. |
| 3 | popup | done; evidence is source assertions plus the real `popup.js` driven on a stub DOM. **Not opened in Chrome.** |
| 4 | installer passes `bash -n`, documented UNTESTED, commands / disk / RAM / rollback | `bash -n` OK. Banner in the script, README and here. |
| 5 | docs | README, `docs/decisions.md`, this report. |
| 6 | no live spend / download / generation / key use / outbound calls except public docs | honoured — see "Network use" for exactly what was read. |

### Gate 2 — where each required case is tested

| Required | Test |
| --- | --- |
| loopback LLM base URL needs no key | `local-llm`: `a loopback LLM base URL needs no key: omitted, empty, blank or null all go through keyless` (4 hosts × 4 forms; asserts no `Authorization` header) |
| non-loopback still does | `local-llm`: `a non-loopback LLM base URL still requires a key — cloud stays BYOK` (7 hosts incl. LAN Ollama, `0.0.0.0`, `127.0.0.1.example.com`); the existing `POST /split validates its input` still passes unchanged |
| `/split` with a mocked OpenAI-compatible local server + `mature: "off"` | `local-llm`: `zero keys: POST /split to a mocked local OpenAI-compatible server…` — a real HTTP server on an ephemeral loopback port, reached with the real `fetch`; asserts the path, no credential header, the `"off"` system prompt |
| HF link parsing | `model-loader`: `parseHfLink: the ways a Hugging Face model link is written…`, `parseHfLink: anything that is not a model repository… is refused (400)` (33 bad inputs) |
| whitelist | `the whitelist: Wan2.2 TI2V-5B fp16 is the one supported family…` (files = what the built-in workflow loads; total = 18 144 966 705); `the whitelist: a model that is not on it is refused (422)… nothing is fetched` |
| cancellation | `cancel: the download stops, nothing half-written is left under a final name, and the next attempt continues…`; `cancel: a file whose last byte had already arrived is kept…`; `cancel: a stream that ends short while being cancelled…`; via HTTP in `POST /models/download answers each refusal…; DELETE cancels` |
| progress events (mocked HTTP) | `download: the family's files land in the configured models directory, byte for byte, with progress events along the way` (monotonic, totals, speed, ETA = remaining / speed); `download: progress reports are throttled…` |
| writes to the configured directory | same test: the directory tree is exactly the three whitelisted paths, contents byte-identical |
| refuses a path escape | `path escape: a destination outside the models directory is refused before anything is fetched or written` (11 forms: `../`, nested, absolute, `\`, NUL, `.`, `..`, empty) |
| unload hook before a comfy batch | `memory orchestration: the local LLM is unloaded before a comfy batch — before ComfyUI is given anything` (real `ComfyProvider` on a simulated ComfyUI; shared event log asserts `unload → unloaded → prompt`) |
| failure fails the batch | `memory orchestration: when the unload fails the batch fails — a clear 503, and nothing reaches ComfyUI` |
| repeated batch does not double-download | `repeated batches never download anything…` (3 rounds of batch + single clip + download request → still 3 hub requests); `never downloaded twice: a model that is already there is not requested again…`; `never downloaded twice: asking for the model that is downloading returns that download…` |

Also covered: the unloader on its own (4 tests, every failure mode), `/split` refused while
local clips render, plan-then-refusal replies, disk-space refusal, resume against a hub that
ignores `Range`, a stale `.part`, a complete `.part`, the origin rule on `/models`, and a
server without `COMFY_MODELS_DIR`.

**Do the tests bite?** Before the review round, 32 mutations were applied one at a time (unload hook skipped, unload
failure ignored, keyless accepted for a remote host, whitelist bypassed, path check removed,
present file re-downloaded, `Range` dropped, disk check removed, popup key rules, …). 30
failed the suite when first applied, 2 survived. Both survivors were real gaps — a file that
had fully arrived was discarded if the cancel came with its last bytes, and no test covered a
stream that ends short during a cancel. The code was changed for the first (a whole file is
kept; a complete `.part` is moved into place instead of fetched again) and three tests were
added. The cancel mutants were re-run against the final code in a scratch copy just before
committing: "partial file moved into place", "cancelled short stream treated as whole" and
"fully-arrived file dropped on cancel" each fail the suite (2, 1 and 1 failing tests). The
other 29 were not re-run after the last test-harness change, nor after the review fixes.

The review fixes got their own 15 mutations (scratch copy): 14 fail the suite. One survives —
removing the `res.complete` check in `llmFetch` — because a reply that is cut off already
arrives as an `error` on the response, which the test does exercise; the check is a second
guard for the same thing and is left in.

### Gate 3 — popup

- `the local text LLM is the default…`: `LOCAL_LLM_BASE_URL === "http://127.0.0.1:11434/v1"`;
  both inputs are in `popup.html` with those defaults and **outside** the 進階 fold.
- `buildLlm: a loopback base URL needs no key and sends none; any other still requires one`.
- `the settings: no key field for a local LLM, none for local video, a link box for the model…`:
  the LLM key is one block, hidden by `updateKeys()` for a loopback URL; no unconditional
  `requireKey("llmApiKey"` is left; exactly two password inputs in the popup; still two cards.
- Three tests load the **real `popup.js`** against a stub DOM built from `popup.html`'s ids:
  fresh install → 製作影片 posts `/split` with `llm: {baseUrl, model}` and no key, the settings
  never open; 全本機模式 → provider `comfy`, both key blocks hidden, link pasted → `POST
  /models/download {url}`, status lines follow the server; an install with a stored key stays
  on OpenRouter, and a cloud URL without a key still opens the settings on the key field.

That is evidence about the wiring. It is not Chrome: layout at 360 px, real `chrome.storage`,
and the 2-second polling were not seen running.

**Browser check for the orchestrator** (mock the server; do not spend or download):
1. Reload the unpacked extension on a clean profile. ⚙: "文字 LLM Base URL" reads
   `http://127.0.0.1:11434/v1`, no LLM key field is visible, the note says no key is needed.
2. Type `https://openrouter.ai/api/v1` → the key field appears. "本機（Ollama）" → it goes.
3. 全本機模式 → 影片 API key block gone, "本機影片模型" block appears, 進階 shows
   `本機（ComfyUI）` / `wan2.2-ti2v-5b` / 5 s.
4. With `GET /models` mocked as "downloading": the progress line updates every 2 s, 取消 is
   visible, 下載 is disabled. Mock it as done: `wan2.2-ti2v-5b：已安裝，可以使用`.
5. Main view, text pasted, 製作影片 → one `POST /split` whose body has no `apiKey`.

### Gate 4 — installer

`bash -n scripts/spark-install.sh` → OK (bash 3.2 on macOS; the target is bash 5).
`--help`, `--dry-run`, `--uninstall --dry-run`, an unknown flag and three bad settings were
run **on this Mac**: they print and exit, and create nothing (checked: no `~/vivid-stack`, no
`~/.config/systemd`, temp directory entry count unchanged — a first version leaked one empty
temp file in a dry run; fixed). **No install step was executed anywhere.**

The script carries: an UNTESTED banner, exact commands (every one is echoed before it runs),
expected disk (≈ 70 GB, 80 GB asked for) and memory, and ROLLBACK both as `--uninstall` and
as commands to paste. README section 1 repeats them.

## Review round (before the first commit)

A second agent reviewed the uncommitted diff with no access to my reasoning. Six of its nine
findings it reproduced by running code; I reproduced every one I fixed as a failing test
first (9 new tests red on the unfixed code, 120 existing server tests green; then all green).

| # | Finding | What was done |
| --- | --- | --- |
| 1 | **The 10-minute local deadline could not be reached**: Node's `fetch` stops at 300 s without response headers, and a non-streamed completion sends headers last. `LLM_TIMEOUT_SEC` above 300 did nothing, though the README said to raise it. | `llmFetch`: plain-http loopback LLM calls go through `node:http`. The 300 s limit itself cannot be shown in a hermetic test; the test shows the built-in `fetch` is not used for a local LLM and that the caller's deadline, error messages and no-redirect rule hold on the new path. Run by hand as well — see "Manual check" below. |
| 2 | **Two simultaneous `POST /models/download` started two downloads** writing the same `.part` (the reviewer got a 210 000-byte file for a 200 000-byte one, under its final name, reported installed). | `ModelLoader.start()` is serialised. Test: concurrent starts, in the loader and over HTTP, give one download id and one request per file. **Not covered:** two server processes sharing one `COMFY_MODELS_DIR`. |
| 3 | **Local generation could start while a local `/split` was still running** (popup: a chapter plan in progress + 快速單支); and a `/split` could slip in between the unload and the first job. | Two counters in `server.ts`; `409` either way. Tests for both directions, and that a failed plan / a refused start releases the lock. |
| 4 | A `/blob/` link to one of the family's own files was refused under the old repository spelling, and for the text encoder (which lives in the Wan 2.1 repository). | `ModelFile.aliases`; a file link matches the file's repository under any of its names. The Wan 2.1 repository as a whole still does not select Wan 2.2. |
| 5 | **Deleting (or regenerating) a scene made the server forget a clip ComfyUI was still rendering**, so the next local `/split` was allowed next to it. | Unfinished local jobs that leave the job table are still watched until they end. Test with the real `comfy` adapter on the simulated ComfyUI. |
| 6 | **Popup: with an LLM key stored, an emptied Base URL showed "stays on this machine" and hid the key field, but the next open went back to OpenRouter** — and sent the chapter there. | `buildLlm` and the settings view now read an empty field by the same rule as `restore()` (`llmDefaults`). Test drives the real `popup.js`: emptied field, same LLM now and after reopening. |
| 7 | Installer: `ollama pull` ran straight after `systemctl restart ollama`; a refused connection would be reported as "the model cannot be pulled". | Waits up to 60 s for `ollama list`; separate warning if Ollama never answers. Untested, like the rest of the script. |
| 8 | Installer: a 32 768-token context is too small for the popup's own 50 000-character limit in Chinese (reviewer's estimate: 35–50k tokens); Ollama truncates silently. | Default `VIVID_LLM_CTX` raised to **65536**. This is a judgment on an estimate — see ambiguity 12. |
| 9 | Smaller: (a) resume appends to a `.part` without checking the upstream file is the same one; (b) a short body without `Content-Length` was taken for the whole file; (c) a loaded Ollama model without a name read as "nothing loaded"; (d) a `grep` under `pipefail` ended the installer before its own error message. | (b), (c), (d) fixed, (b) and (c) with tests. **(a) not fixed** — see DEAD ENDS and follow-ups. |

The reviewer found nothing in the keyless validation, the path-escape check, the cancel path
or the unchanged cloud providers, and called two tests weak: the batch half of "repeated
batches never download" cannot fail (true — batches do not touch the loader at all; that is
ambiguity 3), and the timeout test only checks the value handed to `setTimeout` (true; the
transport tests above are what now cover the deadline).

**Manual check of finding 1** (not in the suite — it takes 5½ minutes; loopback only): a
stand-in LLM that answers after 330 s, the same `splitScenes` call through both transports.

| transport | EXPECTED | SAW |
| --- | --- | --- |
| built-in `fetch` (the code before the fix) | fails near 300 s | `FAILED after 301 s: LLM request failed: fetch failed` |
| `llmFetch` (after) | the plan, at 330 s | `OK after 330 s, 1 scene(s)` |

## EXPECTED vs SAW

Nothing is red at the end. Two things were red on the way and are worth knowing:

| | EXPECTED | SAW | Outcome |
| --- | --- | --- | --- |
| mutation "present file is re-downloaded" | the suite fails within a second | 5 tests failed, then the test process **did not exit** (idle, 0 % CPU; 120 s timeout) | Not a loop in the loader. When a server-route test failed mid-download, the temp-dir cleanup raced the still-running download, its hook threw, and the hook that closes the HTTP server never ran. Cleanup now stops the download first. A red run now exits at once (verified on a scratch copy: 13 pass / 5 fail, < 1 s). |
| mutation "cancelled file moved into place" | at least one test fails | 271 pass | A real gap, fixed in code and tests (see "Do the tests bite?"). |
| first run of the review tests on the unfixed code | 9 fail, the run ends | 9 failed, then the run **did not exit** (moved to background at 180 s, stopped by PID) | A test held its fake LLM open, which left the server's 10-minute split timer armed. The two tests that hold something now release it in an after-hook; the red run then ended by itself (120 pass / 9 fail). |
| mutation "transport ignores the caller's signal" | a test fails | the run hung (45 s timeout) | The deadline test now has a 2 s watchdog that only fires in a failing run; the mutant fails in under a second. |

## DEAD ENDS

- **Sizes / installed-check from the Hugging Face API** — the brief rules out `siblings[].size`,
  and it needs a network call just to answer "is it installed". Sizes are pinned per file.
- **Pinning SHA-256 for the three files** — the hashes reached me only through a page summary
  (see "Network use"); one mistyped digit would fail every download after 18 GB. Left out;
  length is checked. Follow-up below.
- **`connection refused` at the Ollama URL = "nothing to unload"** — cannot tell "no LLM on
  this machine" from "the LLM is somewhere I am not looking". Fails closed; `LLM_UNLOAD_URL=off`
  is the explicit way out.
- **Unload only when the server remembers a local `/split`** — a server restart forgets, while
  Ollama still holds the model. The hook always runs.
- **Changing the default video provider to `comfy`, or dropping `optional_host_permissions`** —
  both are pinned by existing assertions (gate 1 forbids touching them). See ambiguities 1, 4.
- **New persisted popup fields** (the link, a "local mode" flag) — `PERSISTED` is pinned to its
  13 names by an existing test. The existing `llmBaseUrl` / `llmModel` carry the local setup.
- **`response_format: json_object` for the local LLM** — would change the request body that
  existing tests pin to `{model, temperature, messages}`; the parser already takes the plan
  out of prose, fences and a trailing refusal.
- **Faking `fetch` for the "mocked local LLM"** — replaced by a real loopback HTTP server, so
  the header assertions are about what actually goes on the wire.
- **ComfyUI in a container** — NVIDIA's ComfyUI playbook is a venv on the host; so is this.
- **`If-Range` / a stored ETag to validate a resumed `.part`** (review finding 9a) — after
  Hugging Face's redirect the ETag that comes back is the CDN's, and whether it matches on the
  next request is exactly the kind of thing I cannot check without a download. A wrong guess
  makes every resume start from zero. Left as it is: the files are checked by length only.
- **A streamed (`stream: true`) completion to get headers early** (finding 1) — changes the
  request body existing tests pin, and every reply would need SSE parsing. `node:http` does it
  without touching the request.
- **Killing the hung red run by name** — not again: stopped by PID.
- **Mutation runs in the working tree** — abandoned after the hang above; see "Incident".

## Incident during the run (resolved)

While reproducing the hang, I killed the stuck test with `pkill -f <test file name>`. The
pattern also matched the shell that was about to restore the mutated file, so
`apps/server/src/model-loader.ts` was left with four lines removed (the "already present"
check). I re-inserted exactly those four lines; the suite went back to green and the mutant
for that check fails again. The backup copy could not be found afterwards for a byte-for-byte
diff, so "identical to before" rests on the block being the mutation's own pattern plus the
tests. All later mutation runs used a scratch copy of the repo; the working tree was not
mutated again. Nothing was committed in between.

## Files touched

Modified (the review round touched the same files, no others): `apps/server/src/llm.ts`, `apps/server/src/server.ts`, `apps/server/src/main.ts`,
`apps/extension/api.js`, `apps/extension/popup.html`, `apps/extension/popup.js`,
`apps/extension/test/api.test.js` (appended only), `README.md`, `docs/decisions.md`.

New: `apps/server/src/model-loader.ts`, `apps/server/test/local-llm.test.ts`,
`apps/server/test/model-loader.test.ts`, `scripts/spark-install.sh`, this report.

Not touched: `apps/extension/manifest.json`, `packages/providers/**`, every existing server
test, `docs/briefs/014-zero-key-local.md`, brief 012, `docs/research/`, `.env.example`,
`apps/server/src/testpage.ts`, the untracked dev scripts in the repo root, the kit.

## Commits

Local, on `main`, authored `Bo Lin <bo@nissology.ai>`, not pushed (`git log` has the hashes):

1. `server: keyless local LLM, unload before local generation, models by Hugging Face link`
2. `extension: local LLM by default with no key, 全本機模式, model download by link`
3. `scripts: spark-install.sh, the one-machine installer (untested)`
4. `docs: brief 014 run report, README zero-key flow, decisions`

The suite was run on an export of commits 1 and 2 as well as on the final tree; the counts
are in the final message of the run, not here — this file is part of commit 4.

## Commands run

- `node --test packages/providers apps/server apps/extension` — the gate, many times; last: 281/281.
- Review round: the new tests on the unfixed code (red), per-test runs with
  `--test-name-pattern` and `--test-timeout` to find the one that hung, `kill <pid>` on two
  stuck test runs, a second mutation script (scratch copy only), and
  `node /tmp/vivid-slow/slow.ts …/apps/server/src/llm.ts` — the 330 s manual check, a script
  outside the repo, since removed.
- `node --test apps/server/test/local-llm.test.ts`, `…/model-loader.test.ts`, `node --test apps/extension`.
- `node apps/server/src/main.ts` — four start-up smokes: `PORT=0 COMFY_MODELS_DIR=/tmp`
  (started on an ephemeral loopback port, killed after 1 s), and three bad settings
  (`LLM_UNLOAD_KIND=post` without URL, `LLM_UNLOAD_KIND=x`, `COMFY_MODELS_DIR='~/…'`) → each
  exits 1 with one line naming the variable.
- `bash -n scripts/spark-install.sh`; `scripts/spark-install.sh --help | --dry-run |
  --uninstall --dry-run | --bogus`, and `--dry-run` with three invalid settings.
- Mutation scripts (Python, apply → run suite → restore), first in the working tree, then in
  a scratch copy under the temp directory; `ps` / `sample` on the hung test process; `pkill`.
- `git status`, `git diff`, `git log`, `git config user.name|user.email` (read-only), and the
  commits listed below. No push, no branch, no history rewrite.
- No `npm`/`pnpm` command, nothing installed.

## Network use (gate 6)

No key was used, nothing was generated, no model file was downloaded, nothing was installed,
no SSH. Tests bind ephemeral ports on `127.0.0.1` only. Public pages were read through the
fetch tool to check facts:

- Ollama: `github.com/ollama/ollama/blob/main/docs/api.md`, `docs.ollama.com/faq`, `/linux`,
  `/openai` — unload by `keep_alive: 0`, `/api/ps`, `OLLAMA_CONTEXT_LENGTH` (default 4096),
  the systemd override file, install and uninstall commands, "the key is required but ignored".
- NVIDIA: `dgx-spark-playbooks` `nvidia/comfy-ui/README.md` and `nvidia/ollama/README.md` —
  the install and cleanup commands the installer follows.
- `nodejs.org/dist/latest-v24.x/` — the arm64 tarball name pattern and `SHASUMS256.txt`.
- Hugging Face: the file-listing pages of `Comfy-Org/Wan_2.2_ComfyUI_Repackaged` and
  `Comfy-Org/Wan_2.1_ComfyUI_repackaged`, the model page of `Wan-AI/Wan2.2-TI2V-5B`, **and the
  JSON file listings behind those pages** (`huggingface.co/api/models/…/tree/main/…`) for exact
  byte sizes. Those are metadata, not weights — but they are an API endpoint rather than a
  documentation page, so I am naming them here rather than calling them "docs".
- `ollama.com/library/qwen4` (+ `/tags`), a Hugging Face model search, and the model cards of
  `unsloth/Qwen4-35B-A3B-GGUF` and `ggml-org/Qwen4-35B-A3B-GGUF` — which tags exist.

All of these reached me as summaries written by the fetch tool, not as raw pages. Every fact
taken from them is listed under "Unverifiable".

## Unverifiable from here

**Installer — every step.** Never run on a Spark or on any Linux.
1. Preflight: `uname -m` = `aarch64`, `/etc/os-release` `ID=ubuntu` on DGX OS, `df -Pk`,
   `/proc/meminfo` parsing.
2. apt: package names on DGX OS (`python3-venv`, `xz-utils`).
3. Node: the `latest-v24.x` tarball name pattern, the `sha256sum -c` line, `tar --strip-components`.
4. ComfyUI: that the `cu130` index has aarch64 wheels for the system Python; that tag
   `v0.28.2` exists upstream (taken from the playbook text, as in brief 013); `pip` inside the venv.
5. Ollama: `install.sh` on DGX OS; that it creates `ollama.service`; the drop-in file being
   honoured; **that `OLLAMA_CONTEXT_LENGTH` applies to `/v1/chat/completions`** (the FAQ says it
   sets the server default; the OpenAI page does not mention it).
6. `ollama pull hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL`: a two-part split GGUF in a
   subfolder, architecture `qwen4_moe` — whether Ollama's `hf.co/` pull and its bundled
   llama.cpp handle either is unknown. The script warns and carries on if it fails.
7. systemd user units: `systemctl --user` over SSH without a user bus, `WantedBy=default.target`,
   lingering, a `$HOME` with spaces in it (the unit files do not quote paths).
8. The final health checks and their timing.

**Hugging Face downloads.** The loader was exercised against a fake hub only.
9. Repo ids, file paths and the three byte sizes (9 999 658 848 / 1 409 400 960 /
   6 735 906 897). If a size is off, the estimate and the disk check are off by that much;
   the download itself goes by the server's `Content-Length`.
10. The renamed repo ids (`Comfy-Org/Wan-2.2`, `Wan-2.1`) are what the pages show; the old
    names are what was actually requested. If the new ids are wrong, every download is a 404
    with the URL in the message — fix: the `repo` fields in `MODEL_FAMILIES`.
11. Redirects to the CDN with `Range`; `Content-Range` on a 206 after a redirect; the 416
    answer's `bytes */N`; throttling; a stall mid-stream (Node's fetch gives up after 5 min
    without a byte, I believe — not tested).
12. File contents are not hash-checked.

**Ollama unload.**
13. The API shapes are from the docs. Not known: what `/api/ps` shows while a model is still
    loading or answering; how long after `keep_alive: 0` a model leaves
    `/api/ps` on a Spark (default wait 10 s), and whether "gone from `/api/ps`" means the
    memory is back in the pool as ComfyUI's `/system_stats` sees it. The free-memory guard
    before each clip is the backstop, and its 32 GiB default is itself unmeasured (brief 013).

**The local LLM.** Nothing was measured.
14. Refusal count and plan quality for the three prompts the brief names — the owner's first
    run. Whether "plan, then canned refusal" still parses is tested with a made-up reply only.
15. The 600 s deadline, the 65 536-token context (and what it costs in memory), 25–35 GB
    while loaded, ≈ 31 GB on disk. Tokens per Chinese character for this model: an estimate.
16. The 24.6 GB / 76 tok/s figures are the MLX build on a Mac and do not transfer.

**Browser.**
17. Not run in Chrome. See the browser check under gate 3.

**Types.**
18. No type check was run: the repo has no `tsc`, Node only strips types, and `tsconfig.json`
    includes `packages/*` only. The new TypeScript uses erasable syntax only (no enums,
    namespaces or parameter properties — `ModelLoaderError.status` is a plain field).

## Contradictions and ambiguities in the brief

1. **"no `http://*/*` permission" vs gate 1.** `manifest.json` lists `http://*/*` under
   `optional_host_permissions`, and an existing test asserts exactly that list. Removing it
   means editing an existing assertion, which gate 1 forbids. I left the manifest alone: the
   zero-key path never requests it (Server URL is loopback, which is granted statically).
   **Owner decision:** remove the optional permission and the LAN path with it?
2. **"Default = Qwen4-35B-A3B 3-bit" + "Ollama-compatible `/v1`".** The measured 3-bit build
   is MLX (Mac only). Ollama's library has this model at 4 bits and up, no 3-bit tag. I kept
   the frozen "3-bit": `hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL` (30.9 GB), unverified in
   Ollama, with `qwen4:35b-a3b-q4_K_M` documented as the fallback. On a 121 GiB machine the
   4-bit official tag is arguably the better default — it is the one known to be packaged for
   Ollama. **Owner decision** after the first `ollama pull`; it is one constant in `api.js`,
   one default in the installer, one `value=` in `popup.html` (a test keeps the first and
   third in step).
3. **"repeated batch does not double-download".** Batches do not download at all. I read it
   as: a repeated download request fetches nothing, and batches — repeated or not — never
   fetch a model. Both are tested. If it meant "a batch should fetch a missing model", that is
   not built, deliberately: 18 GB should not start as a side effect of 開始生成.
4. **"cloud pika/fal unchanged and still default" vs "sensible default `127.0.0.1:11434/v1`".**
   Read as: video provider default unchanged (`pika`, pinned by a test); **LLM** default now
   local. Consequence: a fresh install needs one click (全本機模式) to be fully local. And to
   avoid silently breaking an existing cloud setup, an install with a stored LLM key keeps
   OpenRouter. That migration rule is mine, not the brief's.
5. **Memory orchestration, scope.** The brief says "before a `comfy` batch". I also run the
   unload before a single local clip and a regenerated scene, and I refuse a keyless `/split`
   while local clips render (`409`). The second is not asked for; it follows from "the LLM may
   be loaded again … after the batch". It also means the next chapter cannot be planned while
   one renders. **Owner call** — it is one `if` in `server.ts`.
6. **The unload is on by default in `main.ts`.** A Spark that runs `comfy` with a *cloud* LLM
   and has no Ollama now gets a `503` on 開始生成 until the server is started with
   `LLM_UNLOAD_URL=off`. That is a behaviour change for brief 013's setup, chosen because the
   brief calls the orchestration mandatory.
7. **"NVIDIA playbook/container".** The ComfyUI playbook is a venv, not a container, and it
   starts ComfyUI with `--listen 0.0.0.0`. The installer uses the venv and `127.0.0.1`
   ("one machine, no LAN").
8. **"Downloads are large (10–33 GB)".** The one supported family is 18.1 GB. README 013 said
   "≈ 17 GB" — the same three files in GiB.
9. **Repository names.** Brief 013's README names `Comfy-Org/Wan_2.2_ComfyUI_Repackaged`; the
   pages now show `Comfy-Org/Wan-2.2`. Both are accepted in a link; downloads use the new name.
10. **Files I may touch.** `.env.example` is not on the list, so the new variables are
    documented in the README only. `testpage.ts` is not on the list, so the server's own test
    page still offers neither `comfy` nor a keyless LLM. `CLAUDE.md`'s "Layout" still says
    `apps/server` does not exist. None of these were changed.
11. **"mock HF API".** There is no HF API call to mock — the loader only issues file `GET`s.
    The mock is of those.
12. **Context length.** The brief does not give one. I first wrote 32 768; the review argued a
    50 000-character Chinese chapter does not fit, and I raised the installer default to
    65 536 on that estimate, unmeasured in both directions (tokens per character; memory for
    the larger context). The server accepts 100 000 characters, which no setting here is
    sized for — and Ollama cuts silently, so an over-long chapter yields a plan for its tail,
    not an error. **Owner decision** after the long-chapter run: context, or a lower text limit.
13. **More refusals than the brief asks for.** Besides ambiguity 5: local generation is now
    refused (`409`) while a local scene plan is being made. In the popup that means 快速單支
    with the local provider cannot start while 製作影片 is still planning with the local LLM.
    The alternative — unload anyway — kills the plan in progress; starting without unloading
    is what the brief forbids.

## Follow-ups (not done, on purpose)

- Verify downloads against pinned SHA-256 once the hashes have been read directly.
- A second whitelist entry needs a workflow in the `comfy` adapter (`packages/providers`, not
  in this brief's file list) and a way to tell families apart in a shared repository — the
  loader already keeps the file path of a `/blob/` link for that.
- The popup shows server errors in English (`not started: the local LLM could not be
  unloaded first…`), as it does for every other server error.
- After a **server restart** mid-batch, the server no longer knows a clip is rendering, so a
  keyless `/split` is not refused. The free-memory guard still stands before the next clip.
- **Resume does not verify the upstream file is unchanged** (review 9a): if a whitelisted
  file is replaced upstream between a cancelled download and its resume, old and new bytes
  are joined and — when the length happens to match — installed. Fixed by the SHA-256 pin above.
- **Two ViVid servers on one models directory** can still both download (review 2): the lock
  is per process.
- A cloud LLM, or a local one behind https, still meets `fetch`'s 300 s limit; only a
  plain-http loopback LLM has the long deadline.

## Spark checklist (for the owner's first run)

1. `scripts/spark-install.sh --dry-run`, read it, then `scripts/spark-install.sh`.
   Write down any step that fails and what fixed it.
2. `ollama list` — did the 3-bit model pull? If not: `ollama pull qwen4:35b-a3b-q4_K_M` and
   put that id into 設定 → 文字 LLM Model. Record which one is in use.
3. Extension → 全本機模式 → paste `https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B` → 下載.
   Record: time, speed, whether 取消 + 下載 resumed, final `ls -l` sizes of the three files.
4. 製作影片 on three texts — **neutral, explicit, a long chapter (50 000 characters)** — and
   for each: plan or error, scene count, refusal text in the reply or not, seconds, and
   `free -h` at the peak. Repeat the explicit one with 18+ 段落處理 = 忠實呈現.
5. 快速單支 once: `free -h` before, during, after. Then `ollama ps` — it should list nothing
   while the clip renders. Set `COMFY_MIN_FREE_GB` from what you saw.
6. One short chapter end to end: plan → 開始生成 → stitched video.
