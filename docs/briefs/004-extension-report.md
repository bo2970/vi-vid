# Brief 004 run report — Chrome extension (MV3)

**Status: DONE + browser-verified.** Claude Code (fable 5.2, 16 turns, 0 denials) built
`apps/extension` per `docs/briefs/004-extension.md`; commit `05ab460`.

## What shipped
- `manifest.json` — MV3, permissions `storage`/`activeTab`/`scripting`, host_permissions
  `http://127.0.0.1/*` + `http://localhost/*`.
- `popup.html` / `popup.js` — server URL + API key persisted in `chrome.storage.local`;
  檢查連線 (health); provider select (default pika) with per-provider model datalist;
  抓取頁面文字 via `chrome.scripting.executeScript`; Generate → 3 s polling with a live
  elapsed-seconds status line → video + download link + cost; inline errors; button
  disabled while running.
- `api.js` — `buildGenerateBody`, `generate`, `pollUntilDone` (5 consecutive poll errors
  tolerated; extra cost polls after success), `videoUrl`, `health`, `MODELS`. No DOM,
  no `chrome.*`.
- `grab.js` — `pickText` (pure) + self-contained `grabPageText` (selection → longest
  `<article>` → body; whitespace collapsed; 2000-char surrogate-safe truncation).
- Tests: 21 new (16 `api.test.js` + 5 `grab.test.js`). Docs: root `package.json` test
  script, README sections, CLAUDE.md test line.

## Verification (orchestrator)
- `node --test packages/providers apps/server apps/extension` → **87/87 pass** (66 + 21).
- Diff scope clean: 10 files (extension + docs/script), nothing else touched.
- **Browser verification** (Playwright, Chrome for Testing, unpacked load at
  `apps/extension`): extension loads; popup renders with correct defaults (pika /
  `pika/pika-h3-flex/text-to-video` / 3 s / 480p / `http://127.0.0.1:8787`); 檢查連線 →
  「連線正常（providers: fal, pika）」; dummy-key generate → inline provider error rendered
  (full popup → server → adapter → pika 401 path); clean-reload screenshot taken.
- **Test-kit smoke**: staged kit (README + apps + packages) passes 87/87 from the kit
  layout; zip 47,851 B / 35 files; junk check clean (no `.env`, no `*-smoke.ts`, no `.git`).

## Judgement calls (reviewed, accepted)
- Poll-error tolerance read literally: 5 tolerated, the 6th rejects (server test page
  gives up on the 5th — cosmetic difference).
- `pollUntilDone` resolves to failed jobs instead of throwing; errors during the extra
  cost polls never turn a success into an error.
- `grabPageText` picks the longest `<article>` (listing pages and comment threads reuse
  the tag).
- Download link uses `target="_blank"`: the server is a different origin, so Chrome may
  open the clip instead of saving it; a new tab keeps the popup (and player) alive.
- `new Function` in `grab.test.js`: evaluates only `grabPageText`'s own source, to prove
  it survives `chrome.scripting` serialization — justified, kept.

## Left as is (noted, not blocking)
- A generation in progress is lost if the popup closes (no background worker — out of
  scope for this milestone).
- `CLAUDE.md` Layout + README "Pieces" still say the apps are "not created yet" — fold
  into the next brief's docs sync.
- fal live path still blocked on fal balance (pika verified live end-to-end).
