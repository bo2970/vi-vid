# Brief 005 — direct video download + smarter text grab

## Context
- `apps/server` (brief 003): `GET /jobs/{id}/video` streams the mp4 inline. The popup (brief
  004) links to it with a `download` attribute, but the server is a **different origin** from
  the extension, so Chrome ignores `download` and opens the clip in a new tab — no one-click
  save. Live-checked.
- `apps/extension/grab.js`: selection → longest `<article>` → whole body. Real-site test:
  `<article>`-based sites (Penana) come out perfectly clean; classic div-based novel sites
  (UU看書) fall back to the whole body and prepend ~90 chars of nav junk before the content.

## Deliverable 1 — direct download
- `GET /jobs/{id}/video?download=1` → same bytes + `Content-Disposition: attachment;
  filename="vivid-{id}.mp4"`. Plain `/jobs/{id}/video` (no query) stays inline/unchanged.
  The router currently strips the query string — keep the query available for this route.
- `popup.js`: the 下載影片 link href becomes `videoUrl(base, id) + "?download=1"` (keep
  `target="_blank"`).
- `testpage.ts`: add a 下載 link (`/jobs/{id}/video?download=1`) next to the video.
- Tests: `?download=1` carries the exact Content-Disposition filename; the plain route does
  not; both return identical bytes.

## Deliverable 2 — smarter grab fallback
- New priority: **selection → longest `<article>` → best text container → body**.
- New pure function `pickContainer(candidates)`, candidates = `{text, linkText}[]`:
  ignore candidates with `text.length < 200`; score = `text.length − 10 × linkText.length`;
  return the best-scoring candidate's text, or `""` when nothing scores > 0. On near-ties
  (within 20% of the best), prefer the candidate with the smaller `text.length` (least junk).
- `grabPageText` stays SELF-CONTAINED (it is serialized by `chrome.scripting`): build
  candidates from every `div, section, main, td` in the document (`text` = its
  innerText/textContent, `linkText` = combined innerText of descendant `<a>` elements),
  apply the same rule inline, then whitespace-collapse + 2000-char truncate as today.
- Tests (pure + source-eval only, no DOM libs): nav-heavy wrapper loses to a clean inner
  container; an all-links block scores ≤ 0 and is skipped; <200-char candidates ignored;
  empty input → `""`; near-tie prefers the smaller candidate; keep the existing
  serialization test green for the updated `grabPageText`.
- Do NOT change the 2000-char cap or truncation semantics.

## Docs
- README: one line that the popup's 下載影片 saves directly, plus the `?download=1` route.

## Verification (run yourself)
- `node --test packages/providers apps/server apps/extension` — all green.
- No live provider calls; do NOT drive a browser.

## Commit
One commit on `main`: `server+extension: direct video download; smarter grab fallback`.
Author `Bo Lin <bo@nissology.ai>`. Do not push. Leave the untracked `*-smoke.ts` files alone.

## Out of scope
Scene splitting, narration, multi-scene, per-site rules, changes to `packages/providers`.
