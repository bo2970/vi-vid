# vivid

ViVid turns text on a web page (a novel, an article) into a video. A browser extension grabs
the text; a Node server splits it into scenes, generates one clip per scene through a
video-generation provider, and assembles narration, subtitles and the final cut.

Repo: `github.com/bo2970/vi-vid` (private).

## Read first

- `packages/providers/src/types.ts` — the provider contract. **Normative**: every adapter must
  implement it exactly; if an adapter needs the contract changed, change the contract first,
  in its own commit.

## Layout

- `packages/providers` — provider contract + `mock` provider (dev and tests only). Exists.
- Not created yet — do not create until the assigned milestone asks: `apps/server` (pipeline
  and API), `apps/extension` (Chrome MV3), `packages/pipeline` (scene splitting, TTS,
  subtitles, ffmpeg assembly).

## Hard rules

- TypeScript runs directly on Node (type stripping, no build step). Erasable syntax only —
  no enums, no namespaces, no parameter properties. Relative imports carry the `.ts` extension.
- Zero runtime dependencies so far. Adding one needs the owner's agreement first; Node's
  built-in `fetch` covers HTTP APIs.
- Tests are hermetic: no network, no API keys, no sleeps longer than a few ms. Adapters are
  tested against recorded fixtures or the mock — never against a live service.
- No secrets in the repo, ever, including fixtures. Keys come from environment variables
  (`.env`, ignored; `.env.example` shows the names).
- Adapter errors: job-level failures (provider rejected / generation failed) become
  `status: "failed"` + `error` — never throw those out of `poll()`. Transport errors may throw.
- Work directly on `main`. Never branch, never rewrite history. Commit locally; the orchestrator
  pushes `main` to `origin` after review when a milestone passes — Claude Code never pushes
  (`git push` is denied globally). `origin` is `bo2970/vi-vid` (private), commits authored
  `Bo Lin <bo@nissology.ai>`, and the push key is per-repo (`core.sshCommand`) — do not touch
  global git, ssh or `gh` configuration.
- `.claude/worktrees/` stays out of git.
- This machine runs LuLu (per-process network gating): a stalled fetch is an undecided
  firewall prompt, not a dead network.

## Commands

    node --test packages/providers apps/server apps/extension     # all hermetic tests

## Conventions

- Commit messages: `area: what` (e.g. `providers: fal adapter`, `server: scene splitter`).
- Everything flows through the `Job` shape; when a provider reports actual cost
  (`usage.cost_usd` style), surface it as `costUsd` in USD. Money in USD, durations in seconds.
