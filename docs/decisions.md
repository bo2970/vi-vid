# Decisions

Product and design calls for ViVid, newest first. The owner makes these calls; agents record
them here so briefs can cite them.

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
