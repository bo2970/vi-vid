# Brief 022 — side panel UI (Claude-in-Chrome style) + fuller, content-sized scenes

## Owner decisions

- 「我說的分頁是 group 那種（像是 claude in chrome 插件的效果）」 → clarified in this session:
  **Chrome side panel**, pinned to the current page. The v14 full tab was a misread — replace it.
- 「一定是切20段嗎？應該是看內容判斷要幾段吧？盡量每段都塞滿上限連貫性比較好？」
  → the segment count already follows the text (20 is a cap, not a target); the owner chose no
  option when asked, so apply his words: **each scene fills its cap before the next begins**.
  Target 10 s / 480 chars per scene (double the current 5 s / 240) so continuity improves.
  The 20-scene batch cap stays (one `POST /batches`); text past it still warns and is not silently
  kept. No automatic multi-batch in this brief.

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

- `LAZY_CHARS_PER_SCENE` 240 → 480 in `apps/server/src/lazy-split.ts`; update its comment and the
  `LAZY_CHARS_PER_SCENE_RANGE` docs. The default clip length in `apps/extension/app.html` (#duration)
  5 → 10. No charge or live call is made by the coding agent.
- Change `chunkText` so a scene is **filled to the cap before a new one opens**: merge adjacent
  sentence/paragraph pieces while the combined length stays <= cap; do not leave a short tail
  scene when it can join the previous one. Keep sentence-boundary breaks and the existing
  cinematic suffix. Short text still yields few scenes; no padding to 20.
- Keep 20 scenes maximum, the `maxScenes: LAZY_PLAN_SCENES + 1` truncation flag and the existing
  warning text (now in units of 480 chars). Update server tests for the new default and the
  fuller-packing behaviour; update extension tests for the new duration default.
- No change to Higgsfield tool calls, `/batches`, credits or the bulk-retry button.

## Contract

- **goal**: the working UI sits in the Chrome side panel next to the page being read; scenes are
  content-sized and packed to their cap, with a 10-second default clip.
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
     still works; app.html ids/storage keys unchanged; a 2-paragraph text makes fewer/ fuller
     scenes at 480 chars than at 240; tiny tail scenes merge; 20-scene truncation still reports.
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
  `apps/extension/test/*.js`, `apps/server/src/lazy-split.ts`, `apps/server/test/*.ts`,
  `README.md`, `docs/decisions.md`, `docs/briefs/022-side-panel-fuller-scenes.md` and its
  `-report.md`. Leave the other briefs, providers, `scripts/`, the kit, untracked dev scripts and
  the Pages branch alone. No push.
