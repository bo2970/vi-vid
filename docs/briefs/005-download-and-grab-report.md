# Brief 005 run report — direct download + smarter grab

**Status: DONE + live-verified.** Claude Code (fable 5.2) implemented
`docs/briefs/005-download-and-grab.md`; commit `3dcc647`. Hermetic suite: **95/95**
(87 + 8 new).

## What shipped
- `apps/server/src/server.ts` — `GET /jobs/{id}/video?download=1` returns the same bytes
  with `Content-Disposition: attachment; filename="vivid-{id}.mp4"`; the plain route is
  unchanged; the router now passes the query through.
- `apps/extension/popup.js` — 下載影片 link href → `videoUrl(base, id) + "?download=1"`
  (`target="_blank"` kept).
- `apps/server/src/testpage.ts` — 下載 link next to the video (plus one CSS rule).
- `apps/extension/grab.js` — new priority: selection → longest `<article>` → best
  container → body. New pure `pickContainer(candidates)`: candidates under 200 chars
  ignored; score = `text.length − 10 × linkText.length`; nothing scoring > 0 → `""`;
  near-ties (within 20%) prefer the smaller text. `grabPageText` stays self-contained;
  `pickText` now takes `(selection, articleText, containerText, bodyText)` (test-only
  signature change, tests updated).
- `README.md` — download line + corrected grab-order sentence.

## Verification (orchestrator)
- `node --test packages/providers apps/server apps/extension` → **95/95**.
- Diff scope clean: 7 files, nothing outside the brief.
- **Live download check** (real pika job `31ee6f5f-…`): plain `/video` → 200, no
  Content-Disposition; `?download=1` → 200,
  `attachment; filename="vivid-31ee6f5f-…mp4"`; **identical bytes** (sha 101ea65ace0bc5c1,
  515,788 B).
- **Live grab check** (Playwright, real sites, the shipped `grab.js`): UU看書 chapter —
  now starts directly with the chapter text (nav junk gone; previously ~90 chars of
  選單 text first). Penana — article step untouched; this run hit a Cloudflare bot wall
  in the automated browser (the earlier clean result stands).
- Kit v2 rebuilt and re-tested from the kit layout (95/95); `vivvid-test-kit-v2.zip`;
  kit README updated (v2 notes + download step).

## Notes
- The Wikisource target in the grab test is an empty page (bad test URL, not a grab
  failure); no action needed.
