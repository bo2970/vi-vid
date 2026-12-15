# Decisions

Product and design calls for ViVid, newest first. The owner makes these calls; agents record
them here so briefs can cite them.

## 2026-12-15 — The popup is three functions; everything else is settings

The owner's direction: 「簡化成三個功能 1. 抓出文本 2. 翻譯 3. 製作影片 … API key 的應該藏到
setting 裡，說不定之後就抽象成儲值消費，不用管後面的model是什麼」 (brief 009).

- One sequential flow of three cards sharing one text — ① 抓出文本 → ② 翻譯（可選） →
  ③ 製作影片 — no tabs. A gear opens the settings **inside the same popup**; there is no
  options page.
- The main view keeps the text, the target language, the cost estimate and status. Server URL,
  both keys, provider, model, duration, resolution, the LLM's base URL and model, 18+ handling
  and the default target language are settings; the model-related ones sit under 進階. The
  main view never names a model: the seam for a later stored-value product, where the user
  does not need to know what runs underneath. Stored value itself is not built — it would
  need a hosted server, accounts and an operator key, i.e. it replaces the BYOK decision below
  and gets its own milestone.
- ③ defaults to the whole chapter (split → batch → stitch). "快速單支" stays: the only path
  that needs no LLM key, and the cheapest demo. The scene plan stays editable but collapsed;
  `N 段・預估 $X → 開始生成` stays visible because it is the only confirmation before a spend.
- Hiding a key is not a security claim: keys are stored in plain text in
  `chrome.storage.local` and sent to the configured server. So the settings show a stored key
  as `已儲存 ••••` + last four with a clear button, and the main view names the server's host
  whenever it is not this machine.
- The six existing `chrome.storage.local` key names are kept (element ids are storage keys);
  the server API only grows.

## 2026-12-15 — Translation is an optional reading output; the video uses the original text

`/split` already takes any language and writes English video prompts, so translating first
would double the LLM cost and wait and add a layer of distortion for no gain in the video.
Translation (`POST /translate`, 繁中 / 简中 / English / 日本語, 繁中 by default, no source
picker) is therefore for reading and copying only. It becomes useful downstream when
subtitles and narration exist — a later milestone.

The server translates one bounded segment per call (≤ 3000 characters); the popup cuts the
chapter on paragraph boundaries, shows `n/m`, and retries per segment. A reply cut off by the
token limit, a refusal or a content filter is an error, never a translation.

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
