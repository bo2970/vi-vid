# Brief 020 — full-page app + Higgsfield tool controls (model, batch, credits, character image)

## Owner decision

「一次做完吧」 — combine the previously proposed 020 (full-page shell) and 021 (Higgsfield tool
controls) into one milestone. The LLM-dependent preset workflows (`/character-sheet`,
`/video-montage`, `/short-drama`) stay deferred to 022 — they return natural-language
instructions that need an agent to interpret, which conflicts with the keyless lazy path.

## Frozen decisions — UI shell

- **Popup becomes a launcher**: connection + login status, 「開啟完整介面」, and ⚙. The ⚙ button
  opens the full page with the settings view active (use `chrome.tabs.create` with
  `chrome.runtime.getURL("app.html#settings")`; also declare `options_ui` in the manifest with
  `open_in_tab:true` so Chrome's own options entry lands on the same page).
- **Full page `app.html`** holds the two main cards AND the settings view. Reuse the existing
  DOM ids and `popup.js` rather than duplicating logic; `app.html#settings` selects the settings
  view on load. Long generations keep polling in the tab even if the popup is closed.
- The popup does not own long-running generation any more; it can show status and deep links.
  Keep all existing message strings and the Higgsfield-only rule (no pika/fal/comfy UI).

## Frozen decisions — Higgsfield tools (verified live tool list, see brief 019)

- **Model selector**: `POST /quote`-independent call to MCP `models_explore`
  `{action:"list",type:"video"}`; show id + purpose in a dropdown, default `auto`. The selected
  id is sent to `generate_video` instead of the hardcoded `auto`. Server must validate the id
  against a per-session cached `models_explore` list (5-minute TTL) before use; unknown → clear
  error, never arbitrary `providerOptions` passthrough (brief 019's injection fix stays).
- **Batch generation**: add an optional `submitBatch(requests)` to `higgsfield-mcp`; when the
  OAuth session is active, `/batches` submits up to 12 clips in one `generate_video_batch` call
  and uses `jobs_wait` results by `index` to map each scene to its `Job`. Non-batch providers and
  the API-key fallback keep the existing serial path. A batch beyond 12 scenes splits into
  groups of <=12. No scene may be silently dropped.
- **Credits before generation**: confirm view calls `POST /quote {scenes}` → MCP
  `estimate_video_cost` (credits, never invented USD) and `GET /credits` → `balance`; show
  「預計 X credits／剩餘 Y」plus the existing 「費用以 Higgsfield 帳單為準」. A quote submits no
  job. If balance is below the quote, warn but let the owner proceed (no auto-purchase).
- **Character reference image (optional)**: in settings, upload one image (image/* only, <=10 MB)
  → server calls MCP `media_upload`, PUTs the bytes to the returned upload URL, then
  `media_confirm` → stores the resulting `media_id` for the session. Every generation with the
  image enabled sends `params.medias:[{value:media_id,role:"image"}]` — the tool contract forbids
  raw URLs. Store no image bytes on disk; clear on logout.
- **Security**: only the extension origin or the server's own page may call the new routes
  (extend brief 019's origin guard). Token still never appears in logs/errors; no pairing secret
  in this brief (owner deferred the productization decision).
- No live MCP call by the coding agent, no key, no spend; no new Node/server dependency;
  no `package.json` change. `types.ts`, `/health`, `/split`, `/split-lazy`, pika/fal/comfy and
  the API-key provider stay unchanged.

## Contract

- **goal**: the owner works in a full tab with one settings-first entry point; model, batch,
  credits and a character reference are selectable without leaving the Higgsfield-only flow.
- **inputs**: repo `~/vivid` `main` (v13 at `bb530b1`, 414 tests green), this brief, brief 019's
  live tool facts.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 414; no adapter
     test deleted, no assertion weakened, no `package.json` change.
  2. Tests: `app.html#settings` selects settings; popup launcher buttons call the right URLs;
     `models_explore` list + id whitelist (unknown id refused); `submitBatch` groups of <=12 with
     index mapping and no dropped scene; quote/balance parse credits and submit no job; image
     upload rejects non-image / >10 MB, uses media_id not a URL, clears on logout; new routes
     refuse foreign origins; token absent from logs/errors.
  3. Browser/orchestrator: full page loads and the settings view opens from ⚙; popup launcher
     works; no pika/fal/comfy fields.
  4. README + decisions + report with EXPECTED vs SAW, unverifiable fields and follow-ups.
  5. No live call by the coding agent; no new dependency.

## Exits

- Same failure twice with the same output → stop and report EXPECTED vs SAW.
- Hard cap: 3 fix attempts per gate. Never lower a gate to get green.
- Before a bug fix, add a failing test on current code, then fix and show green.

## Scope control

- **No independent reviewer round, no mutation testing** — the owner asked to control token burn.
- This is a big brief: if a subsection cannot meet its gate, stop and report rather than lowering
  it. Adjacent problems go in the report. Do not implement preset workflows (022).

## Report additions

EXPECTED vs SAW; DEAD ENDS; files/commands; unverifiable (live credits, real batch timing, image
upload to Higgsfield); contradictions in this brief.

## Acceptance gates (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- No push — orchestrator pushes after review; commit locally on `main` only after gates green.
- Files you may touch: `apps/extension/{manifest.json,app.html,popup.html,popup.js,api.js}`,
  new `apps/extension/test/app.test.js` if needed, `apps/extension/test/api.test.js`,
  `packages/providers/src/{higgsfield-mcp.ts,index.ts}`,
  `packages/providers/test/higgsfield-mcp.test.ts`, `apps/server/src/{server.ts,mcp.ts}`,
  new `apps/server/test/app-tools.test.ts` if needed, `README.md`, `docs/decisions.md`,
  `docs/briefs/020-full-page-tools.md` (report: `docs/briefs/020-full-page-tools-report.md`).
- Leave briefs 012–019, `docs/research/`, `scripts/`, the Pages branch, the kit and untracked
  dev scripts alone.
