# Brief 030 report — a one-click render ends with one stitched MP4

## Result

**Not blocked. Code, tests, the real-Chrome stub smoke and the docs are done; gates 1–4 are
green.** After 「一鍵產出影片」 has made its clips, the panel asks the server — on its own, no new
button — to join the ones that succeeded, in episode order, into one MP4. It says 「正在合併…」,
then shows one player and 「下載合併影片」 first, with the clips' own rows folded under it as
「個別影片（N 支）」. When the film cannot be made, the line under the finished press says why and
the clips stay as they were, each with its player and link.

**Stitching needs `ffmpeg` on the `PATH` of the machine the server runs on** (`brew install
ffmpeg`). It is not bundled and no Node dependency was added. Without it the server answers
`409` with `code: "ffmpeg_missing"`, the panel says so with the install hint, and no film is
shown.

**Three things to know:**

1. **Nothing was run against Higgsfield.** Whether a real render's clip addresses can still be
   downloaded by the server when the clips finish, and whether real clips can be stream-copied
   or need the re-encode, has not been seen. The brief's exit ("if a real stitch cannot be
   produced from the returned clip URLs, that is a blocked report") could not be reached
   either way: no live call was allowed. A real stitch **was** produced with the real ffmpeg
   from clips made on this machine and served by a stand-in CDN. See "Unverified".
2. **A real defect was found late and fixed, red → green** (`9b9619b`): ffmpeg's concat demuxer
   skips a clip it cannot open, **exits 0**, and leaves a film of the other clips. The server
   answered that as the film of all (`clips: 2`, a 1 s film of one clip). That is a merged film
   that does not exist as described. The route now runs ffmpeg with `-xerror`. The same
   weakness remains in the dormant `/batches/{id}/stitch`, which this brief does not touch —
   see "Out of scope, noticed".
3. **The automated security review of the diff raised findings twice.** Everything that could
   be done inside the files this brief may touch was done; two items need files outside it
   and are left as recommendations — see "Out of scope, noticed".

Committed locally on `main`, not pushed:

    7180311 server: one-click clips stitched into one MP4, served from memory
    3d73b37 extension: one click ends with the merged film
    59bd6e0 server: a stitch takes only MP4 clips, within size limits
    9b9619b server: a clip ffmpeg cannot read ends the stitch, not shortens the film
    (this commit) docs: brief 030 - README, decisions, report

Base was `d73022a` (the brief's own commit, on top of the `8117b55` the brief names).
`7180311` was run on its own in a scratch copy (`git archive`): 604 passing.

## Contract

- **goal** — a finished one-click render ends with one MP4 of its succeeded clips, shown first;
  a film that could not be made is said, never shown.
- **inputs** — brief 030; `stitchClips()` and its runner in `apps/server/src/stitch.ts`; the
  `/studio/render` record, `renderView`, the adapter's `fetch(job)`; the panel's one-click chain
  as brief 029 left it; `~/.hermes/cache/scratch/verify-loaded-project-029.py`.
- **output** — `POST /studio/render/stitch`, `GET /studio/render/video`; the panel's merge step;
  hermetic tests; a real-Chrome stub smoke; README + decisions + this report.
- **constraints** — `main` only, no push, no history rewrite, no new dependency, provider
  contract unchanged, only the files the brief lists, `stitch.ts` reused unchanged, no live MCP
  call, no credential in tests or chat.
- **done_when** — the four gates below.

## EXPECTED vs SAW

| Gate | EXPECTED | SAW |
|---|---|---|
| 1 | `node --test packages/providers apps/server apps/extension` green, count >= 597; no test deleted, no assertion weakened without listing it | **610/610** pass, 0 fail, 0 skipped (597 before: providers 138 → 138, server 250 → 259, extension 209 → 213). No test title is missing against `d73022a` (compared mechanically). Existing assertions that changed are listed below. |
| 2 | Hermetic tests for the seven listed behaviours | Covered — each clause mapped under "Gate 2, clause by clause". Checked by breaking the code: see "Mutation checks". |
| 3 | Real-Chrome stub smoke: merged player/download after a successful one-click, and the fallback when the stitch stub returns an error | Run in Chrome for Testing with the unpacked extension and a stubbed server: **23/23 checks pass**. The first run was 20/22, the second 21/22; all three misses were mistakes in the smoke's own probes, none in the product — see "The real-Chrome smoke". |
| 4 | README + decisions + report, with the ffmpeg-on-PATH requirement and what stays unverified | README: the route list, the ffmpeg paragraph, a notice at the head of `apps/extension`, new section "One film of the clips (brief 030)". `docs/decisions.md`: new top entry. This report. |

Nothing is red.

## Gate 2, clause by clause

Server tests are in `apps/server/test/studio.test.ts`, panel tests in
`apps/extension/test/api.test.js`; all titles begin with "brief 030".

| Clause | Where |
|---|---|
| Stitch order follows episode order | server "POST /studio/render/stitch: the clips that succeeded — and no other — …": Higgsfield lists the episodes out of order; the film is in the order of their numbers. Panel "一鍵產出影片 ends with one film". |
| Only succeeded clips are downloaded | same server test: a failed clip and a clip without a playable address are never asked of the CDN (the CDN stand-in records every request). |
| A refused clip/URL leaves the clips and says why | server "a stitch that cannot be made says why and keeps nothing": 403, a redirect off https, an empty answer, an answer that never comes, a file that is not an MP4, too large. Panel "a merge that cannot be made is said under the finished line — never as a film". |
| `FfmpegMissingError` leaves the clips and says why | same two tests: `409` + `code: "ffmpeg_missing"`; the panel's own sentence with the install hint, rows unfolded with players and links. |
| A second stitch does not spend or regenerate | first server test: asked again → `resumed: true`, no CDN request, no MCP tool call, one `generate_video_batch` in all. Server "two requests for the same film at once are one stitch". Panel: reopening posts the merge only. |
| A new render invalidates the old stitch | server "a new render discards the film of the one before — also one that was still being stitched — and a film goes with the login". |
| The video route streams bytes as `video/mp4` and refuses an unknown project | first server test: bytes equal the film, `Content-Type: video/mp4`, `Content-Disposition` with `vivid-<id>.mp4`, `&download=1` → attachment; unknown project `404`, wrong breakdown `409`. The existing account-guard test now covers both new routes. |
| No token ever appears | every server answer and log line of these tests goes through the file's existing nothing-kept check; the CDN stand-in asserts no `authorization` header and no header at all on a clip's request; a signed query is cut from error text. |

Beyond the list: fewer than two clips is not stitched; the last 3 films are kept; the real
ffmpeg makes a 2 s film of two 1 s clips; a clip cut short ends the stitch (the red → green
below); ffmpeg's arguments are pinned.

## The defect found with the real ffmpeg (red → green)

- **Reproduction** — two 1 s clips made with ffmpeg; the second served cut to its first 64
  bytes (an `ftyp` box and the start of the next, no film).
- **EXPECTED** — `502`, nothing kept.
- **SAW (red, on `59bd6e0`)** — `200 {"status":"done","videoUrl":"/studio/render/video?project=proj-1&breakdown=bd-1","bytes":1922,"clips":2}`:
  a film of the first clip only. ffmpeg printed `Impossible to open '…/clip-001.mp4'` and
  exited 0; by hand, `ffprobe` gave the output 1.0 s.
- **Fix** — `server.ts` wraps the runner it hands to `stitchClips` so that ffmpeg gets
  `-xerror -protocol_whitelist file -format_whitelist concat,mov,mp4,m4a,3gp,3g2,mj2` before
  its input. By hand: exit 183 with `-xerror`, on the copy and on the re-encode; two good clips
  still give 2.0 s with all three flags. `stitch.ts` is unchanged.
- **Green** — test "with the real ffmpeg: a clip that begins as an MP4 but cannot be read is
  no film of the others" (cut after 64 bytes and cut in the middle → `502`, video route `409`;
  whole again → `200`, `clips: 2`), and the hermetic "ffmpeg is told to stop at the first
  error, …". Full gate 610/610.
- Also in that commit: the MP4 check before ffmpeg now wants an `ftyp` box of a plausible size
  followed by another box header; ffmpeg's error text is given without the temporary folder
  (`Impossible to open 'clip-001.mp4'`).

## Mutation checks

Each change was made, the suite run, and the change reverted.

| Broken on purpose | Result |
|---|---|
| Sort clips by list index instead of episode number | order test fails |
| Do not clear the film when a new render starts | invalidation test fails |
| Include clips without a playable address | first server test fails |
| Drop the check after stitching that the render is still the project's | invalidation test fails |
| MP4 check off | 1 server test fails |
| `ftyp` size check off; next-box check off (one at a time) | 1 server test fails, each |
| Without `-xerror` (the code before `9b9619b`) | the real-ffmpeg cut-clip test fails (the red above) |
| Panel: no run-counter check after the film is read | "a merge belongs to the look that asked for it" fails |

## What changed

**Server (`apps/server/src/server.ts`)**

- `POST /studio/render/stitch {projectId, breakdownId}` — account-only (in `TOOL_ROUTES`, same
  guard as every `/studio/*` route). `400` unknown field or no `breakdownId`; `404` unknown
  project; `409` no render of that breakdown, clips still being made, or fewer than two
  succeeded; otherwise downloads the succeeded clips one after the other through the adapter's
  `fetch(job)` (no header, redirects held to https), in episode order, and hands them to
  `stitchClips()` in a temporary directory that is removed afterwards. Answers
  `200 { status: "done", videoUrl, bytes, clips }` with `videoUrl` this server's own
  `/studio/render/video?project=…&breakdown=…`; a held film is answered `resumed: true`.
  `409 + code: "ffmpeg_missing"` without ffmpeg; `502` (with `episode`) for a clip that cannot
  be downloaded; `502` when ffmpeg fails.
- `GET /studio/render/video?project=…&breakdown=…[&download=1]` — the film from memory,
  `video/mp4`, `Content-Disposition` with `vivid-<project>.mp4`, `Cache-Control: no-store`.
- The film is kept on the project record; a new render, a logout or a new login discards it; a
  stitch overtaken by any of those keeps nothing. At most 3 films are held.
- Limits (`ServerOptions.stitchLimits`): 120 s for a clip to download, 256 MiB a clip, 1 GiB a
  film.

**Panel (`apps/extension/{api.js,popup.js,app.html}`)**

- `api.js`: `studioStitch`, `studioStitchedVideo`, `shouldStitch`, the lines and labels;
  `readRender` keeps `breakdownId`; `call()` copies the server's `code` onto the error.
- `popup.js`: `mergeClips()` after the finished line of a press and of a reopened panel, guarded
  by the press's run counter after each request; `showMerged()` builds the player and the link
  on a `blob:` of bytes the panel read, and folds the rows; `clearMerged()` at every new press.
- `app.html`: one empty box `#oneClickMerged` between the status line and the rows, and its CSS.

## The real-Chrome smoke

`~/.hermes/cache/scratch/verify-stitched-render-030.py` (from the 029 script), run with
`~/.hermes/bin/uv run --offline --with playwright==1.65.0`. Chrome for Testing, the unpacked
extension, every request to the server answered by a stub; the film the stub serves is a real
2 s MP4 made with ffmpeg. Log: `~/.hermes/cache/scratch/stitch-030/smoke.log`. The smoke was
run on the extension code of `3d73b37`, which is the extension code of HEAD (the two later
commits are server-only).

| # | EXPECTED | SAW |
|---|---|---|
| default panel | one button outside 進階, nothing merged | same |
| a press | `… POST /studio/render, GET /studio/render, POST /studio/render/stitch, GET /studio/render/video`, once each | same |
| merge body | `{projectId: "proj-new", breakdownId: "bd-new"}` and nothing else | same |
| lines | done → 正在合併… → 已合併成一支影片（2 支…） | same |
| the film | one player and one 「下載合併影片」, both on the panel's `blob:`, download name `vivid-proj-new.mp4` | same |
| it plays | 2.0 s, 160×120, the time advances, no media error | same |
| rows | folded under the film as 「個別影片（3 支）」, closed, openable, players and links intact | same |
| download | the saved file is the stub's film, byte for byte (2965 bytes) | same |
| counts | 1 project, 1 apply, 1 batch, 1 merge, 1 read of the film | same |
| stitch stub answers `409 ffmpeg_missing` | line says the press is done, the merge is not, why, `brew install ffmpeg`; no merged player or link; rows unfolded with players and links; the film is not asked for | same |
| stitch stub answers `502` for a refused clip | the reason with its episode and HTTP 403; no film; rows stay | same |
| panel reopened | `GET /studio/render, POST /studio/render/stitch, GET /studio/render/video` and no other POST; the film is back; nothing made or applied again | same |
| leaks, errors | nothing left the stub; no page error | same |

Three misses on the way, all in the smoke's probes:

1. EXPECTED the film's `GET` to carry the extension's `Origin`; SAW none. Not a defect: an
   extension page's `GET` carries no `Origin`. Checked on the wire with a loopback echo server:
   the `GET` has no `Origin` and `Sec-Fetch-Site: none`, the `POST` has
   `Origin: chrome-extension://<id>`. The account guard serves both; a server test pins a
   `GET` with `Sec-Fetch-Site: none` and no `Origin` → `200`.
2. EXPECTED the closed fold's rows to measure 0 px; SAW 208 px. `getBoundingClientRect` reports
   layout size inside a closed `<details>`; the screenshot showed the fold closed. The probe
   now uses `checkVisibility()` and the fold's own height.
3. EXPECTED Playwright's router to show `Sec-Fetch-Site`; it does not expose it. The header is
   read from the echo server instead.

## Existing assertions changed

All in `apps/extension/test/api.test.js`. None was loosened; no test was deleted.

- Panel id lists (`PANEL_IDS`, the "new since legacy" list, the outside-the-fold list) gain
  `oneClickMerged`; the order-marks list gains one mark and a regex for the three boxes.
- The count of `.src = ` in `popup.js` goes 4 → 5, with a regex pinning the fifth to the merged
  player's `blob:`.
- Brief 028 "reopened panel": the status line is now the finished line plus the merged line;
  "no POST at all" became "exactly one POST: `/studio/render/stitch` with
  `{projectId, breakdownId}`" — still no start, apply or render.
- Brief 029 "loaded project": the first press's line gains the merged line; the lists of what
  a second press asks gain the stitch and the film; the stitch bodies are asserted.

In `apps/server/test/studio.test.ts`: the route list of the account-guard test gains the two
new routes (an extension, not a change).

## Calls made

Recorded in `docs/decisions.md` (top entry); the owner may overrule any.

- One clip is not stitched (the brief allowed either).
- "Episode order" is the episode's number, then its place in the list.
- The rows are folded by the panel, not moved under 進階; `app.html` gains one empty box.
- The panel plays and saves the film from bytes it read (`blob:`), not from the route's address.
- No ffmpeg is `409` + `code`, not `501`.
- A failed stitch is not remembered; reopening the panel asks again.
- Limits where there were none: 3 films, 120 s a download, 256 MiB a clip, 1 GiB a film.
- Only MP4 files go to ffmpeg; ffmpeg is run with `-xerror` and the two whitelists.
- Concurrent requests for one film are one stitch.
- The one button's note is unchanged (an existing test forbids 合併 anywhere in `app.html`).

## Unverified

- **Everything against a live account.** No MCP call and no CDN request was made. Not known:
  whether a real `result_url` is still downloadable when the stitch asks (signed addresses may
  expire); whether real clips share codec and parameters (stream copy) or take the re-encode,
  and how long that takes; how large a real film is. To see it: one real press with two or
  more clips; the status line and the server's log line for `POST /studio/render/stitch`
  (`200`, `409` or `502`) answer all three.
- **That a real clip passes the MP4 check** (`ftyp` first, then another box). Every MP4 from a
  current encoder does; no clip of Higgsfield's was looked at. If one does not, the merge is
  refused with "what was downloaded is not an MP4 file" and the clips stay.
- **A clip that is damaged but readable to its end.** `-xerror` catches one that cannot be
  opened or breaks off; the film's length is not measured against its clips.
- **ffmpeg other than 9.0.2, and any system other than macOS.**
- **The panel against the real server in Chrome.** The smoke used a stub; the real routes were
  exercised by the Node tests, with the request shapes Chrome was seen to send.

## Known gaps

- The panel holds the whole film in memory, and the server up to three.
- The press waits while the film is made; ffmpeg has 180 s per attempt.
- Hard cuts only: no transitions, narration or subtitles.

## Dead ends

- Pointing `<video src>` and the download link at `/studio/render/video` directly: not tried in
  Chrome; a media or navigation request is a different caller for the account guard than the
  panel's `fetch`. The `blob:` of fetched bytes was taken instead.
- Folding the rows in `app.html` markup: existing tests hold the markup to one `<details>` and
  no player; the fold is built by the panel.
- Measuring a closed fold with `getBoundingClientRect`: reports layout size; use
  `checkVisibility()`.
- Reading `Sec-Fetch-Site` from Playwright's router: not exposed; use an echo server.
- Telling a disguised playlist from an MP4 by trying it in ffmpeg 9.0.2: its HLS probe already
  ignores a file not named `.m3u8`, so with and without the whitelists the outcome was the
  same. The whitelists are shown harmless on good clips, not shown necessary.

## Out of scope, noticed

1. **`/batches/{id}/stitch` (dormant) has the skipped-clip defect**: it calls `stitchClips`
   without `-xerror`, so a clip ffmpeg cannot open gives a shorter film with exit 0. The fix
   belongs in `stitch.ts` (add `-xerror`, and the whitelists, to `input`), which this brief
   says to leave unless blocked; it was not blocking, so it was not touched. Recommended as a
   small follow-up, after which the wrapper in `server.ts` can go.
2. **A clip's size is checked after it is read whole.** The adapter's `fetch(job)` returns the
   complete body; a cap during download (count while streaming, abort) needs
   `packages/providers`, outside this brief. Until then the bounds are the 120 s wait (which
   stops waiting, not the download) and the check afterwards. Raised by the security review.
3. Untracked files at the repo root (`fal-smoke.ts`, `gen-fic-scene.ts`, `gen-full.ts`,
   `pika-smoke.ts`, `run-batch.ts`, `run-split.ts`, `server-smoke.ts`, `verify-download.ts`)
   were there before and were left alone.

## Files touched

In the repo, all on the brief's list:

- `apps/server/src/server.ts`, `apps/server/test/studio.test.ts`
- `apps/extension/api.js`, `apps/extension/popup.js`, `apps/extension/app.html`,
  `apps/extension/test/api.test.js`
- `README.md`, `docs/decisions.md`, `docs/briefs/030-stitched-render-report.md`

Not touched: `apps/server/src/stitch.ts`, `packages/providers`, `docs/briefs/030-stitched-render.md`.

Outside the repo (scratch, mine): `~/.hermes/cache/scratch/verify-stitched-render-030.py`,
`~/.hermes/cache/scratch/stitch-030/` (two test clips, the stub's film, the smoke log, the
ffmpeg experiments), screenshots `vivid-stitched-030*.png`, the Chrome profile
`pw-ext-profile-030`; temporary copies of `server.ts` and `popup.js` in `/tmp` used to revert
mutation checks.

## Commands run

- `node --test packages/providers apps/server apps/extension` — the gate: 597 before, 604 at
  `7180311` (scratch copy), 608 at `3d73b37` and `59bd6e0`, **610** at `9b9619b`.
- `node --test apps/server/test/studio.test.ts`, `node --test apps/extension`, and
  `--test-name-pattern="brief 030"` runs while working, including the mutation checks.
- `git archive 7180311 | tar -x` into a scratch directory, and the gate there.
- `ffmpeg -f lavfi -i color=…` to make the 1 s clips; `ffmpeg -f concat …` by hand with and
  without `-xerror` and the whitelists on whole, cut and disguised clips; `ffprobe` for
  durations; `ffmpeg -version`.
- `~/.hermes/bin/uv run --offline --with playwright==1.65.0 python ~/.hermes/cache/scratch/verify-stitched-render-030.py`
  — three runs: 20/22, 21/22, 23/23.
- `git status`, `git diff`, `git log`, `git show d73022a:<file>` (test titles before/after),
  `git add` + `git commit` for the commits above. No `git push`.
