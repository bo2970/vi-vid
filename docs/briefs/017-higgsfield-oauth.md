# Brief 017 — Higgsfield account login (OAuth 2.1 + PKCE + CIMD), login plumbing first

## Owner decision & verified prerequisites

「OAuth 為主＋懶人模式」；owner enabled GitHub Pages for `bo2970/vi-vid` from `main` / `/docs`.
`gh api repos/bo2970/vi-vid/pages` reports `https://bo2970.github.io/vi-vid/`.
Verified from Higgsfield's public OAuth metadata:
`https://higgsfield.ai/_clerk/.well-known/oauth-authorization-server` has
`authorization_endpoint`, `token_endpoint`, `revocation_endpoint`, `S256` PKCE,
`grant_types: authorization_code, refresh_token, device_code`,
`client_id_metadata_document_supported: true`, and scopes `openid email offline_access ...`.
Resource metadata `https://mcp.higgsfield.ai/.well-known/oauth-protected-resource/mcp` points at
`https://mcp.higgsfield.ai/mcp`, bearer header, and an `authorization_code_pkce` flow requiring
an authorization server, PKCE and a redirect receiver.

## Frozen decisions

- **CIMD client id** = `https://bo2970.github.io/vi-vid/.well-known/higgsfield-client.json`.
  Put that exact document in `docs/.well-known/higgsfield-client.json` (GitHub Pages serves `/docs`
  from `main`). Content:
  `client_id` = that URL verbatim, `client_name` = `ViVid`, `client_uri` = the repo URL,
  `redirect_uris` = [`http://127.0.0.1:8787/oauth/callback`], `grant_types` =
  [`authorization_code`, `refresh_token`], `response_types` = [`code`],
  `token_endpoint_auth_method` = `none`. Public HTTPS JSON, stable URL; never change the URL.
- **Auth-code + PKCE** with loopback redirect. Server endpoints (same origin, CORS allowlist applies):
  `GET /auth/start` → `{url, state}` (creates a single-use state + verifier, 10-min expiry);
  `GET /oauth/callback` → validates state, exchanges the code, stores tokens **in memory only**,
  replies with a small HTML "登入成功，可關閉此分頁";
  `GET /auth/status` → `{authenticated, expiresAt?}`;
  `POST /auth/logout` → revoke + clear. Refresh before expiry using `refresh_token`.
- **Zero runtime dependencies**: implement OAuth/MCP HTTP with built-in `fetch`/`crypto`.
  Tokens never enter logs, errors, URLs, screenshots or repo files; server restart means re-login
  (documented). No client secret — CIMD is a public client with PKCE.
- **Popup**: ⚙ gets a Higgsfield account section: 狀態、用 Higgsfield 登入（opens the returned URL
  in a new tab via `chrome.tabs.create`）、登出. The existing `keyId:secret` API field stays as
  fallback. No generation changes in this brief.
- **MCP spike**: with an authenticated session, implement `initialize` + `tools/list` against
  `https://mcp.higgsfield.ai/mcp` (streamable HTTP, bearer header) and expose `GET /mcp/tools`
  so the owner can see the real tool names/schema. Do **not** implement video generation through
  MCP here — that is brief 018 and needs the live tool list.
- **No live OAuth/MCP call by the coding agent** (no owner credentials). Hermetic tests with a
  mocked OAuth server and mocked MCP server on loopback only; no key, no token, no spend.

## Contract

- **goal**: the owner can log in with a Higgsfield account from the popup; tokens are held only in
  the local server; the real MCP tool list can be read after login.
- **inputs**: repo `~/vivid` `main` (v10 at `f95fc5b`, 336 tests green), this brief, the verified
  OAuth/CIMD URLs above.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 336; tests only
     added/minimally extended; no `package.json` change.
  2. Tests: PKCE challenge/verifier and single-use state; callback rejects a wrong/replayed state;
     token exchange sends `client_id` = CIMD URL, correct `redirect_uri`, no secret; token refresh;
     logout revokes and clears; no token in any error/log; `/auth/status` before login says false.
     MCP: initialize + tools/list JSON-RPC shape, bearer header, tools returned unchanged.
  3. `docs/.well-known/higgsfield-client.json` exists with the exact fields above and is valid
     JSON; an existing test that enumerates docs files is not broken.
  4. Popup: account section present; login opens the URL in a new tab; status poll works; logout
     clears; API fallback field still usable; default provider unchanged.
  5. README + decisions + run report with EXPECTED vs SAW, unverifiable fields and follow-ups.
  6. No live call by the coding agent.

## Exits

- Same failure twice with the same output → stop and report EXPECTED vs SAW.
- Hard cap: 3 fix attempts per gate. Never lower a gate to get green.
- Before a bug fix, add a failing test on current code, then fix and show green.

## Scope control

- **No independent reviewer round, no mutation testing** (owner asked to control token burn).
- Adjacent problems go in the report, not into code. Do not change generation providers, `/split`
  or `/split-lazy` in this brief.

## Report additions

EXPECTED vs SAW; DEAD ENDS; files/commands; what remains unverifiable (no real login was done);
contradictions in this brief. Include the **owner manual gate**: after push, open the extension,
log in with the real Higgsfield account, then `curl -s http://127.0.0.1:8787/mcp/tools` — record
the tool names and schemas verbatim for brief 018.

## Acceptance gates (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- No push — orchestrator pushes after review; commit locally on `main` only after gates green.
- Files you may touch: new `apps/server/src/oauth.ts`, new `apps/server/src/mcp.ts`, new
  `apps/server/test/oauth.test.ts`, new `apps/server/test/mcp.test.ts`, `apps/server/src/server.ts`,
  `apps/extension/{popup.html,popup.js,api.js}`, `apps/extension/test/api.test.js`,
  `docs/.well-known/higgsfield-client.json`, `README.md`, `docs/decisions.md`,
  `docs/briefs/017-higgsfield-oauth.md` (report: `docs/briefs/017-higgsfield-oauth-report.md`).
- Leave briefs 012/014/015/016, `docs/research/`, `scripts/`, untracked dev scripts and the kit alone.
