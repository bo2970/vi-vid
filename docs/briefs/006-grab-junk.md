# Brief 006 — grab: never let style/script text into the result

## Context
Real-page test (AO3 chapter, `archiveofourown.org/works/94169721/chapters/251323731`): in some
page states the content area renders `visibility: hidden` (AO3's own anti-flicker/JS state), so
`innerText` returns `""` for `#main` and every content wrapper. `grabPageText`'s
`innerText || textContent` fallback then read raw `textContent` — which includes the work-skin
`<style>` block — and the container picker returned ~2365 chars of CSS instead of the chapter
text. `innerText` behaves fine on other sites (uukanshu, example.com); the failure mode is
"innerText empty → raw textContent carries `<style>`".

## Fix (apps/extension/grab.js only)
Every text read inside `grabPageText` goes through one inline helper (still self-contained):

```
textOf(el):
  t = el.innerText
  if t is non-empty after trim → return t
  clone = el.cloneNode(true)
  remove clone.querySelectorAll("style, script, noscript, template")
  return clone.textContent || ""
```

- Use it for: `<article>` candidates, container candidates, each `<a>` (link text), the body
  fallback. Selection path unchanged.
- Everything else unchanged: priority order, 200-char minimum, `text − 10 × linkText` score,
  20% near-tie → smaller text, 2000-char cap, surrogate-safe truncation.
- Keep `grabPageText` SELF-CONTAINED (no imports, no outer references) — the source-eval
  serialization test must stay green.
- One comment on the helper saying why: the textContent fallback can carry `<style>` content;
  never let it through.

## Tests
- `node --test packages/providers apps/server apps/extension` — all existing tests stay green
  (95). No new DOM tests are possible without dependencies; the DOM-level proof is the
  orchestrator's browser check. The source-eval test remains the guard that `grabPageText`
  stays self-contained.

## Verification (run yourself)
- The test command above, green. No live provider calls, do not drive a browser.

## Commit
One commit on `main`: `extension: grab never includes style/script text` — author
`Bo Lin <bo@nissology.ai>`, do not push. Leave the untracked `*-smoke.ts` files alone.

## Out of scope
Container-scoring changes, per-site rules, anything else.
