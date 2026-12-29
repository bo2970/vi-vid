# Brief 018 — Higgsfield-only UI (remove pika / fal / local from the popup)

## Owner decision

「有錯誤 而且感覺有點亂 / 先把 pika, fal 先砍掉 / 只留 higgsfield 相關的（API key 也是）。」

The error shown was the local path trying `GET http://127.0.0.1:11434/api/ps` (no Ollama on that
machine). Removing the local option from the popup eliminates it. Interpretation frozen here:
keep **Higgsfield account login (OAuth)** as primary and the **Higgsfield `keyId:secret`** as
fallback; remove every other provider and all local-model UI from the extension flow.

## Frozen decisions

- **Popup**: delete the provider `<select>` and every pika/fal/comfy-only field: shared video key,
  local video model link/download/status, local LLM base/model/key and their notes, the
  "全本機模式" button, resolution/duration constraints tied to comfy. The confirmation card must
  never show a $0/local estimate. The generate request always uses provider `higgsfield`.
- **Keep**: 抓出文本 → 懶人分鏡 (`/split-lazy`) → 製作影片 → 確認 → 生成 → 拼接／下載;
  Higgsfield 帳號 login/status/logout; a single Higgsfield `keyId:secret` field as fallback;
  18+ handling note; the existing server URL setting.
- **Code retention**: do NOT delete pika/fal/comfy adapter files or their tests — they stay for
  history and for the swappable-provider architecture. This brief removes them from the user
  flow only. Do not change `/health`, `POST /generate`, `/batches`, `/split`, `/split-lazy`,
  the `Job` contract or `types.ts`; no `package.json` change.
- **No local LLM unload** is triggered from the popup path any more; the server may keep its
  local code untouched. A stale saved provider/local setting must be ignored (fresh default =
  higgsfield), so old installs do not keep the broken local path.
- **No live API/OAuth/MCP call**, no key, no spend. Hermetic tests only.

## Contract

- **goal**: the popup shows one coherent path — Higgsfield only — with no pika/fal/comfy fields,
  no local error, and the API fallback still usable when not logged in.
- **inputs**: repo `~/vivid` `main` (v11 at `40fe025`, 376 tests green), this brief.
- **output**: local commits on `main`, no push; orchestrator verifies/pushes/rebuilds kit.
- **constraints**: work on `main`, no branch/history rewrite/**no push**; commits authored
  `Bo Lin <bo@nissology.ai>`.
- **done_when**:
  1. `node --test packages/providers apps/server apps/extension` green, count >= 376; tests may
     be updated to remove UI-only expectations, but no provider adapter test is deleted and no
     assertion is weakened to get green.
  2. Tests: popup source has no `#provider`, no pika/fal/comfy strings, no local-model or local
     LLM fields; `buildGenerateBody` always sends `provider:"higgsfield"`; a saved `comfy`
     provider/local setting is ignored; account section and API fallback remain; no key sent
     from the local path (it no longer exists).
  3. README/decisions note that other providers are retained in code but hidden from the product
     UI; run report with EXPECTED vs SAW, unverifiable fields and follow-ups.
  4. No live call; no new dependency.

## Exits

- Same failure twice with the same output → stop and report EXPECTED vs SAW.
- Hard cap: 3 fix attempts per gate. Never lower a gate to get green.
- Before a bug fix, add a failing test on current code, then fix and show green.

## Scope control

- **No independent reviewer round, no mutation testing** (token burn).
- **Do not implement MCP generation here.** The live Higgsfield MCP tool list is still needed
  from the owner; OAuth generation is brief 019. This brief is UI simplification only.

## Report additions

EXPECTED vs SAW; DEAD ENDS; files/commands; unverifiable; contradictions. Include a short note
that the user's screenshot error came from the local path and should no longer be reachable.

## Acceptance gates (verbatim)

    node --test packages/providers apps/server apps/extension

## Authority

- No push — orchestrator pushes after review; commit locally on `main` only after gates green.
- Files you may touch: `apps/extension/{popup.html,popup.js,api.js,manifest.json}`,
  `apps/extension/test/api.test.js`, `README.md`, `docs/decisions.md`,
  `docs/briefs/018-higgsfield-only-ui.md` (report: `docs/briefs/018-higgsfield-only-ui-report.md`).
- Leave `apps/server/**`, `packages/**`, `scripts/**`, briefs 012–017, `docs/research/`, the kit
  and every untracked dev script alone.
