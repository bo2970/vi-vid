# Brief 006 run report — grab junk fix (style/script)

**Status: DONE + browser-verified.** Claude Code (fable 5.2) fixed `apps/extension/grab.js`
per `docs/briefs/006-grab-junk.md`; commit `e1b82f6` (+18/−1, single file). Tests 95/95.

## Root cause (found by testing a user-supplied AO3 page)
AO3 renders its content area `visibility: hidden` until the ToS consent wall is accepted
(`#outer → #inner → #main` chain). `innerText` returns `""` for hidden elements, so the old
`innerText || textContent` fallback read raw `textContent` — which includes the fic's
work-skin `<style>` block — and the container picker returned ~2365 chars of CSS instead of
the chapter.

## Fix
`textOf(el)` inside `grabPageText`: `innerText` when non-empty; else a clone with
`style, script, noscript, template` removed → `textContent`. Applied to article candidates,
container candidates, link text, and the body fallback. Selection path, scoring, thresholds
and truncation untouched. (Stand-ins without `cloneNode` — the tests — fall through to raw
`textContent`; real DOM elements always have `cloneNode`.)

## Verification (orchestrator, live browser, same AO3 page)
- **Hidden/consent-wall state** (`innerText` = 0): grab returns the chapter text
  ("Chapter Text 李相赫…"), zero CSS. Was: 2365 chars of CSS.
- **Forced-visible state** (`innerText` works, 9863 chars): same chapter text.
- Regression: uukanshu container pick unchanged; penana article path untouched.
- Kit v3 rebuilt and re-tested from the kit layout (95/95).

## Extra live confirmations this round
- `?download=1` route re-confirmed on a fresh job (Content-Disposition + identical bytes).
- First non-zero settled cost observed: pika `costUsd: 0.03` for a 3 s 480p h3-flex clip
  (earlier jobs settled at 0 — the account's free credit appears to be tapering off).
