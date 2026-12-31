# Decisions

Product and design calls for ViVid, newest first. The owner makes these calls; agents record
them here so briefs can cite them.

## 2026-12-31 — A failed clip can be corrected and sent again (brief 031)

Owner question, verbatim: 「失敗的可以修改詞彙再送一是次嗎？」. Until now a failed clip was terminal:
its prompt was written by the server, never shown, and the only retry was another whole press.
The orchestrator froze this in the brief:

- **The edit-and-retry affordance appears only inside a failed clip's row** — the prompt in a
  text field and a small 「修改後重試這一集」. No new primary button.
- **Only that clip is generated again**: through the existing `generate_video` path, into the
  same project's folder, with the same login. No new project, no second apply, no other clip
  touched, and never repeated unless the owner presses again.
- **The server keeps the exact prompt of each clip and answers it as `prompt`** — plain text,
  length-capped. This reverses brief 028's "the prompt is kept nowhere and answered nowhere".
- **A retry costs credits, and the panel says so beside the button.**
- **A retried clip that succeeds invalidates the merged film**; the panel says
  「已修改，請重新合併」 and offers a re-merge through the existing stitch route.
- **v23 loaded-project and v24 merged-film behaviour stay.** No change to OAuth, the provider
  contract, the adapters, the picker, the apply, or the 進階 structure. No live MCP call.

Calls made by the coding agent where the brief was silent — the owner may overrule any of them:

- **The retry route answers at once; the existing poll carries the clip to its end.** The brief
  says "poll it to terminal with the existing `jobs_wait` helper". `POST /studio/render/retry`
  submits and answers the render with the clip `queued`; `GET /studio/render` — the route that
  already asks `jobs_wait` about every clip that has not ended — does the rest, driven by the
  panel every 3 s as during a press. A request held open for the minutes a clip takes would be
  lost with a closed panel, and would need a sleep loop in the server.
- **The film is let go of when the retried clip succeeds, not when the retry is pressed.**
  While the clip is being made, and if it fails again, the film is still exactly the film of
  the clips that are done — destroying it then would cost a re-merge for nothing. The server
  holds a film only as long as it is the film of the clips that are now finished (their job
  ids are kept with it); a stitch overtaken by a retry that succeeded keeps nothing.
- **Re-merge is a button, not automatic,** as the brief's main wording asks. Reopening the panel
  still merges on its own, as in brief 030.
- **The prompt is answered only for a clip that failed** — the brief allowed all clips. The
  owner's text is sent where it is needed and nowhere else.
- **A prompt over the limit is refused, not cut.** The limit is the one the render's prompts
  were written to (`promptMax`, kept on the render and answered with the prompt), so the
  field's `maxlength` and the server agree. "Plain text" means: a string, trimmed, line breaks
  made `\n`, no control characters. Markup characters are not stripped — they are text, and
  the panel only ever sets the field's value.
- **A clip that finished at an address the panel is not shown counts as failed** for a retry,
  as it does everywhere else since brief 028.
- **An episode no prompt could be made for can be retried with a prompt the owner writes**
  (its field is empty). It was never submitted; the folder is the render's, so nothing is
  invented.
- **A call that got no answer is not repeated**, and the clip says the outcome is unknown.
- **A second request for a clip whose retry is on its way is refused (`409`)**; two different
  failed clips may be retried side by side. Only the pressed row waits in the panel.
- **No field and no button for a server that sends no prompt** (older than this brief): a
  button that cannot work is not shown.
- **`app.html` gains three CSS rules and no markup**: the field and the buttons are built by
  the panel for a failed row. An existing test forbids 合併 and 重生 anywhere in the page.
- **A clip made from an edited prompt no longer counts as "made from a title alone"** in the
  finished line, whatever it was first written from.
- **The fold over the clips' rows is left open while a clip can be corrected**, and the
  finished line says so: a failed clip that can be fixed is not hidden behind 「個別影片」.

## 2026-12-31 — A one-click render ends with one stitched MP4 (brief 030)

Owner question, verbatim: 「分開生成後沒有合併嗎？」. The orchestrator froze the fewest-buttons
answer in the brief:

- **After a one-click render finishes, the panel asks the server to stitch the succeeded clips,
  in episode order, into one MP4 — on its own, with no new button** — and shows that one player
  and 「下載合併影片」 first. The per-clip list stays, secondary.
- **A failed stitch is an honest message**: ffmpeg missing, an expired clip address, a refused
  download. The clips stay playable and downloadable one by one. **A merged link that does not
  exist is never shown.**
- **`ffmpeg` comes from the `PATH` of the server's machine.** It is not bundled and no Node
  dependency is added; `FfmpegMissingError` is a normal, explained outcome.
- **The film is the server's own**: `POST /studio/render/stitch` answers
  `/studio/render/video?project=…&breakdown=…`, served from memory, account-only like every
  `/studio/*` route. Never a CDN address as the merged result; no token in a request or an answer.
- **Stitching spends nothing and regenerates nothing**; a new render discards the old film.
- **`stitch.ts` is reused as it is; the provider contract is unchanged; no live MCP call.**

Calls made by the coding agent where the brief was silent — the owner may overrule any of them:

- **One clip is not stitched.** The brief allowed either. With a single succeeded clip the panel
  asks for nothing and the server refuses (`409`): that clip is already the film, and a machine
  without ffmpeg would otherwise show a merge failure about a press that needs no merge.
- **"Episode order" is the episode's number, then its place in Higgsfield's list.** The two are
  the same whenever Higgsfield lists its episodes in order; when it does not, the film follows
  the numbers while the rows in the panel stay in the list's order.
- **The per-clip rows are folded, not moved under 進階.** They are built by the panel into a
  closed 「個別影片（N 支）」 fold once the film is shown. `app.html` gains one empty box
  (`#oneClickMerged`) and nothing else: still one fold and no player in the markup. While the
  clips are being made, and whenever there is no film, the rows are shown as before.
- **The panel plays and saves the film from bytes it read, not from the server's address.** It
  fetches `/studio/render/video` and shows a `blob:` of its own. So a player and a link exist
  only for a film that exists — and the film's request is one the account routes' guard is
  known to serve (Chrome sends an extension page's `GET` without an `Origin`, as
  `Sec-Fetch-Site: none`; a `<video src>` or a download link pointed at the route would be a
  different kind of request, which was not tried).
- **No ffmpeg is `409` with `code: "ffmpeg_missing"`**, not the `501` of the dormant
  `/batches/{id}/stitch`: the brief names 409/502, and the code lets the panel explain it in
  its own words without reading the server's sentence.
- **A stitch that failed is not remembered**: asking again tries again (ffmpeg was installed, a
  firewall prompt was answered). Reopening the panel is how the owner asks again.
- **Limits added where memory or waiting had none** (`stitchLimits`): the server keeps the last
  3 films over all projects, gives one clip 2 minutes to download before it gives up on the
  film — on this machine a stalled download is LuLu's prompt — and takes no clip over 256 MB
  and no film over 1 GB.
- **Only an MP4 file is handed to ffmpeg.** A download must begin with an `ftyp` box; anything
  else is refused before ffmpeg sees it. ffmpeg decides what a file is by its content, and a
  text it took for a playlist would send it to other files or hosts. Raised by the automated
  security review of this brief's diff; `stitch.ts` itself is unchanged, as the brief asks.
  For the same reason ffmpeg is run with `-protocol_whitelist file` and
  `-format_whitelist concat,mov,mp4,m4a,3gp,3g2,mj2` for this route.
- **ffmpeg is run with `-xerror` for this route.** Found with the real ffmpeg (9.0.2): the
  concat demuxer skips a clip it cannot open, exits 0, and leaves a film of the others — which
  the server answered as the film of all (`clips: 2` for a film of one). That is the merged
  link that does not exist in another form, so a clip that cannot be read now ends the stitch.
  The three flags are put in front of what `stitchClips` asks for by wrapping the runner in
  `server.ts`; `stitch.ts` is unchanged, and so the dormant `/batches/{id}/stitch` still runs
  ffmpeg without them — for the owner to decide (see the report).
- **Two requests for the same film at once are one stitch**: the second waits for the first.
- **The copy of the one button's note is unchanged.** It still says the clips play and download
  below, which is true; it does not mention the merge. An existing test forbids the word 合併
  anywhere in `app.html` (it guarded the removal of the old batch UI) and was left as it is.

## 2026-12-31 — A loaded Studio project is what the one button renders (brief 029)

Owner question, verbatim: 「為啥不能載入專案生成」. The owner did not answer the choice prompt; the
orchestrator froze the fewest-buttons default in the brief:

- **When a Studio project has been loaded, 「一鍵產出影片」 renders that project** instead of
  creating a new one. No extra button in the default panel, no re-upload, no new project, no
  apply twice. Generation still costs credits at Higgsfield.
- **The picker keeps the project's folder.** `studioProjects()` returns `defaultFolderId` (the
  `list_projects` entry's `default_folder_id` as a plain id, else `""`); the panel hands it to
  `POST /studio/adopt`, which stores it on the project record. `list_projects` and its
  arguments are unchanged.
- **`/studio/adopt` still registers only what Higgsfield knows for the login**, and
  **`/studio/render` still refuses a project with no folder** (`409`): the honest failure for
  a project whose folder cannot be found. No folder is ever guessed.
- **A held project with an unready breakdown is reported, with a pointer to 進階** — never
  silently replaced by a new project made from the text.
- **A repeat press does not spend twice**: the server's `resumed` check and
  one-render-per-breakdown guard stay authoritative.
- **No live MCP call, no credential, no new dependency, `types.ts` untouched.**

Calls made by the coding agent where the brief was silent — the owner may overrule any of them:

- **"Loaded" means picked in 其他專案…, not merely remembered.** The brief says "loaded (via the
  picker in 進階, or auto-adopted after a server restart)" and "if a held project …". The panel
  remembers the project of every press, for good. Read literally, only the first press ever
  would hand a text over; each later chapter would render the first chapter's project, and
  after a server restart a press would spend again on yesterday's project while the new text
  was never sent. An existing brief 028 test also pins that a press on a remembered project
  starts a new one. So: a project is loaded when the owner picked it; it **stays** loaded
  across a reopened panel and a restarted server (re-adopted with its folder). A project that
  was only remembered and re-adopted after a restart is not loaded. **This is narrower than
  the brief's wording** — see the report, first item.
- **One new control, inside 進階: 「改用上面的文字」**, shown only while a project is loaded.
  Without it a loaded project could not be let go of except by making a project in 進階 first.
  The default panel still has one button; what was added there is a line of text.
- **The note above the button changes while a project is loaded**: it names the project and
  says what the button does now, in place of the note of a new project — the two would
  contradict each other on screen.
- **The text of ① is not read for a loaded project**, so ① may be empty.
- **An unready breakdown is looked at once, not waited for.** The press says how it stands and
  stops; 進階 goes on following it. Waiting up to an hour inside a press that was expected to
  render at once would hide the reason.
- **"No apply twice" is enforced by the server, from Higgsfield's state.** For a project
  registered through `/studio/adopt`, a confirmed apply reads `view: "state"` first and sends
  nothing when links of an apply are there (`already: true`). Projects the server made itself
  are applied as before — their history is the server's own. The state does not say which
  breakdown the links are of: a project applied and then analysed again is left as it is.
- **Adopting a project the server already holds keeps the record**: its folder and its clips.
  Before, re-adopting replaced the record and with it the render — loading a project twice
  would have been a way to generate it twice.
- **`/studio/adopt` answers `409` when the login changes while it reads**, and loaded projects
  count toward the 20 the server holds, oldest out first.
- **The folder id handed to `/studio/adopt` is the last resort, not the first.** It is relayed
  by the caller, so it never replaces the folder `create_project` answered, and Higgsfield's
  state is used before it when the state names one. It is taken as a plain id and not checked
  against `list_projects` a second time: that would be one more call per load — and a project
  that has moved off the list's first page would lose its folder — for an id that can only
  name a folder Higgsfield accepts for the account that is logged in. (Raised by the automated
  security review of this change; the two orderings are what came of it.)
- **What was not done again is said in the lines that stay** (4/5 and 5/5), not in a line of
  its own: the real-Chrome smoke showed such a line is replaced before it is painted.
- **The render guard is still memory only.** After a server restart a press on a loaded
  project generates again; the note above the button says "until the server restarts".

## 2026-12-31 — Lazy mode is the default: one button from the text to clips in the panel (brief 028)

Owner decision, verbatim: 「用戶就是要可以在插件裡直接產出，不要這麼多按鈕。要可以直接產出影片，什麼套用分鏡什麼的
可以放在進階，預設就是懶人模式。還要跳到 studio操作太麻煩了」. Frozen in the brief:

- **Default ② is one button, 「一鍵產出影片」.** One press does the whole chain with no further
  question: the full text to Higgsfield Studio, wait for its breakdown, apply it, generate the
  clips, show them in the panel with play and download links.
- **The press is the owner's approval to apply** (and to spend on the clips). The apply still
  reads `apply_preview` first, is sent once, and is verified against Higgsfield's state — never
  repeated blindly.
- **No jump to Studio in lazy mode.** 在 Studio 開啟, 其他專案, 重新分析, 套用分鏡, 確認套用 and the
  character / episode lists move into one collapsed `<details id="studioAdvanced">` (進階),
  closed by default. They keep working. The one button stays visible while 進階 is open.
- **Progress names the stage** — 建立專案 / Higgsfield analyzing / 套用 / generating / 完成 —
  with the elapsed time, on the existing 3 s poll and 60-minute cap.
- **Results are Higgsfield's own https addresses**, validated; the panel never holds a token
  and never shows an unvalidated URL.
- **Mechanical splitting is never reintroduced.** No `/split-lazy`, no fixed-length chunks, no
  1.5B / WebGPU storyboard. The breakdown is Higgsfield's; prompts come from its episodes and
  characters. If the live tools cannot produce clips without guessing prompts, that is a
  blocked report — not a button that pretends.
- **`POST /studio/render` `{projectId, breakdownId}`**, account-only: ≤ 12
  `generate_video_batch` requests with `params.folder_id` = the project's `default_folder_id`,
  then `jobs_wait` to terminal. Existing routes, adapters and the OAuth flow are unchanged.

Calls the coding agent made where the brief was silent (the owner may overrule any of them):

- **Two routes, not one long request.** The brief sketches `POST /studio/render` as "submit,
  then `jobs_wait` to terminal, and answer". A generation takes minutes; one HTTP request held
  that long gives the panel nothing to show and loses everything when it drops. `POST` starts
  the clips and answers at once; `GET /studio/render?project=<id>` asks about them, and the
  panel polls it every 3 s (60-minute cap) — the same pattern as `/studio/status`.
- **A render is started once per project and breakdown.** A repeat answers the held render
  (`resumed: true`); a concurrent second request is refused; a refused batch is not resent.
  To generate again, press the button again: a new project.
- **What a prompt is made of**: the episode's title, the episode's own text when its entry
  carries one, and the characters Higgsfield described — whole characters only, in at most half
  of the room when there is a text. The only added words are the label `Characters:`.
- **The script is assigned to an episode in one case only: a breakdown of exactly one episode.**
  With several, nothing in the known tool answer says which part of the script belongs to
  which episode, so no part is assigned — that would be our own cut. The prompt is then title
  + characters, and the panel says how many clips were made that way.
- **Which episode fields are read as its text** (`summary`, `synopsis`, `description`, `brief`,
  `logline`, `outline`, `content`, `text`, `script`) is a lenient guess at names, harmless when
  absent; the answer reports the field names the episodes really carried (`episodeFields`) so
  the first live run settles it.
- **An episode with neither a title nor a text is not generated**; a breakdown with none that
  has one is refused (`409`) rather than rendered from character descriptions alone.
- **More than 12 episodes: the first 12**, in one batch, and the rest counted (`skipped`) and
  said in the panel — not a second batch nobody approved.
- **No folder, no render.** `default_folder_id` is remembered from `create_project`; for a
  project re-registered after a restart it is read from Higgsfield's state if that names it,
  else the render is refused. Clips are not generated into no folder or a guessed one.
- **The render does not require the state to show the apply.** The apply is the panel's step
  before it and fails the press when it fails; the render reports what the state shows
  (`applied`) but does not block on it — whether the links appear at once after a live apply
  is not known.
- **Prompt limit**: the account's own for `auto` (`models_explore`), else 2000 characters.
- **5 s, 16:9, `auto`** — the adapter's defaults; lazy mode offers no choice.
- **The step-by-step hand-over button stays, inside 進階.** Without it 套用分鏡 / 確認套用 would
  have nothing of their own to work on, and every existing test of that path would lose its
  entry point.
- **Buttons of 進階 wait while a press runs** — including 重新分析. Simpler and safer than two
  flows changing one project; the cost is that a stalled analysis holds the press until the cap.
- **A reopened panel only looks.** If clips were started it follows them again; it never
  continues an interrupted press (that would apply and spend without a press).
- **The new code is named "one click", not "lazy"** — `lazy` is the name of the mechanical
  cut (`/split-lazy`, `LAZY_*`) that existing tests forbid the panel to mention.
- **`.src` of a `<video>` and `href` of an `<a>` are set from a clip's address** only past
  `isStudioUrl` (plain https, no credentials). The link opens a tab: `download` is ignored by
  Chrome for another origin, and the `downloads` permission is not in the manifest.

## 2026-12-30 — The whole text goes to Higgsfield Studio, and that is the only thing on screen (brief 027)

Owner decision, verbatim: 「複雜的UI也都去掉吧…什麼本機LLM的…用不到的都砍」. ViVid's own storyboards
(mechanical split, local LLM, browser WebGPU model) read a long text in pieces and lose its
characters and world; Higgsfield's Studio takes a script of up to 500 000 characters and breaks
it down itself. Frozen in the brief:

- **Studio is the only product UI path.** `app.html` has ① 抓出文本 and ② 製作影片 with one
  button, 「交給 Higgsfield Studio（全文）」, a status line, the characters and episodes Higgsfield
  returns, 「在 Studio 開啟」 and an explicit 「套用分鏡」. Removed from the panel: the engine
  selector and the whole WebGPU path, local-LLM fields and notes, the model list, credits and
  quotes, the global character-reference upload, 快速單支, the editable plan, duration and
  resolution, 重生 / 全部重生, batch progress and the stitched player with its download.
  Settings keep the Server URL, the health check and the Higgsfield login / logout.
- **The plumbing stays in code.** Routes, adapter methods and their tests for the removed
  paths are not deleted; they are only unreachable from the panel. "An additional mode in
  code, the only one on screen."
- **`POST /studio/start` `{text, name?}`** → `{projectId, workspaceId, studioUrl,
  breakdownId}`: the account's *selected* workspace, a server-generated idempotency key kept
  only until the call returns, `create_project` (`surface: "cinematic_studio"`), the full
  text written with `update_project_script` `write` — no chunking, no prompt suffix, no
  character guesses — then `start_breakdown`. Empty and oversized text refused.
- **`GET /studio/status?project=<id>`** → `{status, characters: [{name, description?}],
  episodes: [{key, ordinal, title}], breakdownId}`.
- **`POST /studio/apply` `{projectId, breakdownId, confirm: true}`**: `apply_preview` is
  fetched first; applying needs `confirm: true`. No auto-apply, no auto-purchase.
- **Account-only, same guard as the other account tools.** No client-supplied workspace or
  project id reaches Higgsfield. No text on disk; project ids in memory with the login,
  cleared on logout and relogin.
- **The copy says plainly** that generation and download happen in Higgsfield's Studio.
- **Not in this milestone:** driving Studio's scene generation through `use_higgsfield`.
  `/batches`, credits, the WebGPU code, bulk retry and the character-image route are unchanged.
- **No live MCP call, no key, no spend, no new dependency by the coding agent.**

Calls the coding agent made where the brief was silent (for the owner to confirm or overturn —
details in the brief 027 run report):

- **On opening, the Studio panel deletes the stored Higgsfield API credential
  (`higgsfieldKey`) and the keys earlier versions retired (pika / fal, a cloud LLM).** The
  panel has no field left to show or clear a key, and the Studio path never uses one; a
  plaintext secret would otherwise sit in `chrome.storage.local` out of reach. **This is the
  one thing the panel removes that the owner would have to type again** if the key path ever
  returns to the screen. Settings that are no secret are left, unread.
- **The old panel is kept, dormant, in `popup.js`.** `app.html` carries
  `<body data-page="studio">` and `popup.js` starts `startStudio()` for it; the v19.4 panel's
  code (`startApp()` and everything under it) is unchanged and its tests run against a
  byte-identical copy of the v19.4 `app.html` embedded in the test file (sha256-pinned). No
  page of the extension loads it.
- **Applying takes two presses.** 「套用分鏡」 calls `/studio/apply` without `confirm` and shows
  the preview; 「確認套用」 sends `confirm: true`. The brief asks for an explicit button and for
  the preview first; one button could not show the preview before the approval it is for.
- **`/studio/apply` without `confirm: true` answers `200 {applied: false, preview}`** rather
  than a `400` — it is how the panel reads the preview. `confirm` that is not a boolean is a
  `400`.
- **Only the breakdown the server itself saw `ready` can be applied** (`409` otherwise), and
  the server always fetches the preview again before applying.
- **A workspace is used only when exactly one is selected.** None, or several, is an error:
  the server never picks one for the owner.
- **`create_project` is sent a second time — same key — only when the first got no answer**
  (timeout, unreadable answer, HTTP 5xx). An answer that says no is never retried, and no
  other Studio call is retried at all.
- **A start that fails after the project exists leaves the project at Higgsfield** and says
  so, with its `studioUrl`; the server keeps no half-made project and deletes nothing there.
- **Limits and names.** Text over 500 000 characters is a `413`; the request body may be 4 MiB
  for this route only (a 500 000-character CJK text is ~1.5 MB); unknown body fields are a
  `400`; `name` ≤ 120 characters. The panel names the project after the text's first line
  (≤ 60 characters); with no name the server uses `ViVid YYYY-MM-DD HH:MM`.
- **`status` is `pending` when Higgsfield reports no status**; any other word is passed on as
  it came. The panel treats everything but `ready` and `failed` as still working.
- **The server holds at most 20 Studio projects per login**, oldest out first.
- **The panel follows one project**, for 15 minutes at 3-second steps, and remembers it (id,
  server, link — nothing of the text) across closing the panel.
- **「抓取頁面文字」 (first 2000 characters) stays** on card ①: the brief lists what to remove
  and it is not on the list.
- **`packages/providers/src/index.ts` was not touched** (not in the brief's file list): the
  server imports the new names from `higgsfield-mcp.ts` directly.

## 2026-12-30 — Higgsfield draws each character once; every scene carries the images of the characters in it (brief 025)

Owner decision, verbatim: 「分鏡和角色設定等等的也不是說不花 higgsfield 的錢，如果有這個功能且效果更好那
當然是可以」 and 「先分析腳本，找出人物，用 higgsfield 先產圖（banana 之類的）再帶入」. Phase 2 of brief
024. Frozen in the brief:

- **The LLM lists the characters.** The `/split` plan also carries
  `characters: [{name, description}]` and each scene `characters: ["name", …]`. Every scene
  prompt still repeats the look descriptors. Both fields are optional: an old reply parses as
  it did.
- **`POST /characters/images` `{characters: [{name, description}]}`, by login only.** Per
  character (at most 8, description ≤ 1000 characters, strings only): MCP `generate_image`
  with `model: "auto"` and a clean-reference-sheet prompt; `results[0].results[0].rawUrl`,
  https and URL-safe only; `media_import_url`; `name → media id` kept **in server memory
  only**, cleared with the login. Answer `{characters: [{name, mediaId, imageUrl}]}`. A
  failure of one character never invents a media id. No new dependency.
- **Attached per scene.** A scene's `characters: ["name", …]` is looked up in that map and
  becomes `providerOptions.medias` (`{value: mediaId, role: "image"}`). An unknown name is a
  clear `400`. A media id or URL from the client is never accepted. The global `account.image`
  stays. `/generate` takes the same names. No arbitrary `providerOptions` passthrough for
  logins (the brief 019 fix stays).
- **UI.** The plan shows the LLM's characters with their descriptions and 「產生角色圖（N）」;
  thumbnails after success; generation works with no images; a note that this spends
  Higgsfield credits. No auto-purchase, no key field, no new settings field.
- **No live MCP/API call, no key, no spend by the coding agent.**

Calls the coding agent made where the brief was silent (for the owner to confirm or overturn —
details in the brief 025 run report):

- **`GET /characters/images` → `{characters: [{name, imageUrl}]}` was added.** The brief names
  only the POST. Without it the panel would have to remember what the server holds — and the
  server forgets on logout and restart, so a remembered name would turn "開始生成" into a `400`.
  The panel asks on opening and before every batch. It answers no media id.
- **The panel never keeps a media id or an image address.** The POST answers `mediaId` as
  frozen; the panel's client drops it. The draft stores only the names of characters that have
  an image. (Brief 020's rule "a media id never comes to the browser" and this brief's frozen
  answer shape disagree; this is the narrowest reading of both — see the report.)
- **One character per request from the panel.** The route takes up to 8; the panel sends them
  one at a time so each thumbnail shows as it arrives, a failure is one character's, and no
  request waits for eight images.
- **Only characters that are in at least one scene get an image**, and `N` counts those
  without one. A character in no scene would be paid for and attached nowhere. When all have
  one the button reads 「重新產生角色圖（N）」 and makes all again.
- **A scene with no `characters` array gets the listed characters its prompt names** (a whole
  word for Latin names, a substring otherwise). A scene that gives the array is taken at its
  word, names not in the list dropped. Small local models often skip the per-scene field.
- **The plan's lists are cleaned, not refused**: at most 8 characters, names over 80
  characters skipped, descriptions cut at 1000, duplicates (case-insensitive) dropped. A bad
  `characters` field never fails a plan that has usable scenes.
- **The server holds the images of at most 32 characters per login**, oldest out first — a
  bound on memory; several plans in one session each keep theirs until then.
- **A scene that brings an image of its own is a `400` on every provider** (`medias`, `media`,
  `mediaId`, `media_id`, `mediaIds`, `imageUrl`, `image_url`, `image`, `providerOptions`),
  rather than a field silently ignored. `characters` on a batch by key is a `400` too;
  `/generate` by key still ignores unknown request fields as it always did.
- **A changed login keeps nothing** (`409`): images made while someone logged out and in again
  belong to the first account and are not stored for the second.
- **No image quote.** `estimate_image_cost` exists but its arguments were not in the brief's
  live facts; guessing them is what the brief forbids. The UI says credits are spent and shows
  no number for images. The video quote is asked per clip length **and number of reference
  images**, in case references change the price.
- **Thumbnails load straight from Higgsfield's address**, with `referrerpolicy="no-referrer"`,
  not through the ViVid server — no image proxy was added.
- **The system prompt's JSON example shows the top-level `characters` list but not the
  per-scene array** — that is asked for in a rule line. The existing test holds the prompt to
  17 lines and to its last line, and was left as it is.

## 2026-12-30 — The storyboard is written by a local LLM, with a character bible; the mechanical cut leaves the UI (brief 024)

Owner decisions, verbatim: 「不要再機械式的分鏡了…各個分段兜在一起的時候人物都會變化」, and for
「分析腳本找出人物」 he chose **本機 LLM（免 key）**. Two phases; this is the first. Frozen in the
brief:

- **A local LLM writes the plan.** "製作影片" sends `POST /split` with
  `{ text, llm: { baseUrl, model, apiKey: "" }, mature }` — the route and its prompt already
  existed (`style` + one self-contained prompt per scene, each repeating the descriptors of
  the characters in it). **The server is not changed.** No new provider, endpoint, key field
  or dependency.
- **「分鏡：本機 LLM」 in the settings**: `#llmBaseUrl` and `#llmModel`, defaults
  `http://127.0.0.1:11434/v1` and a small local instruct model, with a note that the endpoint
  must be on this machine (loopback only, no key) and the model already running.
- **The character bible is reviewed first.** `plan.style` is shown above the scene list as
  「角色設定（每鏡會重複這些描述）」 before anything is generated. The scene count is the
  LLM's (3–12), not 20.
- **懶人／機械切段 is no longer an option in the UI.** The helpers and `POST /split-lazy` stay
  in the code, unused by the product path.
- **No silent fallback.** Endpoint down, non-loopback URL, bad JSON, timeout: a concrete
  error in `#chapterStatus` and a pointer to the settings block. Never `/split-lazy` instead.
- **Phase 1 spends nothing**: no image generation, no Higgsfield credit for the plan.
  Character reference images are phase 2 (brief 025), after the owner has seen the bible.
- **Unchanged on purpose:** `/batches`, credits, the Higgsfield routes, the side panel's
  chrome, `LAZY_*`, per-scene duration (brief 023), bulk retry.

Calls the coding agent made where the brief was silent or could not be followed to the letter
(for the owner to confirm or overturn — details in the brief 024 run report):

- **`llmBaseUrl` and `llmModel` were un-retired.** The brief says the two ids "are already in
  `PERSISTED`"; they were in `RETIRED_KEYS` — deleted from storage on every open since brief
  018. They are now in `SETTINGS_FIELDS` and out of `RETIRED_KEYS`. `llmApiKey` and
  `llmMature` stay retired: a key left by an old install is still deleted and never sent.
- **A stored address that is not this machine is shown and refused, not replaced.** An
  install that kept a cloud `llmBaseUrl` from before brief 018 gets it back in the field as
  typed; "製作影片" then fails with 「分鏡的 LLM 必須在這台機器上…」 and sends nothing. Silently
  swapping in the default would hide what the field says.
- **The default model is `qwen2.5:7b-instruct`** — "a small local instruct model" was all the
  brief said. It is a guess; nothing checked that it is on the owner's machine. The 35B
  default of the Spark track (`LOCAL_LLM_MODEL`) was not used: it is not small.
- **`mature` is always `"adapt"`**, with no switch. The brief shows `mature` in the body and
  names no value; "adapt" is the server's default and what Higgsfield's moderation tolerates.
- **`apiKey: ""` is sent, literally** — the frozen decision's wording. The contract's "no
  apiKey" is read as "no key": the server treats the empty string as keyless and sends the LLM
  no `Authorization` header.
- **The scenes are no longer sized by the model's prompt limit** (brief 022). That sizing was
  an argument of the mechanical cut; the LLM writes prompts of its own length and nothing
  checks them against `promptMax`. The model note keeps the limit and drops the sentence
  about filling scenes to it. No `/mcp/models` request is made when a plan is made.
- **`style` is display-only.** It is kept with the draft and shown again on reopening; it is
  not appended to prompts and not sent to Higgsfield — each prompt already carries the
  descriptions, and appending it would be the coding agent rewriting the LLM's prompts.
- **A failed re-plan keeps the plan that was there.** The error replaces the status line; the
  scenes and the bible are untouched.
- **Two pointers, not one.** A failure of the LLM (an HTTP status from `/split`, or a refused
  address) points at 「分鏡：本機 LLM」; a ViVid server that does not answer, or answers `200`
  with no scenes, points at the Server URL — sending the owner to the LLM fields for a dead
  ViVid server would be wrong. Both end with 「ViVid 不會改用機械切段。」

## 2026-12-30 — ViVid lives in Chrome's side panel; a scene is sized by the model's own prompt limit (brief 022)

Owner decisions, verbatim: 「我說的分頁是 group 那種（像是 claude in chrome 插件的效果）」 — the
**side panel**, beside the page; the full tab of brief 020 was a misreading and is replaced.
And 「一定是切20段嗎？應該是看內容判斷要幾段吧？盡量每段都塞滿上限連貫性比較好？」, corrected
mid-run to: it is about the **generation input character cap, not seconds**, and
「要看higgsfield的上限吧」 — read the cap from Higgsfield, do not hardcode the 2000 of his
example. Frozen in the brief:

- **Side panel.** `side_panel.default_path: app.html`, permissions `sidePanel` and `tabs`, no
  `action.default_popup`, a service worker whose only job is
  `setPanelBehavior({openPanelOnActionClick: true})`. `app.html` keeps its ids and storage
  keys and gets narrow-panel CSS. `popup.html` stays as an unreferenced file. No tab-group code.
- **The page to read is the active tab, by host permission — not `activeTab`.** The panel
  queries the active tab (on load, `tabs.onActivated`, `tabs.onUpdated`) and requests the
  optional host permission for that tab's origin before scripting it. `sourceTab` is a
  fallback only.
- **The cap comes from `models_explore`.** `promptMax` = the `max` of the model's `prompt`
  parameter; `GET /mcp/models` passes it on; the panel sends
  `charsPerScene = promptMax − (what is appended to every scene)`. No metadata or no login →
  nothing is sent and the server keeps 240. `charsPerScene` may now be up to 52 000.
- **Scenes are filled before the next one opens** (`chunkText`); short text is not padded.
- **Unchanged on purpose:** the clip length (5 s default), the 20-scene plan and its warning,
  one `POST /batches`, credits, bulk retry. No automatic multi-batch.

Calls the coding agent made where the brief was silent or could not be followed to the letter
(for the owner to confirm or overturn — details in the brief 022 run report):

- **`auto` uses the smallest listed limit.** The brief says "`auto` → the default's", but the
  server's default *is* `auto` — Higgsfield picks the model, so there is no one limit to read.
  The panel takes the smallest `promptMax` any listed model reports (a prompt that fits it
  fits whichever is picked), or the limit of a list entry named `auto` if there is one. With
  an 800-character model in the account's list, `auto` therefore plans 615-character scenes;
  picking a model by name is how to get its own, larger limit.
- **185 is subtracted, not 183.** The brief says `promptMax − LAZY_SHOT_SUFFIX.length`; the
  server also puts a blank line (2 characters) between the text and the suffix, so sizing by
  the suffix alone leaves a full prompt 2 over the cap (pinned by a server test). The panel
  subtracts `LAZY_PROMPT_OVERHEAD` (185).
- **The limit is read when a plan is made, not only when the settings are opened.** One
  `GET /mcp/models` goes out before each `POST /split-lazy` (the server answers from its
  5-minute cache), so a plan made without ever opening the settings is still sized — and the
  first plan after a logout is not sized by a stale list.
- **`https://*/*` joined the optional host permissions.** Requesting a page's own host needs
  it listed as optional; before, only `http://*/*` was (for a remote server). Nothing is
  granted up front: `host_permissions` is still this machine only.
- **`activeTab` stays in the manifest** although the panel does not use it: the brief did not
  ask for its removal and the unreferenced launcher code was written against it.
- **A paragraph break no longer closes a scene that has room.** A consequence of "fill before
  the next opens": a short heading (`第2幕。`) can end the scene before it instead of opening
  its own. Flagged as a follow-up in the report rather than changed.

## 2026-12-30 — The popup is a launcher; the full page holds the flow and the login's tools (brief 020)

Owner decision, verbatim: 「一次做完吧」 — the full-page shell and the Higgsfield tool controls
in one milestone. Frozen in the brief:

- **Popup = launcher.** `popup.html` shows the connection and the login, 「開啟完整介面」 and ⚙.
  The two cards and the settings live in `app.html`, a tab of its own (also the options page:
  `options_ui` → `app.html#settings`, `open_in_tab`). Both load the same `popup.js`; nothing
  is duplicated. A generation is polled by the tab, so the popup closing does not end it.
- **Model**: a select filled from `models_explore` (`{action: "list", type: "video"}`),
  default `auto`. The server checks the id against the list it read for this login (kept 5
  minutes) and refuses any other — brief 019's rule stands: nothing of the caller's reaches
  the tool unchecked, and `providerOptions` is still not passed on.
- **Batch**: by login, `/batches` uses `generate_video_batch`, 12 clips to a call at most;
  jobs are matched to scenes by `index`; no scene may be dropped silently. Other providers and
  the API key keep the serial path.
- **Credits, not USD**: `POST /quote` → `estimate_video_cost`, `GET /credits` → `balance`;
  shown as 「預計 X credits／剩餘 Y」 next to 「費用以 Higgsfield 帳單為準」. A quote submits
  nothing. A balance below the quote warns and does not block; nothing is ever purchased.
- **Character reference image**: one image (`image/*`, ≤ 10 MB) → `media_upload`, PUT,
  `media_confirm` → a media id held in the server's memory for the login. Generations send
  `params.medias: [{value: media_id, role: "image"}]` — never a URL. No bytes on disk; gone on
  logout.
- **Deferred to brief 022**: the LLM-dependent presets (`/character-sheet`, `/video-montage`,
  `/short-drama`).

Calls the coding agent made where the brief was silent or could not be followed to the letter
(for the owner to confirm or overturn — details in the brief 020 run report):

- **Tool shapes are guesses.** The brief points to brief 019 for the tool list, but 019
  recorded only `generate_video` and `jobs_wait`. The six new tools are spoken from one table
  (`TOOL_ARGUMENTS`) and read leniently; they must be checked against `GET /mcp/tools` before
  the first live use.
- **Fallback only when the batch tool does not exist.** A brief 019 server test (not this
  brief's to edit) pins a 5-scene login batch as five `generate_video` calls against an MCP
  stand-in with no batch tool. So: "the MCP server says there is no such tool" → the scenes go
  one by one; a refusal or a bad argument does **not** fall back — it fails those scenes with
  the reason, since retrying clip by clip could bill twice.
- **Which page is grabbed.** The full page is a tab, so "the active tab" is itself. The
  launcher records the tab it was opened on (`sourceTab` in `chrome.storage.local`) and the
  full page grabs from that one.
- **Route names**: `GET /mcp/models`, `POST /quote`, `GET /credits`, `GET|POST|DELETE
  /character`; the choice travels in the body as `account: {model?, image?}`, sent only when
  it is not the default — a default request is byte-for-byte what brief 019 sent.
- **A regenerated scene keeps its batch's model and image — but not across logins**: after a
  logout the media id is not sent for the next login.
- **The quote assumes a clip's cost does not depend on its words**: one estimate per distinct
  clip length, multiplied.

## 2026-12-30 — Logged in means no API key: generation goes through the account's MCP session

The owner's problem (brief 019), verbatim: 「我登入了為什麼強制輸入 API token」. Brief 017 built
the login and brief 018 the Higgsfield-only popup, but clips were still made with
`keyId:secret`. Decided by the owner and frozen in the brief:

- **A second Higgsfield adapter, `higgsfield-mcp`** (`packages/providers/src/higgsfield-mcp.ts`),
  implements the unchanged `VideoProvider` contract through MCP `tools/call` — two tools only,
  `generate_video` and `jobs_wait`; no `show_generations`, no widgets. The API-key adapter
  `higgsfield` stays, as the fallback. `types.ts` was not touched.
- **Which one a request gets is decided by the server**: a `higgsfield` request with a
  `keyId:secret` → the API-key adapter; without one, while the in-memory OAuth session is
  authenticated → `higgsfield-mcp`, with a bearer token read (and refreshed when due) just
  before each call. The token is never logged, never persisted and never part of a job.
- **The mapping**: `submit()` → `generate_video` with `params: { model: "auto", prompt,
  duration, aspect_ratio: "16:9" }` (no resolution: the tool has none); job id =
  `results[0].id`; `poll()` → `jobs_wait` for that one job, `timeout_seconds: 0`, with the
  tool's `wait_args` when it gives them and `{ jobs: [{ index: 0, job_id }] }` when it does
  not; `completed` → `succeeded` + `videoUrl = result_url`; `failed` / `nsfw` / `ip_detected`
  / `canceled` → `failed` + `error`, never a throw; the queue and pipeline states → `queued`
  / `running`; `lookup_failed` is a transport error. `fetch()` downloads `result_url` over
  https without the bearer, under the API-key adapter's URL and redirect rule.
- **The popup** asks `/auth/status` right before every generation. Logged in → no credential
  is required and none is sent, even when one is still saved: **a stale saved key does not
  override an active login** — logging out is how the key takes over. Not logged in → the
  saved credential, as before. Neither → nothing is sent, and the settings say
  「請先登入 Higgsfield，或輸入 API key（keyId:secret）」, which replaces 「還沒有 Higgsfield
  憑證…」. The API-key field stays, labelled as the fallback.
- **Cost** stays 「費用以 Higgsfield 帳單為準」: the MCP tools quote credits, not USD, and no
  price is made of them.
- **No live MCP generation was made while building this** — no owner token on the build
  machine, no key, no spend. The tests run against a mocked MCP server on loopback.

Calls the coding agent made where the brief was silent — each is one small change to undo, and
the run report says where:

- *Generation by login is for this machine only*, by the same rule as the account routes (a
  loopback caller naming a loopback host): once a keyless request can spend the owner's
  credits, a server opened to a LAN must not lend the account out. From another machine a
  keyless request is refused as before, and the API credential is the way.
- *Among browser callers, only the extension and the server's own page* are lent the account;
  a page served from another local port is not (it can still use the server with a key, as
  before). **Still open, and the owner's call:** the server cannot tell ViVid's popup from any
  other installed extension, nor from a program on the machine — while a login is held, either
  can spend the account's credits with one keyless request. Closing that needs a pairing
  secret between popup and server (or a pinned extension id): a product change, not made here.
- *A generation by login takes only the mapping's fields from `POST /generate`* — prompt,
  `durationSec`, `aspectRatio`; the model is always `auto` and `providerOptions` is not passed
  on. The escape hatch stays with requests that bring their own key.
- *`higgsfield-mcp` is not a provider a request can name*, and `/health` does not list it
  (the brief freezes `/health`). The job's answer does carry `provider: "higgsfield-mcp"`, so
  what generated a clip is visible.
- *The adapter passes `VideoRequest.model` through* as `params.model` (the contract's "provider
  specific model id"); it is the server that always asks for `auto` on this path — the popup
  names the API's Wan 3.0 model, which the MCP tool does not know.
- *`generate_video` is never sent twice.* It has no idempotency key, so a call that got no
  answer is reported as "may or may not have been accepted" instead of being repeated. A
  refusal by the tool itself (`isError`, or an `error` with no result) is a failed scene with
  Higgsfield's reason, not a 5xx.
- *A status the adapter has no name for* counts as `running` while `jobs_wait` itself says
  `all_terminal: false`, and is an error otherwise — a new pipeline stage on Higgsfield's side
  should not break a batch that is still generating.
- *A job that has ended is not asked about again* (`poll()` returns it as it is): nothing
  about it can change, there is no cost to settle, and a later `lookup_failed` must not turn
  a finished clip into an error.
- **Not done, and why**: the server's answer to a keyless `higgsfield` request *without* a
  login is still `400 apiKey must be a non-empty string`, not the brief's Chinese sentence —
  `apps/server/test/higgsfield.test.ts` pins that text and is outside what brief 019 may
  touch. The popup never sends such a request (it shows the sentence itself), and the server
  does say the sentence where no pin exists: when a login ends under a generation that was
  using it. The run report has the three-line change that would move the server's 400 too.

## 2026-12-29 — The popup is Higgsfield-only; the other providers stay in the code, hidden from the product UI

The owner's decision (brief 018), verbatim: 「有錯誤 而且感覺有點亂 / 先把 pika, fal 先砍掉 /
只留 higgsfield 相關的（API key 也是）。」 The error in the owner's screenshot came from the
local path — the server asking a local Ollama (`GET http://127.0.0.1:11434/api/ps`) to unload
its model before a local batch, on a machine with no Ollama.

- **The popup has one path**: 抓出文本 → 分鏡 (`/split-lazy`) → 製作影片 → 確認 → 生成 → 拼接／
  下載, with Higgsfield as the only provider. Removed from it: the provider select and the
  model field, the video key pika and fal shared, the local provider with its notes, its
  model loader (Hugging Face link) and "全本機模式", 分鏡方式 and every text-LLM setting (base
  URL, model, key, presets, 18+ 段落處理), and every estimate in dollars or minutes. The
  confirm step says `N 段・費用以 Higgsfield 帳單為準` and nothing else — never `$0`.
- **Kept**: Higgsfield 帳號 (login / status / logout) first, as the primary way in; one
  **Higgsfield API 憑證（keyId:secret）** field right after it as the fallback — and, until
  the login can generate (brief 019), the way clips are actually made; the note on how scenes
  are cut and what happens to 18+ text; the server URL; seconds per clip and resolution;
  "快速單支".
- **Retained in the code, hidden from the product UI**: the fal, Pika and ComfyUI adapters and
  their tests, the server routes (`/generate` and `/batches` for every provider, `/split`,
  `/models`, the LLM unload), the installer, and — in `apps/extension/api.js` — the client
  functions and rules that went with them. `popup.js` imports none of those (a test holds it
  to that). The swappable-provider architecture is unchanged: bringing a provider back is a
  popup change. `/health`, `POST /generate`, `/batches`, `/split`, `/split-lazy`, the `Job`
  contract and `types.ts` were not touched.
- **An old install does not keep the broken path.** The provider is not a setting any more, so
  nothing stored can select another one: a saved `comfy`, a saved local model, a saved 智慧
  mode and a saved LLM are not read. The popup deletes those entries from
  `chrome.storage.local` on opening (as brief 010 did for the translation card): `provider`,
  `model`, `splitMode`, `llmBaseUrl`, `llmModel`, `llmMature` — and the two keys that no field
  can show or clear any more, `apiKey` (pika / fal) and `llmApiKey`. *Deleting, rather than
  only ignoring, is the coding agent's reading of "ignored": a key in plain text with no way
  left to see or remove it is worse than re-pasting it if the choice ever returns. It is one
  list (`RETIRED_KEYS` in `api.js`) if the owner wants the two keys left alone.*
- **The LLM split is gone from the popup altogether, cloud LLMs included** — not only the
  local one. The brief names the "local LLM base/model/key" fields; they are the same fields a
  cloud LLM used, the keep-list has only 懶人分鏡, and the owner asked for Higgsfield's key
  alone. `/split` stays on the server.
- This replaces, for the popup: "pika is the default provider" and the provider list of the
  2026-12-15 and 2026-12-16 entries; "分鏡方式: 懶人 or 智慧" of the lazy-mode entry (there is one
  way now); and "the six existing `chrome.storage.local` key names are kept" of 2026-12-15 —
  of those six only `serverUrl` is still a setting.
- Not part of this decision: generating through the Higgsfield account (MCP `tools/call`).
  That is brief 019, and it needs the live tool list from the owner first.

## 2026-12-29 — Higgsfield account login: OAuth 2.1 + PKCE as a CIMD public client, tokens in the server's memory

The owner's decision (brief 017): 「OAuth 為主＋懶人模式」 — the account login is the main way in;
this entry is its plumbing. It takes back "MCP account login is deferred" from the entry of
the same day below. Generation through the account came with brief 019 (the 2026-12-30 entry
above).

- **The client is a URL, not a registration.** `client_id` =
  `https://bo2970.github.io/vi-vid/.well-known/higgsfield-client.json` — a Client ID Metadata
  Document, served by GitHub Pages from `docs/.well-known/` on `main`. Frozen content:
  `client_name` `ViVid`, `client_uri` the repo URL, one redirect URI
  `http://127.0.0.1:8787/oauth/callback`, grants `authorization_code` + `refresh_token`,
  `token_endpoint_auth_method: none`. **The URL never changes**: a different URL is a different
  client, and every login made under the old one is orphaned.
- **A public client: no secret anywhere.** Authorization code + PKCE (`S256`), a single-use
  `state` kept 10 minutes, loopback redirect. Nothing in the repo, the extension or the server
  is a credential of ViVid's own.
- **The server holds the login; the browser never sees a token.** `/auth/start`,
  `/oauth/callback`, `/auth/status` (`{authenticated, expiresAt?}`), `/auth/logout`. Tokens are
  in memory only — never on disk, in a log, in an error, in a URL or in a response. **A server
  restart means logging in again**; that is the accepted cost of not storing them.
- **One machine.** The redirect URI is fixed, so the login works only with the server on
  `127.0.0.1:8787` next to the browser. The account routes also refuse any caller that is not
  on the loopback interface, or that reached the server under a non-loopback host name: a
  server opened to a LAN lends out generation (as before), never the account. Added by the
  builder, not asked for by the brief — recorded here so it can be overruled.
- **On this machine, the account is as open as the server.** "CORS allowlist applies" means
  any Chrome extension and any page served from `127.0.0.1` / `localhost` can start a login,
  read the tool list or log out — the same callers that can already spend a pasted key's
  money through `/generate`. Accepted as the frozen design of brief 017; narrowing it to
  ViVid's own extension needs a fixed extension id (a `key` in `manifest.json`) or a shared
  secret, and is not built.
- **A logout always wins.** A login or a refresh that was in flight when the user logged out
  does not bring the login back: what arrives late is revoked, not kept.
- **Endpoints are discovered, not hard-coded.** Read from
  `https://higgsfield.ai/_clerk/.well-known/oauth-authorization-server` when a login starts;
  `https` only, `S256` required. Scopes `openid email offline_access` (less any the document
  does not list), `resource` `https://mcp.higgsfield.ai/mcp`. The scope set is the builder's
  reading of the brief, **not verified** against what the MCP server demands.
- **Zero dependencies still.** OAuth and MCP are a few hundred lines on `fetch` and
  `node:crypto`; no SDK.
- **The API credential stays.** `keyId:secret` is the fallback and, until brief 018, the only
  way a clip is made. The default provider is still `pika`.
- **MCP: look, don't touch.** `GET /mcp/tools` runs `initialize` + `tools/list` against
  `https://mcp.higgsfield.ai/mcp` and returns both answers as sent. No `tools/call`: nothing is
  generated or spent by it. What it prints after the owner's first real login is the input of
  brief 018.
- **Not verified**: no real login was made. Whether Higgsfield accepts this client document,
  this redirect, these scopes and this `resource` is known only after the owner's manual gate
  (brief 017 report).
- **Open, for the owner:** (1) GitHub Pages builds `/docs` with Jekyll, which skips
  `.well-known`: the document is not served until `docs/.nojekyll` (or a `_config.yml`
  `include`) exists. (2) Pages for this private repo is public: everything under `docs/` —
  briefs, decisions, research — is readable by anyone at `https://bo2970.github.io/vi-vid/…`.
  Both are in the brief 017 report.

## 2026-12-29 — Lazy mode: the default scene plan needs no LLM and no key

The owner's decision (brief 016), verbatim: 「OAuth 為主＋懶人模式。分鏡服務盡量也調用 higgsfield，
沒有的話…看看有沒有可以在 webGPU 上跑的本地小模型（不用額外輸入 key）。」

- **Storyboarding stays ours.** Higgsfield's public API has no text→storyboard endpoint: every
  documented generation endpoint takes one `prompt` and returns one shot. So the scene plan is
  made by this server.
- **Lazy mode (懶人) is the keyless path, and the default of a fresh install.**
  `POST /split-lazy {text, maxScenes?, charsPerScene?}` answers in the shape of `/split`, with
  no LLM call, no key and no network call. The text is cut mechanically — paragraph breaks
  first, then sentence boundaries, then a hard limit — into chunks of about 240 characters per
  5-second clip, at most 24 scenes; each prompt is the chunk plus a fixed description of the
  shot. The source language is kept: no translation.
- **智慧 (the LLM path, `/split`) stays as it is** and is a choice in the settings (分鏡方式).
  An install that had stored anything before the setting existed starts on 智慧 and keeps its
  LLM setup until the user switches. In 懶人 no LLM key field is shown and no LLM key is sent
  anywhere.
- **Explicit text is passed through, not rewritten.** Lazy mode has no model to adapt a
  passage with, and silently altering 18+ text is ruled out. A provider's moderation may
  refuse such a clip (Higgsfield: `nsfw`, not billed); the popup and the README say so plainly.
- **The provider choice is untouched.** Higgsfield, pika, fal and the local provider all take
  a lazy plan through the existing batch → confirm → stitch flow; `/split`, the `Job` shape
  and the batch contract did not change.
- **WebGPU small-model storyboarding is deferred to brief 018**: it needs a browser-side
  dependency, which needs the owner's agreement first. "OAuth 為主" (account login instead of
  a pasted key) is not part of brief 016 either.
- **Open, for the owner:** `/split-lazy` caps at 24 scenes but one `/batches` request takes
  20. The popup therefore asks for 20. Either number can move to match the other; which one is
  a cost decision (brief 016 report, "Contradictions" 1).

## 2026-12-29 — Generation goes through the Higgsfield API; the local track is not the product direction

The owner's decision (brief 015), verbatim: 「API 吧。」

- **The DGX Spark / local-stack track (brief 014, and 013 under it) is cancelled as a product
  direction.** Its code and commits stay — nothing is reverted, and the `comfy` provider, the
  local LLM path and the installer keep working as documented — but nothing further is built
  on it, and the entries of 2026-12-16 below describe an option, not where the product goes.
- **Video generation goes through the Higgsfield API, BYOK.** The extension still grabs the
  text and the server still splits it into scenes; each scene prompt is sent to Higgsfield.
  One provider, one endpoint: id `higgsfield`,
  `POST https://api.higgsfield.ai/alibaba/wan-3.0/text-to-video` (Wan 3.0 text-to-video:
  2–30 s, 480p / 720p / 1080p). No other Higgsfield model is offered.
- **The key is the user's own, as one string `KEY_ID:KEY_SECRET`,** entered in the popup in a
  setting of its own and passed through the existing `apiKey` channel. Only the Node server
  calls Higgsfield (`Authorization: Key KEY_ID:KEY_SECRET`): Higgsfield's docs forbid using
  the secret from a browser or a mobile app. This is the BYOK decision of 2026-12-02 applied
  to one more provider — the server holds no operator key.
- **MCP account login is deferred.** Driving Higgsfield through a logged-in account (the MCP
  route) instead of an API key is explicitly out of scope: not built, not designed, and to be
  decided again if it comes back.
- **The `Job` contract is unchanged.** `nsfw` (moderation refused it; not billed) and
  `canceled` map to `failed` with a reason, like any other job-level failure.
- **One idempotency key per intended generation.** Made before the POST, sent as
  `Idempotency-Key`, kept in `job.raw`. A submit that got no answer is retried with the same
  key; a `422` saying the key was used with different parameters is an error, never a reason
  to make a new key.
- **No cost figure for this provider.** The API reports none in its status payload, so
  `reportsCost` is `false`, a job has no `costUsd`, and the popup shows
  「費用以 Higgsfield 帳單為準」 where an estimate or a cost would be. A number is not invented —
  not even from a list price.
- **The default provider stays `pika`.** Higgsfield is a choice in the settings, like the
  local provider was.

## 2026-12-16 — Zero keys: one machine, a local LLM, models by link, no built-in uncensored model

The owner's direction (brief 014), verbatim: 「好。露骨原文有沒有可以繞過的未審查版？」 — approving
the fully local plan and asking for the option of an unfiltered model for explicit source text.

- **One machine, no LAN.** Browser + extension, the Node server, ComfyUI and the local LLM all
  run on the Spark; everything listens on `127.0.0.1`. No `HOST=0.0.0.0`, no token, no SSH
  tunnel in the data path. This supersedes the remote placement of the entry below as the
  default (it still works, and its consequences still apply to it).
- **Zero keys on the local path.** A text LLM on this machine needs no key: for a loopback
  base URL (`127.x.x.x`, `localhost`, `[::1]` — by the host as written) the server accepts an
  omitted or empty `llm.apiKey` and sends no `Authorization` header, and the popup shows no
  key field and sends no key. Any other base URL still requires one: cloud stays BYOK
  (2026-12-02 below is unchanged for it). The `comfy` provider never had a key.
- **Local LLM default: Qwen4-35B-A3B, 3-bit, through Ollama's `/v1`.** Chosen like the Wan2.2
  video default, on the measurements in `docs/research/`. Those were taken with the MLX build
  on a Mac; on the Spark the default id is the 3-bit GGUF
  `hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q3_K_XL`, **not yet verified to load in Ollama** — the
  documented fallback is Ollama's own 4-bit tag. The model id is a setting, not a constant.
  A fresh install defaults to the local LLM; an install that already holds an LLM key stays
  on its cloud service. The video provider's default is still `pika`; "全本機模式" switches
  both in one click.
- **No hardcoded uncensored model.** ViVid does not ship, pin, recommend or download one, and
  no such model is named in the code, the installer or the UI. What exists instead: the
  model id and base URL are the user's to set, and `mature: "off"` ("忠實呈現") leaves the
  implied-moment rule out of the prompt. Documented with it: local open weights have no
  provider moderation, and the legal and ethical responsibility for the content is the user's.
  `mature: "adapt"` stays the default.
- **Models by Hugging Face link, from a whitelist.** A pasted link selects a supported family
  (today only Wan2.2 TI2V-5B fp16); what is fetched and where it is written come from the
  whitelist, never from the link. Sizes are the whitelisted files' own (18.1 GB), not a sum
  over the repository. Progress and ETA are shown, a download can be cancelled and resumed,
  and a file that is already there is never fetched again. Generating never downloads.
- **Memory orchestration is mandatory.** One pool, no clean out-of-memory: before any local
  generation the server unloads the local LLM (Ollama `keep_alive: 0`, confirmed through
  `/api/ps`; a configurable POST for other servers) and **refuses to generate when it cannot
  confirm it**. While local clips render, a scene plan from a local LLM is refused. This goes
  one step past the brief's "before a batch" (single clips and regenerated scenes too) — the
  same reasoning applies to them. The reverse holds as well: while a local scene plan is
  being made, local generation is refused rather than unloading the LLM under it. A clip
  ComfyUI has started counts as running until it ends, even after its scene was deleted.
- **A local LLM is not called through Node's `fetch`.** `fetch` gives up after 300 s without
  response headers, whatever deadline is set, and a local model can take longer than that for
  one chapter. A plain-http LLM on this machine is reached with `node:http` (no new
  dependency); the 10-minute deadline is then the one that applies. Cloud LLMs are unchanged.
- **One installer, untested.** `scripts/spark-install.sh` follows NVIDIA's playbooks (a venv,
  not a container — that is what the ComfyUI playbook is). It was not run on a Spark.
- **Not verified**: nothing was installed, downloaded or generated while building this. The
  first Spark run records, for a neutral, an explicit and a long text: plan or no plan,
  refusal or not, time, peak memory. See `docs/briefs/014-zero-key-local-report.md`.

## 2026-12-16 — Local generation runs on the DGX Spark, through ComfyUI

The owner's decisions (brief 013), verbatim: model tier 「Wan2.2 TI2V-5B fp16（720p 畫質較好，
5s ≈14min）」; placement 「直接在 DGX Spark 上跑，插件的 Server URL 指向 Spark（推薦）」.
Diffusers.js was inspiration only and is not integrated; brief 012 is superseded.

- **Where the compute is**: the existing Node server runs on the Spark next to ComfyUI; the
  extension's Server URL points at it. A new provider adapter, `comfy`, speaks ComfyUI's HTTP
  API behind the same `Job` contract. Nothing runs in the browser. The cloud BYOK path is
  unchanged and stays the default; local is an explicit provider choice in the settings.
- **Quality tier**: Wan2.2 TI2V-5B **fp16** at 1280×704, 121 frames, 24 fps, 30 steps, with
  the **fp8** text encoder (`umt5_xxl_fp8_e4m3fn_scaled`) — not an int8 one (black frames).
  About 14 minutes per 5 s clip on the Spark, so a chapter takes hours.
- **One job at a time**: the GB10 has one unified memory pool and no clean out-of-memory —
  it freezes. The adapter keeps its own queue and gives ComfyUI the next prompt only when
  ComfyUI is idle and `/system_stats` reports enough free memory (default 32 GiB, configurable,
  not yet measured); otherwise the scene fails with a reason. A local batch is never fanned out.
- **Time is the spend**: the confirm step shows `本機・$0・預估時間（估計）：N 段 × 約 M 分鐘 ≈ 總時間`
  and still nothing starts before "開始生成". The figures come from two public benchmark
  points (49 frames ≈ 330 s, 121 frames ≈ 848 s, warm) and are always labelled 估計.
- **Host access is asked for, one host at a time**: the manifest keeps `127.0.0.1` and
  `localhost` and lists `http://*/*` only under `optional_host_permissions`; "檢查連線" requests
  the single host of the Server URL. Brief 013 expected a static `http://*/*`; this is the
  narrower reading of its "minimum" (the static line is the documented fallback).
- **Consequences accepted for now**: the server on the Spark listens on the LAN without a
  login, and text, prompts and the LLM key cross the LAN in clear `http`. An SSH tunnel
  avoids both and is documented as the alternative. A login for the server is an open
  decision for the owner. A clip ComfyUI has started cannot be interrupted from ViVid; only
  scenes still waiting are dropped (at most 40 wait at once).
- **Not verified**: nothing was generated and no model downloaded while building this; the
  owner runs the first real trial. See `docs/briefs/013-local-spark-report.md`.

## 2026-12-16 — Project scope includes local-model video generation

Owner: 「之後這個專案不止開發插件也要嘗試用本地端模型生成影片」 and 「把這個 folder `~/video-lab/` 的內容也涵蓋進去」. Both notes were imported verbatim into
`docs/research/`; the iPad/KVM note is adjacent hardware context, not part of ViVid's product
path.

- Cloud BYOK (Pika/fal) stays the shipped route. A `local` provider is a future alternative
  behind the same `Job` contract — see brief 011. (Implemented later the same day as the
  `comfy` provider: the entry above.)
- Measured context: FastMetal-5B ≈ 11 s compute per finished second (volume tier, weak cross-shot
  consistency → first-frame anchoring); H3 Trim INT6 ≈ 10.4 min for a 5.17 s clip with native
  audio (quality tier); Qwen4 3-bit storyboards at 76 tok/s but its alignment can append a refusal
  to explicit text. Local weights have no prompt moderation; the operator owns 18+ responsibility.
- Scene-splitting default (2026-12-16): **Qwen4-35B-A3B 3-bit** via an Ollama-compatible local
  endpoint, chosen like the Wan2.2 video default. Measured on our 36 GB box: 76.4 tok/s,
  24.6 GB peak, coherent zh-Hant, usable 4-shot storyboard JSON. It appended a canned refusal
  after an explicit-source plan — keep `mature: "adapt"` default, and let the owner override
  the model id + `mature: "off"` for unfiltered backends.
- Owner decisions needed before implementation: which machine runs inference, which tier first
  (volume vs quality), where it appears in the UI, and who manages 18–33 GB model storage.

## 2026-12-16 — Translation is removed; the popup is two functions

The owner's decision: 「算了 翻譯拿掉好了 感覺網頁都已經有翻譯的功能了」 (brief 010). Web pages
and browsers already translate, so ViVid does not: the product is **① 抓出文本 → ② 製作影片**.

- This reverses the middle card of the 2026-12-15 decision below, one day after it shipped
  (brief 009). It is removed, not hidden: the card, the client code, `POST /translate` (now a
  `404`), the target-language settings and their tests are gone.
- What brief 009 added besides that card stays: the settings view behind the gear, the
  paragraph-preserving grab, and the server's shared chat-call helper (scene splitting uses it).
- The popup deletes what the card kept in `chrome.storage.local` (`translationDraft`,
  `defaultTargetLang`) the next time it opens. The other stored keys keep their names.
- This is the one time the server API shrank. Update the popup and the server together.

## 2026-12-15 — The popup is a short flow of cards; everything else is settings

The owner's direction: 「簡化成三個功能 1. 抓出文本 2. 翻譯 3. 製作影片 … API key 的應該藏到
setting 裡，說不定之後就抽象成儲值消費，不用管後面的model是什麼」 (brief 009). The second of
those three functions was removed the next day (above); the rest of the decision stands, and
is written here as it now applies.

- One sequential flow of cards sharing one text — ① 抓出文本 → ② 製作影片 — no tabs. A gear
  opens the settings **inside the same popup**; there is no options page.
- The main view keeps the text, the cost estimate and status. Server URL, both keys, provider,
  model, duration, resolution, the LLM's base URL and model and 18+ handling are settings; the
  model-related ones sit under 進階. The main view never names a model: the seam for a later
  stored-value product, where the user does not need to know what runs underneath. Stored
  value itself is not built — it would need a hosted server, accounts and an operator key,
  i.e. it replaces the BYOK decision below and gets its own milestone.
- 製作影片 defaults to the whole chapter (split → batch → stitch). "快速單支" stays: the only
  path that needs no LLM key, and the cheapest demo. The scene plan stays editable but
  collapsed; `N 段・預估 $X → 開始生成` stays visible because it is the only confirmation
  before a spend.
- Hiding a key is not a security claim: keys are stored in plain text in
  `chrome.storage.local` and sent to the configured server. So the settings show a stored key
  as `已儲存 ••••` + last four with a clear button, and the main view names the server's host
  whenever it is not this machine.
- The six existing `chrome.storage.local` key names are kept (element ids are storage keys).

## 2026-12-02 — API keys are BYOK (users bring their own)

Users paste their own provider API keys. The key is used **server-side, per request**: the
extension never calls a provider directly, keys are never committed or logged, and the server
does not hold a shared operator key in v1. Pika's own API documentation requires the same
posture ("a browser application must call Pika through its own authenticated server route").
Adapters accept the key per instance — `new FalProvider({ apiKey })` — so the server can
construct one per user/request.

## 2026-12-02 — Provider order: fal.ai first, Pika second

- `fal.ai` — aggregator; first adapter (brief 001, done).
- `Pika API` (`dev.pika.art`, base `https://api.dev.pika.art`) — second adapter. Also an
  aggregator: Pika's own models (pika-2.5, pika-h3-flex) plus third-party ones (Seedance 2.5,
  Gemini Omni, Wan 3.0, MiniMax H3, …) through one key.
