# Brief 022b — finish the interrupted side-panel milestone

## Situation

Brief 022 was dispatched but the run was killed by the orchestrator's 600 s foreground timeout.
Authoritative goal and frozen decisions remain in `docs/briefs/022-side-panel-fuller-scenes.md`
(read it first). Do not re-do completed work and do not push.

Already committed:
- `51d6569` — providers: `higgsfield-mcp` models carry `promptMax` from `models_explore parameters`.
- `f677aac` — server: lazy scenes fill the cap; `/mcp/models` exposes `promptMax`.

Uncommitted working tree (keep and finish it): `apps/extension/{api.js,manifest.json,popup.js}`
modified, `apps/extension/background.js` new. Current test suite FAILS:
`apps/extension/test/api.test.js:3443` expects no `GET /mcp/models` before `/split-lazy`, but the
new cap lookup adds that call. Update that expectation because the call is intentional (see brief
022) — do not remove the call or weaken the assertion.

## Remaining work

1. Finish the side-panel UI exactly as brief 022 specifies: manifest (`side_panel.default_path`,
   `sidePanel`/`tabs` permissions, no `action.default_popup`, service worker), `background.js`
   calling `setPanelBehavior({openPanelOnActionClick:true})`, `app.html` narrow-panel CSS with
   unchanged DOM ids, `popup.js` active-tab query + host-permission request before scripting,
   `api.js` cap lookup feeding `charsPerScene` with the suffix-safe fallback.
2. Fix every now-failing test by updating it to the new, intended behaviour. Never delete a test
   or weaken an assertion; add tests for anything newly uncovered by brief 022's gate 2.
3. Run `node --test packages/providers apps/server apps/extension` green (count >= 454).
4. README + `docs/decisions.md` + report `docs/briefs/022-side-panel-fuller-scenes-report.md`
   with EXPECTED vs SAW, unverifiable fields (live Higgsfield cap per model, real side-panel click),
   and follow-ups. Commit locally on `main`, author `Bo Lin <bo@nissology.ai>`.

## Constraints

No branch/history rewrite/no push, no new dependency, no `package.json` change, no live MCP/API
call, no key. Leave the untracked dev scripts, other providers, briefs 012–021, the kit and the
Pages branch alone. No reviewer round, no mutation testing.

## Acceptance gate (verbatim)

    node --test packages/providers apps/server apps/extension
