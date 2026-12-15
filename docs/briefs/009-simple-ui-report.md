# Brief 009 run report — simple three-function UI + optional translation

**Status: code DONE and committed locally on `main` (not pushed). Gates 1–5 green.
Gate 6 (live `/translate` smoke) is RED: the only LLM key available, `OPENROUTER_API_KEY` in
`.env`, is expired — see EXPECTED vs SAW.**

Tests **200/200** (162 before; +18 server, +20 extension). Zero new dependencies, no package or
manifest change, no secret in any tracked file (the three `.env` values were searched for in
every tracked file: 0 hits).

## What shipped

- **Server** (`llm.ts`, `server.ts`)
  - The chat call is factored out of `splitScenes` into one shared helper (`chatCompletion`:
    fetch, timeout incl. body read, `redirect: "manual"`, key masking, upstream-message
    shortening). The 19 existing llm tests pass unchanged.
  - `POST /translate {text, llm, targetLang}` → `{text, costUsd?}`. One segment per call,
    1–3000 characters (else 400); `targetLang` ∈ `zh-TW | zh-CN | en | ja` (else 400, checked
    with `Object.hasOwn`, so `constructor` etc. are refused); `llm` validated by the same code
    as `/split` (`isApiBaseUrl` included). `finish_reason: "length"` → 502; refusal
    (`message.refusal`) or `finish_reason: "content_filter"` → 422; HTTP error / redirect /
    timeout / empty reply / not-a-completion → 502. Keys masked in every error; nothing
    logged but `POST /translate <status> <ms>`.
  - `/translate` is in the POST path list; the 1 MiB body cap applies (tested → 413).
  - `ServerOptions.llmTimeoutMs` (additive, default unchanged at 120 s) so the timeout is
    testable through the HTTP route.
- **Extension**
  - `grab.js`: paragraph breaks survive, in the pure rule and in the injected copy — a line
    break stays one, a blank line stays one blank line, other whitespace runs collapse to one
    space. **Red → green**: the new assertions were written first and failed on the old code
    (5 of 15 grab tests red), then the rule was changed.
  - `api.js`: `segmentText`, `translateText`, `translateSegments` (3 at a time, per-segment
    result, retry of chosen segments, old-server short-circuit), `translationProgress`,
    `joinTranslation`, `looksTooShort`, `maskKey`, `remoteHost`, `clipText`, `getJob`, and
    the persisted-field lists (`LEGACY_FIELDS`, `SETTINGS_FIELDS`, `DRAFT_FIELDS`,
    `PERSISTED`). Errors from the server now carry `.status`.
  - `popup.html` / `popup.js`: three cards (① 抓出文本 ② 翻譯（可選） ③ 製作影片) + a gear
    that swaps in the settings view inside the same document. All frozen decisions are
    implemented as written; the details that needed a call are under "Ambiguities".
- **Docs**: README (server route + rewritten extension section), `docs/decisions.md` (two
  entries dated 2026-12-15), this report.

## Gates

| # | Gate | Result |
|---|------|--------|
| 1 | `node --test packages/providers apps/server apps/extension` green, ≥ 162, no new deps, no secrets | **green — 200 pass, 0 fail, 0 skipped** |
| 2 | `/translate` tests | **green** — success; `length` → 502; refusal + `content_filter` → 422; HTTP 401/402/429 with the key masked; timeout (function level and through the route); 307 not followed (real loopback upstream, real fetch, redirect target never requested); 400 for text length / bad `targetLang` / bad `llm`; foreign Origin → 403 with the LLM never called; preflight for `/translate` → 204 + CORS and the POST after it routed |
| 3 | Segmentation tests | **green** — concatenation == original; no segment over the limit; no surrogate pair split (fixed cases + 300 seeded random texts of emoji/CJK/whitespace at limits 2–41); paragraph boundary preferred, then line, sentence, whitespace |
| 4 | Persistence test | **green** — the six legacy names are in `PERSISTED`; every persisted key is the id of exactly one element of `popup.html`; `popup.js` uses that list and only `chrome.storage.local` |
| 5 | Browser verification | **green in headless Chromium, 55/55 checks** (see below) — still worth the orchestrator's own pass in a real popup |
| 6 | One live `/translate` smoke, ≤ 300 chars, real key, cost + refusal count | **RED — key expired** |

Also static: a test fails if `popup.js` or `popup.html` ever contains `innerHTML`,
`outerHTML`, `insertAdjacentHTML` or `document.write`.

## EXPECTED vs SAW (gate 6)

- **EXPECTED**: `POST /translate` with one 234-character English segment, `targetLang:
  "zh-TW"`, `deepseek/deepseek-chat` via `https://openrouter.ai/api/v1` → `200 {text, costUsd}`;
  record cost and refusal count.
- **SAW**: `502 {"error":"LLM request failed: HTTP 401 (API key expired.)"}` after 0.3 s.
  Upstream answered HTTP 401 `API key expired.` Cost $0, nothing generated. The key appeared
  in neither the response nor the log line (`POST /translate 502 276ms`).
- **Tried**: one call, with `OPENROUTER_API_KEY` from `.env` (file dated Dec 2). The shell
  environment has no other `OPENROUTER_API_KEY`. Not retried: the same key gives the same
  answer. No other key was looked for.
- **What this did prove live**: the route reaches OpenRouter through the real `fetch`, a
  401 becomes a 502 with the upstream's own message, and the key is not echoed.
- **To close the gate** (needs a working key in `.env`):

      node apps/server/src/main.ts &
      set -a; . ./.env; set +a
      curl -s http://127.0.0.1:8787/translate -H 'Content-Type: application/json' -d "{
        \"text\": \"The rain had not stopped for three days. Mara pulled her red scarf tighter and stepped onto the old stone bridge, lantern in hand.\",
        \"llm\": {\"apiKey\": \"$OPENROUTER_API_KEY\", \"baseUrl\": \"https://openrouter.ai/api/v1\", \"model\": \"deepseek/deepseek-chat\"},
        \"targetLang\": \"zh-TW\"}"

  Green = `200` with a Traditional-Chinese `text`. Record `costUsd` from the answer (if it
  is absent, OpenRouter did not send `usage.cost` — see "Unverifiable") and count a `422` as
  one refusal.

## Browser verification (gate 5)

Run by me, not only described: `popup.html` loaded as a page of the real unpacked extension
(`chrome-extension://…/popup.html`, real `chrome.storage.local`, real extension Origin) in
headless Chrome for Testing, driven over CDP, against the real server code with the mock video
provider (clips are a real 1-second mp4, so the real ffmpeg stitches them) and a local fake
LLM. Nothing was spent. The script and 12 screenshots are outside the repo, in
`/tmp/vivid-009-verify.xOhd/` (`node verify.mjs`); `/tmp` is not durable.

55/55 passed. What they cover, against the brief's list:

- **3 cards + gear**: exactly three cards titled 抓出文本 / 翻譯（可選） / 製作影片; the only
  inputs visible in the main view are the text, the target language and the 快速單支 switch.
- **Only a pika key → a single clip**: 快速單支 on, video key only → one `POST /generate`,
  the clip plays (real video data), cost shown, zero LLM calls.
- **Missing key opens settings**: 整章 or 翻譯 without the LLM key → settings open with focus
  on `llmApiKey` and a red line saying why; 快速單支 without the video key → focus on
  `apiKey`. No bare error is left in the main view and no request is made.
- **Settings/draft survive reopen**: all 11 settings, the text, 補充說明 and 快速單支 come
  back; so do the finished single clip, the translation, the scene plan, and a batch that was
  still generating when the popup closed (it resumes, stitches and reaches 下載影片).
- **Translate n/m + retry**: status goes `0/5 → … → 4/5`; the segment the fake LLM answered
  with 429 is listed as `第 3 段失敗：…` with 重試 and marked `【第 3 段尚未翻譯】` in the text;
  重試 costs one more call and ends at `5/5`; paragraph breaks and order are intact; every
  call ≤ 3000 characters with the caller's key.
- **Full chapter → download**: plan → `3 段・預估 ≈$0.09` + 開始生成 with the editor collapsed
  and no `POST /batches` before the click; delete a scene → `2 段・預估 ≈$0.06`; batch →
  stitch → the download link serves an mp4 attachment; 片段 and 重生 per scene; 重生
  re-stitches.
- **No ffmpeg**: stitch error shown, the plan opens, 片段 links work.
- **Old server**: a server that answers `/translate` with 404 → every segment reads
  「請更新 server：這個 server 還沒有翻譯功能（/translate）」. (That the remaining segments are
  not sent once the first 404 is in is covered by a unit test, not by this run.)
- **Server bars**: unreachable server → red bar (also by itself on open), its button opens
  settings on the URL; a non-local URL → `Server：vivid.example.com:8443 — 你的 API key
  會送到這台主機`.
- **Keys**: `已儲存 ••••1234` + 清除; 清除 empties the field and the storage entry.
- **Grab**: 抓取全章 through the real `chrome.scripting.executeScript` on a real page with
  `<p>` and `<br>` gives 13 paragraphs separated by blank lines, `<br>` as line breaks, no
  navigation or footer.
- Text from the LLM containing `<img onerror>` / `<b>` shows as text; no element is created.

Steps for the orchestrator's own pass in a real popup (what my run could not reach):

1. Load `apps/extension` unpacked over the existing folder; open the popup on a novel page.
   Expect the old server URL / keys / LLM settings to still be there (same six key names).
2. 抓取全章 on a real site (exercises `activeTab`, which my run replaced with a host
   permission on `127.0.0.1`).
3. With a working LLM key: 翻譯 a chapter, watch `n/m`, 複製譯文 and paste somewhere.
4. 快速單支 with the pika key only (≈ $0.03) if the owner wants a live clip; the chapter path
   spends `N × $0.03` only after 開始生成.

## Ambiguities and contradictions in the brief (and how each was resolved)

1. **"Add `/translate` to the hardcoded preflight POST path list (otherwise CORS blocks the
   extension)"** — the server answers `OPTIONS` with 204 for every path before it looks at
   that list; the list decides routing and allowed methods. Without the entry the POST would
   be a 404, not a CORS failure. The entry is added and tested either way.
2. **Status for a refusal** — the brief says "error" without a status. I used **422** (the
   model's answer to this text; retrying is unlikely to help) and kept 502 for failed calls.
3. **Response shape** — the brief says `→ { text }`. I return `{ text, costUsd? }`: `costUsd`
   only when the LLM API sends `usage.cost`, following the repo's "surface reported cost as
   `costUsd`" convention. Additive; say so if it should go.
4. **Segment size** — the brief fixes the server limit (3000) but not the client's. The popup
   cuts at **2000** to leave the reply headroom, and sends **3 segments at a time**. Neither
   number is validated against a real model (gate 6 is red).
5. **"Never rename an existing id" vs. one shared text** — the six storage-key ids are
   untouched. Of the two old text boxes, `mainText` is the shared one; `fullText`, `fullCount`,
   `split`, `form`, `generate`, `llmSettings` no longer exist (none was a storage key).
6. **"Keep 抓取頁面文字 and 抓取全章 behaviour" vs. "preserve paragraph breaks"** — both
   buttons and both limits (2000 / 50 000) are kept; the text they return changes by design.
   Four existing assertions in `grab.test.js` encoded the flattening and were rewritten to
   the new rule. No assertion was removed or weakened elsewhere.
7. **"Draft"** is not defined. Persisted: the text, 補充說明, 快速單支, the translation, the
   scene plan, and the ids needed to pick a running batch / single clip up again. The
   discussion log suggested `chrome.storage.session`; the brief says `chrome.storage.local`
   is the only client-side store, so everything is in `local` (keys never in the drafts).
8. **Target language twice** — ② has the dropdown, settings has the default. The dropdown
   starts at the default each time the popup opens (or at the language of a restored
   translation) and follows the default when that is changed; changing the dropdown does not
   change the default.
9. **快速單支 and a long text** — the shared text can now be 50 000 characters; a single
   clip uses its first 2000 (what 抓取頁面文字 used to put in 本文). The card says so.
10. **Which key each path checks** — 整章 asks for the LLM key when the plan is made and for
    the video key at 開始生成, each when first needed, rather than both up front.
11. **Gate 6 does not say where the real key comes from**; `.env.example` does not list
    `OPENROUTER_API_KEY` (not in my file list, so not changed).
12. **`looksTooShort`** is from the discussion log, not the brief: a "translation" under 15 %
    of a ≥ 200-character source is flagged (still shown, with 重試) rather than failed.
13. **Not touched because outside the file list**: `manifest.json` (version still `0.0.1`),
    `testpage.ts` (the server's test page has no translate form), `.env.example`.

## DEAD ENDS

- `Element.getClientRects()` to decide "visible" in the browser checks — reports content of a
  closed `<details>` as visible; replaced with `checkVisibility()` (a flaw of the check, not
  of the popup).
- Relying on the UA `[hidden]` rule — author `display: flex` on `.row` / `.bar` beats it, so
  hidden bars would have shown; the stylesheet now has `[hidden] { display: none !important }`.
- Restoring a stitched video with a per-popup cut counter for cache-busting — a reopened
  popup restarts the counter and could show an earlier cut; uses a timestamp query instead.

## Files touched

`apps/server/src/llm.ts`, `apps/server/src/server.ts`, `apps/server/test/llm.test.ts`,
`apps/server/test/server.test.ts`, `apps/extension/grab.js`, `apps/extension/api.js`,
`apps/extension/popup.html`, `apps/extension/popup.js`, `apps/extension/test/grab.test.js`,
`apps/extension/test/api.test.js`, `README.md`, `docs/decisions.md`,
`docs/briefs/009-simple-ui-report.md`. Nothing else; the untracked dev scripts are untouched.

Outside the repo: `/tmp/vivid-009-verify.xOhd/` (verification script, live-smoke script, a
1-second test clip, screenshots) and a throwaway Chromium profile under the system temp dir.

## Commands run

- `node --test packages/providers apps/server apps/extension` — baseline 162/162, final 200/200
  (and per-directory / per-file runs in between).
- `node --test apps/extension/test/grab.test.js` — the red run (10 pass / 5 fail) before the
  grab change, green after.
- `node --check apps/extension/popup.js`.
- `ffmpeg -f lavfi -i color=… clip.mp4` (the test clip, in `/tmp`).
- `node verify.mjs` (headless Chromium, three runs: 20/27 with wrong expectations of the
  script itself, then 55/55 twice).
- `node live-translate.mjs` — the one live call (401, $0).
- Read-only: `git status|log|diff|ls-files|config user.*`, `ls`, `grep`, a scan of tracked
  files for the `.env` values (values never printed), `command -v tsc`.
- `git add` / `git commit` on `main`. No push.

## Unverifiable here

- **Anything live about translation**: quality, real cost, whether OpenRouter sends
  `usage.cost` (if not, `costUsd` is simply absent and the popup shows no cost), how often
  `deepseek-chat` refuses or hits its output limit at 2000-character segments, behaviour
  under rate limits with 3 parallel calls.
- **Type checking**: `tsc` is not installed and the repo has no build step; the tests run
  through type stripping, which does not check types.
- **The popup as an action popup**: my run loaded the same document as a tab. Not exercised:
  Chrome's popup size limits with the longer page, closing-on-blur in real use, the
  clipboard in a real popup, `activeTab` on an arbitrary site, Arc / Brave.
- **Live video** — not run, as instructed.
- The kit rebuild and the suite from the kit layout (orchestrator).
