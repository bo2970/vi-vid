# Brief 004 — minimal Chrome extension (MV3) for ViVid

## Context
- `apps/server` (brief 003, commit b78f663): local generation API — `POST /generate`
  `{provider, apiKey, request}`, `GET /jobs/{id}`, `GET /jobs/{id}/video`, `GET /health`,
  `GET /` (test page). CORS `*`. Default `http://127.0.0.1:8787`.
- `packages/providers` — fal + pika adapters behind the `VideoProvider` contract. Do not touch.
- This milestone: a minimal Chrome extension so the user can, on any page: open the popup →
  paste their own API key (BYOK, stored locally) → grab the page's text (or type a prompt) →
  generate → watch the video right in the popup.

## Deliverable: `apps/extension` — plain `.js` (Chrome runs no TypeScript; add NO build tooling)

### Files
- `manifest.json` — MV3: name "ViVid", version "0.0.1", `action.default_popup`,
  permissions: `storage`, `activeTab`, `scripting`; host_permissions: `http://127.0.0.1/*`,
  `http://localhost/*`. No content scripts, no icons.
- `popup.html` — the UI (inline CSS fine; `<script type="module" src="popup.js">`).
- `popup.js` — DOM/chrome.* wiring only (module).
- `api.js` — pure, testable logic, NO DOM and NO chrome.*: `buildGenerateBody(provider, apiKey, fields)`
  (maps + validates: known provider, non-empty key/model/prompt; omits empty duration/resolution),
  `generate(baseUrl, body, fetchImpl)` → `{id,...}`, `pollUntilDone(baseUrl, id, fetchImpl, {intervalMs, timeoutMs, onUpdate})`
  → final job (tolerate up to 5 consecutive poll errors; keep polling up to 10 extra times after
  success for a late-settled cost), `videoUrl(baseUrl, id)`. Dependency-free ES module.
- `grab.js` — exported pure `pickText(selection, articleText, bodyText)`: selection first, else
  article, else body; collapse whitespace; truncate to 2000 chars. Plus the DOM wrapper function
  to inject (`() => pickText-ish reading document`) — keep the injectable function self-contained
  (it is serialized by chrome.scripting).
- `test/api.test.js`, `test/grab.test.js` — node --test, hermetic (fake fetch / pure funcs). No browser APIs.
- root `package.json` — test script → `node --test packages/providers apps/server apps/extension`
- Docs sync: `README.md` + `CLAUDE.md` — update the test command; README gains short
  `apps/server` and `apps/extension` sections (load-unpacked steps; note that a server hosted
  somewhere other than localhost needs that origin added to `host_permissions`).

### Popup UI (functional, not pretty — same spirit as the test page)
- Server URL input (default `http://127.0.0.1:8787`), persisted (`chrome.storage.local` key `serverUrl`); a small "檢查連線" button → `GET {serverUrl}/health` → show result.
- Provider select (fal|pika), default **pika**.
- API key input (type=password), persisted (`chrome.storage.local` key `apiKey`), with the note "存在本機瀏覽器，只會送到你設定的 server".
- Model input + datalist (same suggestions as the test page; switching provider swaps the default).
- Duration number (default 3), Resolution select (480p default / 720p / 1080p).
- Prompt textarea + button "抓取頁面文字" → `chrome.scripting.executeScript` on the active tab → replace textarea content with the grabbed text.
- Generate button → `POST /generate` → poll every 3 s (status line with elapsed seconds) → on
  success: `<video controls src="{serverUrl}/jobs/{id}/video">` + cost line + a download link.
  Errors inline, red; button disabled while running.

### Tests (hermetic; ≈12–14 cases)
`api.test.js`: buildGenerateBody maps fields + omits empties + rejects missing key/model/prompt;
generate() hits the right URL with JSON headers and returns the id; pollUntilDone succeeds /
fails / times out (fake fetch sequences); poll-error tolerance; videoUrl composition.
`grab.test.js`: pickText prefers selection, falls back article→body, collapses whitespace,
truncates at 2000.

### Verification (run yourself)
- `node --test packages/providers apps/server apps/extension` — all green.
- `node -e "console.log(JSON.parse(require('fs').readFileSync('apps/extension/manifest.json')).manifest_version)"` → 3.
- Do NOT call live providers and do NOT try to drive a browser (the orchestrator loads the
  extension in Chrome).

### Commit
One commit on `main`: `extension: minimal MV3 popup (BYOK, grab page text, generate)`.
Author `Bo Lin <bo@nissology.ai>`. Do not push. Leave the untracked `*-smoke.ts` files alone.

## Out of scope
Scene splitting, narration/stitching, Chrome Web Store publishing, icons/options page,
multi-scene UI, anything beyond one prompt → one clip.
