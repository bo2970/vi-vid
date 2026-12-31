# Brief 030 — one-click render ends with one stitched MP4

## Owner question and decision

Owner asked 「分開生成後沒有合併嗎？」. v23 generates up to 12 clips and shows them one by one.
The server already has `stitchClips()` + `FfmpegMissingError` in `apps/server/src/stitch.ts` and
`POST /batches/{id}/stitch` for the dormant batch flow, but the one-click render never uses it.

Decision (fewest buttons, no new primary control): after a one-click render finishes, the panel
**automatically asks the server to stitch the succeeded clips, in episode order, into one MP4** and
shows that single player + download first. The per-clip list stays available but secondary
(collapsed, or under the existing 進階 — pick whichever needs less new markup). A failed stitch
(ffmpeg missing, a clip URL expired, a download refused) is an honest message; the clips stay
playable/downloadable individually. Never show a merged link that does not exist.

## Required behaviour

- New account-only route, e.g. `POST /studio/render/stitch {projectId, breakdownId}`:
  - refuse unless the project has a finished render of that breakdown and at least two succeeded
    clips (a single clip can be downloaded directly, but stitching one is harmless if simpler);
  - download each succeeded clip in episode/index order, using the existing plain-https URL checks
    and no token in the request or the answer;
  - reuse `stitchClips()` and the existing temp-dir/ffmpeg runner from `stitch.ts`; keep the bytes
    in memory on the project record, keyed by render breakdownId;
  - answer `{ status:"done", videoUrl:"/studio/render/video?project=<id>&breakdown=<id>", bytes }`
    or a clear `{ error }` with 409/502; never an unverified CDN URL as the merged result.
- `GET /studio/render/video?project=...&breakdown=...` streams the stitched MP4 from memory with
  `video/mp4` and a download filename. No token, no public write, account-only like the other
  /studio routes. A stale stitch is discarded when a new render starts.
- Panel: after `GET /studio/render` reports done, call the stitch route once per render (guard with
  the same press/run counter), show 「正在合併…」 then a single player + 「下載合併影片」. The
  existing per-clip rows remain but are visually secondary. If stitching fails, say why in the
  one-click status and keep the per-clip links.
- ffmpeg may be absent on the owner's other computer; treat `FfmpegMissingError` as a normal,
  explained outcome, not a crash. The README/START-HERE equivalent in the report must say that
  stitching needs `ffmpeg` on PATH. No new Node dependency; do not bundle ffmpeg.

## Contract

- Repo `~/vivid` `main`, HEAD `8117b55`. Work on `main`, no branches, no history rewrite,
  **no push**. Commit author `Bo Lin <bo@nissology.ai>`. No new Node dependency; provider
  contract unchanged; no live MCP call, no credential in tests or chat.
- Touch only: `apps/server/src/server.ts` + `apps/server/test/studio.test.ts`,
  `apps/extension/{api.js,popup.js,app.html}` + `apps/extension/test/api.test.js`,
  `README.md`, `docs/decisions.md`, `docs/briefs/030-stitched-render.md` and `-report.md`.
  Reuse `apps/server/src/stitch.ts`; do not alter it unless a real bug blocks you (say so in the
  report if you do).
- Keep every existing one-click, loaded-project, picker, apply and render behaviour. No extra
  primary button. Do not reintroduce the old batch UI.

## Done when

1. `node --test packages/providers apps/server apps/extension` green, count >= 597; no test
   deleted, no assertion weakened without being listed in the report.
2. Hermetic tests prove: stitch order follows episode order; only succeeded clips are downloaded;
   a refused clip/URL or FfmpegMissingError leaves individual clips and reports why; a second
   stitch does not spend or regenerate; a new render invalidates the old stitch; the video route
   streams bytes with video/mp4 and refuses an unknown project; no token ever appears.
3. Real-Chrome stub smoke (reuse `~/.hermes/cache/scratch/verify-loaded-project-029.py`) shows the
   merged player/download after a successful one-click, and the fallback when the stitch stub
   returns an error. Record EXPECTED vs SAW in the report.
4. README + decisions + report, including the ffmpeg-on-PATH requirement and what stays unverified
   against a live account.

## Exits

Same failure twice with the same output -> stop and report EXPECTED vs SAW; max 3 fix attempts;
no lowered gate. If a real stitch cannot be produced from the returned clip URLs, that is a
blocked report with the observed error, not permission to show a fake download.

## Acceptance gate (verbatim)

    node --test packages/providers apps/server apps/extension
