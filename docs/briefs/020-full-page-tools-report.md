# Brief 020 run report — full-page app + Higgsfield tool controls

**Status: built, committed locally on `main` (listed under "Commits"), not pushed. The
acceptance gate is green. Nothing is red. But the six new Higgsfield tools are spoken from
argument shapes that are recorded nowhere in this repo — they are guesses, and must be checked
against `GET /mcp/tools` before the first live use (see "Contradictions" 1 and
"Unverifiable"). Gate 3 (a real browser) is the orchestrator's and was not run here.**

Tests **450/450** (414 before, +36, 0 skipped, 0 deleted). No live OAuth, MCP or API call, no
token, no key, no spend. No new dependency; `package.json`, `types.ts`, `oauth.ts`, `mcp.ts`,
`main.ts`, the pika / fal / comfy / API-key adapters, briefs 012–019 and every pre-existing
server test file are untouched. As the brief asked: no independent reviewer round, no
mutation testing.

## What the owner gets

- **The toolbar popup is a launcher**: connection, login, 「開啟完整介面」, ⚙. Both buttons open
  `app.html` in a tab (⚙ on the settings). The two cards and the settings are that page; a
  generation keeps polling there with the popup closed.
- **Logged in, in the settings**: a **模型** dropdown filled from the account's video models
  (default `auto`), and a **角色參考圖** upload with a switch 「生成時使用角色參考圖」.
- **At the confirm step**: `預計 X credits／剩餘 Y` under `N 段・費用以 Higgsfield 帳單為準`; a
  balance below the quote warns and still lets you start.
- **A chapter by login goes out as a batch**: `generate_video_batch`, 12 clips to a call.
- Not logged in, or with an API key: everything behaves as after brief 019. A request with
  the default choices is byte-for-byte the request brief 019 sent.

## Gates

| # | Gate | Result |
|---|------|--------|
| 1 | `node --test packages/providers apps/server apps/extension` green, ≥ 414 | **450 pass, 0 fail, 0 skipped.** providers 108 → 118, server 196 → 207, extension 110 → 125. No test deleted. No `package.json` change. Seven existing extension pins were changed because the brief changes what they pin — listed under "Existing assertions changed". |
| 2 | The tests the brief names | All present — see "Where each is tested". |
| 3 | Browser: full page loads, ⚙ opens settings, launcher works, no pika/fal/comfy | **Not run — the orchestrator's gate.** What tests can say: the pages are driven on a stub DOM; the bans on other providers' fields now cover `app.html` and `popup.html`. |
| 4 | README + decisions + report | `README.md` (new section "The full page and the account's tools", routes, extension intro, three brief-019 sentences updated), `docs/decisions.md` (new entry), this file. |
| 5 | No live call, no new dependency | Held. Both new/extended server-side test files block any non-loopback `fetch` and end with a test that nothing tried. |

### Where each is tested

| The brief asks | Test |
|---|---|
| `app.html#settings` selects settings | `apps/extension/test/api.test.js` — "brief 020, app.html#settings opens on the settings view…"; manifest `options_ui` — "brief 020, the manifest…" |
| launcher buttons call the right URLs | "brief 020, the launcher at work…", "…when things are not there…" |
| `models_explore` list + id whitelist, unknown id refused | adapter: "listModels…"; server (`apps/server/test/app-tools.test.ts`): "GET /mcp/models lists…", "a generation by login takes the model the owner chose…"; extension: "brief 020, the model…", "brief 020, popup: logged in, the settings load…" |
| `submitBatch` groups ≤ 12, index mapping, no dropped scene | adapter: five `submitBatch…` tests; server: "a batch by login goes out together, twelve clips to a call…" (20 scenes → 12 + 8, answers reversed, one clip without a job), "a batch the tool refuses…" |
| quote/balance parse credits, submit no job | adapter: "estimateCredits and balance…"; server: "POST /quote says…"; extension: "brief 020, credits…", two "brief 020, popup: …confirm step…" tests |
| image: non-image / > 10 MB rejected, media id not URL, cleared on logout | adapter: "uploadImage…"; server: "POST /character takes one image…", "an upload that goes wrong…", "重生 after the login changed…"; extension: "brief 020, the character image…", "brief 020, popup: a character image is uploaded…" |
| new routes refuse foreign origins | server: "the account's tools are served to the extension, to the server's own page and to a program on this machine — to no one else…" (6 route × method pairs; foreign origin, other local port, `null` origin, cross-site without `Origin`, non-loopback `Host`; and that nothing refused reached the MCP stand-in) |
| token absent from logs/errors | `assertNoSecret` over every response and log line in each server test, with a stand-in that quotes the bearer back in its refusals; adapter: "a token the MCP server echoes back is not kept in Job.raw either…" and `noToken` in the batch tests |

## EXPECTED vs SAW

Nothing is red. Four places where what was built is not the brief to the letter:

1. **Batch on an MCP server without the batch tool.**
   EXPECTED (brief): by login, `/batches` uses `generate_video_batch`.
   SAW: it does — unless the MCP server answers that the tool does not exist (JSON-RPC
   `-32601`, `-32602` "unknown tool", or a tool result that is exactly "Unknown tool: …").
   Then the scenes go one by one with `generate_video`, and the tool is not asked for again
   for that token. Reason: `apps/server/test/higgsfield-mcp.test.ts:356` (brief 019, not in
   this brief's file list) pins a 5-scene login batch as five `generate_video` calls against a
   stand-in that has no batch tool; the gate forbids weakening it. A refusal or a bad-argument
   error does **not** fall back: those scenes fail with Higgsfield's reason.
2. **"uses `jobs_wait` results by `index`".**
   SAW: each scene is matched to its job by the `index` in the batch answer
   (`wait_args.jobs[].index`, else a result's own `index`, else by position only when there is
   exactly one result per clip). After that each scene is polled by its own `jobs_wait` call
   carrying that `{index, job_id}` — one call per scene per look, as brief 019 built it — not
   one `jobs_wait` per group. Mapping is by index as asked; the polling is not grouped
   (follow-up 2).
3. **"Popup can show status and deep links".**
   SAW: the launcher shows connection and login status and the two links. It does not show
   the progress of a running generation.
4. **Server error texts.** Two of the new errors are in Chinese because the extension shows
   them as they are (`未知的 Higgsfield 模型 …`, `沒有角色參考圖：…`), plus
   `請先登入 Higgsfield`; the rest of the server's errors are English, as before.

## Contradictions in the brief

1. **"verified live tool list, see brief 019"** — brief 019 and its report record the
   arguments and answers of `generate_video` and `jobs_wait` only. For `generate_video_batch`,
   `models_explore` (beyond `{action: "list", type: "video"}`, which the brief gives),
   `estimate_video_cost`, `balance`, `media_upload` and `media_confirm` there is no schema in
   the repo, and I was not allowed to make a live call (a web search for public documentation
   was declined by the permission mode). What is sent is one table, `TOOL_ARGUMENTS`
   (`packages/providers/src/higgsfield-mcp.ts:39`):

   | Tool | Sent (guess) | Answer read as |
   |---|---|---|
   | `models_explore` | `{action: "list", type: "video"}` (from the brief) | first list under `models` / `items` / `results` / `data` / `list`; entry id from `id` / `model` / `name` / `slug`; purpose from `purpose` / `description` / `summary` / `title` |
   | `generate_video_batch` | `{items: [{params}, …]}` — `params` as `generate_video` takes them | `results[]` + `wait_args.jobs[{index, job_id}]`, as `generate_video` answers |
   | `estimate_video_cost` | `{params}` | a number under `credits` / `cost` / `total_credits` / … (two levels down at most) |
   | `balance` | `{}` | a number under `balance` / `credits` / `available_credits` / … |
   | `media_upload` | `{filename, content_type}` | `upload_url` (or `url`, `presigned_url`, …) + `media_id` (or `id`) |
   | `media_confirm` | `{media_id}` | `media_id` if given, else the one from `media_upload` |

   A wrong argument shape is refused by Higgsfield before anything is generated, and its
   reason is shown. The one risky case is the batch: if `items` is not the field, all scenes
   of a batch fail with Higgsfield's validation message (no spend). **Fix the table from
   `GET /mcp/tools` before the first real run.**
2. **Batch by login vs. the pinned brief-019 server test** — see EXPECTED vs SAW 1.
3. **"Full page holds the two main cards" vs. 抓取** — a full page is its own tab, so
   `activeTab` no longer points at the page being read. Built: the launcher records the tab it
   was opened on (`sourceTab` in `chrome.storage.local`) and the full page grabs from that
   tab. Whether Chrome's `activeTab` grant is still usable from the extension page after the
   popup has closed is **not verified** (see "Unverifiable").
4. **"`POST /quote`-independent call to MCP `models_explore`"** — read as: the model list has
   a route of its own and does not depend on `/quote`. The brief names no route for it, nor
   for the image; chosen: `GET /mcp/models` and `GET|POST|DELETE /character`.
5. **Persisted setting names.** An existing pin forbids stored keys that look like account
   state (`/account|auth|token|login|state/i`), so the two new settings are stored as
   `higgsfieldModel` and `useCharacter`.

## What changed

**`packages/providers/src/higgsfield-mcp.ts`** (+397 lines; the `VideoProvider` contract and
`types.ts` are untouched — the new methods are extras of this adapter)

- `submitBatch(requests)` (`:284`): validates every request before anything is sent (a bad
  one throws naming its position); groups of `HIGGSFIELD_MCP_BATCH_MAX` (12); after the first
  call it never throws — every request gets a `Job`, failed ones with a reason.
- `listModels()`, `estimateCredits(req)`, `balance()`, `uploadImage(bytes, contentType)`
  (`:391`–`:438`). The upload refuses non-`image/*`, empty and > 10 MB before sending; the PUT
  carries no bearer, follows no redirect, goes to `https:` only (or the MCP host), and the
  upload URL appears in no error; the media id must be an id, not a URL.
- `ToolMissing` (`:117`) — how "the server has no such tool" is told from a refusal.
- **`Job.raw` no longer holds the token if the MCP server echoes it** (`scrub`, `:1026`): the
  tool's answer is cleaned once, where it is read. This also changes brief 019's `submit()` /
  `poll()` (see "Bugs found").

**`apps/server/src/server.ts`** (+480)

- Routes `TOOL_ROUTES` (`:282`): `GET /mcp/models`, `POST /quote`, `GET /credits`,
  `GET|POST|DELETE /character`, all behind `accountTools` (`:564`): `501` without the account
  path, `403` unless `accountCaller` (`:537` — brief 019's rule, extracted unchanged), `401`
  without a login. Nothing of the request is read before that.
- `accountChoice` (`:385`): the body's `account: {model?, image?}` on `/generate`, `/batches`
  and `/quote` — unknown keys and wrong types are `400`; a non-`auto` model is checked against
  `modelList` (`:366`, 5-minute cache per login, `ServerOptions.modelListTtlMs`); `image:
  true` becomes `medias` built by the server from the media id it holds. With an `apiKey` the
  field is ignored.
- `/batches` by login → `submitTogether` (`:587`) → `submitBatch`; every other provider and
  the API key keep the serial loop.
- `forgetAccount` (`:356`): the model list and the media id are dropped on logout, on a new
  login, and when a check finds the login gone. An upload overtaken by a login change is
  `409`, and nothing is kept.
- `/health`, `/split`, `/split-lazy`, stitching and the provider list are unchanged.

**`apps/extension`**

- `popup.html` — rewritten as the launcher (`<body data-page="launcher">`).
- `app.html` (new, 189 lines) — the former popup markup, plus `#creditsNote` in the confirm
  step and a `#higgsfieldTools` block (model select, file input, remove button, switch).
- `popup.js` — one script for both pages: `startLauncher()` / `startApp()`; `openTab` is the
  single `chrome.tabs.create`; model/character loading on a logged-in look; credits after a
  plan; grabbing from the recorded source tab.
- `api.js` — pure logic for the above (`accountChoice` `:908` … `describeCharacter` `:1082`);
  `SETTINGS_FIELDS` gains `higgsfieldModel`, `useCharacter`.
- `manifest.json` — `options_ui: {page: "app.html#settings", open_in_tab: true}`. No new
  permission.

## Bugs found on the way (each red first, then green)

1. **A token echoed by the MCP server stayed in `Job.raw`** — after `submitBatch`, and, as it
   turned out, after brief 019's `submit()` and `poll()` too. Reproduced by the new test
   "a token the MCP server echoes back is not kept in Job.raw either…" (red: `noToken`
   failed), fixed by `scrub`. The server never sends `raw` to a caller, so this was latent,
   not an exposure seen in a response or a log.
2. **A clip the batch gave no job for was reported with the whole JSON answer as its error**
   — now the clip's own `error`, else the call's, else a sentence saying it may or may not
   have started.
3. **A regenerated scene sent the previous login's media id** after logout + login. Red in
   "重生 after the login changed…", fixed: a batch remembers which login made it.
4. **`accountModels` (extension) accepted a numeric model id** — now strings only.

## Existing assertions changed

All in `apps/extension/test/api.test.js`; none deleted, none loosened — each pins the new
behaviour as tightly as it pinned the old.

- The file's `POPUP_HTML` constant now reads `app.html` (renamed `APP_HTML`): every markup
  assertion that held the popup now holds the full page. The launcher has its own tests,
  including the same bans.
- The harness `openPopup` takes the document to load, a location hash, the active tab and a
  scripting stub; a non-string request body (a file) is kept as it is.
- Pins updated: `SETTINGS_FIELDS` (4 → 6 keys; test retitled); the `<select>` list
  (`resolution` → `higgsfieldModel`, `resolution`, with the static options pinned to `auto`
  alone); the confirm step's ids (+ `creditsNote`); the `<input>` list (+ `characterFile`,
  `useCharacter`, each pinned by type); the settings order (+ `higgsfieldTools`); the
  one-place-opens-a-tab pin (now `openTab`); three request-sequence pins that gain one
  `GET /auth/status` after a plan is shown (the credits look).

## Unverifiable here

- **Everything live**: the six tool shapes above; whether `models_explore` ids are what
  `generate_video` takes as `model`; what `estimate_video_cost` and `balance` really return
  (and that they are in the same unit); real batch timing and whether a batch call can take
  longer than the submit timeout; whether `generate_video_batch` accepts 12; the image upload
  (does the upload URL want a PUT, extra headers, a `Content-Length`? does `media_confirm`
  exist as a separate step?); whether `medias` with `role: "image"` is honoured by `auto`.
- **Real Chrome** (gate 3): that `options_ui.page` may carry a `#settings` fragment; that
  `chrome.scripting.executeScript` on the recorded `sourceTab` still works once the popup has
  closed (`activeTab` grants are per-gesture — if Chrome revokes it, 抓取 shows the
  `找不到要抓取的頁面` message and the remedy is a `host_permissions` decision for the owner);
  the layout of the 760 px page; that a file input works as expected on an extension page.
- **The quote's assumption**: one estimate per distinct clip length, multiplied — true only
  if a clip's cost does not depend on its prompt.
- That no image byte reaches disk is by construction (the body is read into memory and handed
  to the adapter); no test inspects the filesystem.

## Security

- The four routes use brief 019's rule unchanged; **brief 019's open question is still open
  and now covers more**: any installed extension that may reach `127.0.0.1`, and any local
  program, can — while a login is held — read the balance and the model list, upload an image
  (≤ 10 MB) to the account, and generate. No pairing secret was added (the brief excludes it).
- The token: bearer to the MCP endpoint only; not to the upload storage, not in `Job.raw`
  (new), not in any response or log line under a stand-in that echoes it.
- The signed upload URL and the media id never leave the server.
- `account` is the only new field a caller controls; it reaches the tool only as a
  whitelisted model id or as the server's own media id.

## Follow-ups

1. Correct `TOOL_ARGUMENTS` from `GET /mcp/tools` (owner, logged in) — before any live use.
2. One `jobs_wait` per group instead of per scene (20 calls per look today).
3. 「開啟完整介面」 always opens a new tab; it could focus one that is already open.
4. The launcher could show a running batch's progress.
5. After a server restart the character image is gone while the switch is still on in the
   browser: the settings turn it off on their next look, but a generation started before
   that gets the `沒有角色參考圖` error.
6. Brief 022: the LLM presets — not started, as instructed.
7. Closing the open security point (owner's call, out of this brief's scope): the account
   routes accept any `chrome-extension://` origin. Two ways to narrow it — give the manifest
   a fixed `key` so the extension id is stable and have the server accept that one origin
   only, or a per-install pairing secret. An automated security check on the final commit
   flagged the same line (`accountCaller`, `server.ts:537`).
8. The README "Pieces" section still says the extension and server are "planned" (older than
   this brief; left alone).

## DEAD ENDS

- Looking the tool schemas up on the web — declined by the permission mode; not retried.
- Storing the choice as `account…`-named settings — an existing pin forbids such keys.
- Putting the model select inside the `higgsfieldAccount` block — an existing pin allows no
  input or select there; it is a sibling block, `higgsfieldTools`.
- Passing model / image as extra arguments of `buildLoginGenerateBody` — its arity is pinned;
  they travel inside `fields`.
- Always using the batch tool by login — breaks the pinned brief-019 server test (see
  EXPECTED vs SAW 1).
- Redacting the token only where an error text is built — the tool's answer is also kept in
  `Job.raw`; it is cleaned where it is read instead.

## Files touched

Modified: `README.md`, `docs/decisions.md`, `apps/extension/{api.js, manifest.json,
popup.html, popup.js, test/api.test.js}`, `apps/server/src/server.ts`,
`packages/providers/src/{higgsfield-mcp.ts, index.ts}`,
`packages/providers/test/higgsfield-mcp.test.ts`.
New: `apps/extension/app.html`, `apps/server/test/app-tools.test.ts`, this report.
Not touched: everything else — including `apps/server/src/mcp.ts` (allowed, not needed) and
the untracked dev scripts in the repo root. Outside the repo: one scratch file in `/tmp` (a
copy of the old extension test, to diff against), deleted afterwards.

## Commands run

- `node --test packages/providers` · `node --test packages/providers apps/server` ·
  `node --test apps/extension` · `node --test packages/providers/test/higgsfield-mcp.test.ts`
  (also with `--test-name-pattern`) · `node --test apps/server/test/app-tools.test.ts` — many
  times while building.
- The gate, last run: `node --test packages/providers apps/server apps/extension` →
  `tests 450, pass 450, fail 0, skipped 0`.
- Read-only: `git status`, `git diff`, `git show HEAD:…`, `git log`, `grep`, `sed -n`, `wc`,
  `diff`.
- Edits by the editor tools and by short `python3` text-replacement scripts on the files
  listed above.
- `git add` / `git commit` for the commits below. No `git push`.

## Commits

Local, on `main`, authored Bo Lin, not pushed (the hashes are in `git log`):

1. `providers: higgsfield-mcp batch submit, model list, credits and image upload`
2. `server: the login's tools - models, quote, credits, character image, batch by login`
3. `extension: full-page app, popup launcher, Higgsfield model, credits and character image`
4. `docs: brief 020 report - README, decisions and run report`
