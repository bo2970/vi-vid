# Brief 022 — side panel UI (Claude-in-Chrome style) + fuller, content-sized scenes

## Owner decisions

- 「我說的分頁是 group 那種（像是 claude in chrome 插件的效果）」 → clarified in this session:
  **Chrome side panel**, pinned to the current page. The v14 full tab was a misread — replace it.
- 「一定是切20段嗎？應該是看內容判斷要幾段吧？盡量每段都塞滿上限連貫性比較好？」
  → the segment count already follows the text (20 is a cap, not a target). The owner then made
  two mid-run corrections: it is **about the generation input character cap, not seconds**, and
  「要看higgsfield的上限吧」 — do not hardcode his 2000-char example. Higgsfield has **no single
  cap**: it is per model (Wan 3.0 documents none, Cinema Studio 4.0 = 10 000, Happy Wan = 25 000,
  some models = 800). The authoritative source is `models_explore`: `parameters[]` carries the
  `prompt` entry with `max`. So read the selected model's prompt max and pack each scene close to
  it. Do **not** change the clip duration default (5 s). The 20-scene batch cap stays (one
  `POST /batches`); text past it still warns. No automatic multi-batch in this brief.

## Frozen decisions — UI

- Manifest: add `"sidePanel": {"default_path": "app.html"}`, `sidePanel` permission, `tabs`
  permission, and a service worker `background.js` that calls
  `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })` on start/install.
  **Remove `action.default_popup`** — the toolbar icon opens/closes the panel, like Claude in
  Chrome. Keep `popup.html` and its launcher code as an unreferenced file (do not delete it;
  existing tests and the computed extension id rely on the path staying put).
- `app.html` is now the side panel document — same two cards, same settings view
  (`app.html#settings` still selects it), same DOM ids/storage keys. Make its CSS responsive for
  a ~400 px panel: single column, no horizontal scroll, textareas usable, buttons reachable.
  The app's 抓取 and generation keep polling while the panel stays open alongside the page.
- **Do not use `activeTab` from the panel** (Chrome only grants it on a direct gesture). The panel
  finds the page to read with `chrome.tabs.query({active:true, currentWindow:true})` on load and
  on `tabs.onActivated`/`onUpdated`; before `chrome.scripting.executeScript`, request the
  optional host permission for that tab's origin (existing `allowServerHost` pattern, generalised).
  If the tab is chrome:// or has no scriptable origin, show the existing 「找不到要抓取的頁面」
  message. Keep `SOURCE_TAB_KEY` as a fallback only, never as the primary path.
- The old 「開啟完整介面」/launcher flow is irrelevant in the panel; do not add tab-group code.

## Frozen decisions — storyboard

- **Read the cap from Higgsfield, never hardcode it.** Extend `HiggsfieldMcpModel` with
  `promptMax?: number`, parsed in `modelsOf()` from the model's `parameters[]` entry whose
  `name` is `"prompt"` (`max` is a number; see the live `models_explore` output schema). The
  server's `GET /mcp/models` already answers `{ default, models: [{ id, purpose }] }` — add
  `promptMax` to each entry, unchanged for models that report none. No extra MCP call: the list
  already carries `parameters`. Cache stays as it is.
- The extension's `refreshTools()` remembers the `promptMax` of the selected model (`auto` → the
  default's). `buildLazySplitBody()` includes `charsPerScene: promptMax - LAZY_SHOT_SUFFIX.length`
  (the cinematic suffix is appended to every scene, so the finished prompt stays under the cap),
  rounded down; when there is no metadata or no login, send nothing and the server keeps today's
  240-char default. Do not add a new input field or a hardcoded 2000.
- Raise `LAZY_CHARS_PER_SCENE_RANGE.max` from 2000 to 52000 (the largest cap in Higgsfield's
  published model docs) so a metadata-derived value is accepted; keep the 240 default. Change
  `chunkText` to **fill to the given cap before a new scene opens**: merge adjacent
  sentence/paragraph pieces while they fit; no short tail scene when it can join the previous
  one. Keep sentence-boundary breaks and the cinematic suffix. Short text yields one/few scenes;
  no padding to 20.
- **Leave #duration at 5 s** — the owner said this is not about seconds. No charge or live call.
- Keep 20 scenes maximum, the `maxScenes: LAZY_PLAN_SCENES + 1` truncation flag and the existing
  warning text. Update server/provider/extension tests for metadata parsing, the suffix-safe
  value, the fallback, and cap-packing. No change to `/batches`, credits or bulk-retry.

## Contract

- **goal**: the working UI sits in the Chrome side panel next to the page being read; scenes are
  content-sized and packed to the selected Higgsfield model's prompt cap, with unchanged duration.
- **inputs**: repo `~/vivid` `main` (v15 at `084f357`, 454 tests green), this brief.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds the kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`; no dependency, no `package.json` change, no live call, no key.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 454; no test
     deleted, no assertion weakened.
  2. Tests: manifest has `side_panel.default_path`, no `action.default_popup`, `sidePanel`/`tabs`
     permissions and a service worker; `setPanelBehavior` called with `openPanelOnActionClick:true`;
     panel CSS has a narrow-width rule; grab path queries the active tab and requests host
     permission before scripting, with the no-scriptable-tab message; the old source-tab fallback
     still works; app.html ids/storage keys unchanged; `/mcp/models` exposes `promptMax` from
     `parameters[]`; split body uses `promptMax - suffix.length` and falls back to no
     `charsPerScene` when metadata is absent; a long text with a large cap makes fewer, fuller
     scenes than with 240; tiny tail scenes merge; duration stays 5 s; 20-scene truncation reports.
  3. Browser/orchestrator: with a real Chrome for Testing profile, the toolbar icon opens the
     side panel beside a page; settings view opens from ⚙; no horizontal scroll at panel width;
     grab from the panel works against a local stub page; a plan shows the new scene sizes.
  4. README + decisions + report with EXPECTED vs SAW, unverifiable fields, follow-ups.
  5. No live MCP/API call by the coding agent.

## Exits / scope control

- Same failure twice with the same output → stop and report EXPECTED vs SAW. Max 3 fix attempts
  per gate; never lower a gate. Add a failing test before a bug fix.
- No independent reviewer, no mutation testing (owner's token-burn rule).
- Problems outside this scope go in the report, not into this change.

## Acceptance gates (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- Files you may touch: `apps/extension/{manifest.json,app.html,popup.js,background.js,api.js}`,
  `apps/extension/test/*.js`, `packages/providers/src/higgsfield-mcp.ts`,
  `packages/providers/test/higgsfield-mcp.test.ts`, `apps/server/src/lazy-split.ts`,
  `apps/server/src/server.ts`, `apps/server/test/*.ts`,
  `README.md`, `docs/decisions.md`, `docs/briefs/022-side-panel-fuller-scenes.md` and its
  `-report.md`. Leave the other briefs, other providers (fal/pika/comfy), `scripts/`, the kit,
  untracked dev scripts and the Pages branch alone. No push.
