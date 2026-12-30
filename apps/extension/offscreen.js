// The engine's document (brief 026): offscreen.html, opened by the side panel through
// `chrome.offscreen` the first time a storyboard is asked of the browser's own model. It runs
// WebLLM — the vendored bundle, a file of this extension: no script comes from anywhere else —
// on WebGPU, and answers the panel over `chrome.runtime` messages. `chrome.runtime` is the only
// extension API an offscreen document has; this file uses nothing else of it, and has no DOM to
// speak of. The rules — the prompt, the context window, the parsing, what is said when it
// fails — are `createStoryboardHost` in api.js, where the tests run them with a fake engine.
//
// The model's weights (about 1 GB) and its compiled library (one .wasm) are downloaded by WebLLM
// on first use and kept in this extension's browser cache; see vendor/web-llm/README.md.
import { createStoryboardHost } from "./api.js";

const host = createStoryboardHost({
  gpu: () => globalThis.navigator?.gpu,
  // Read when the first storyboard is asked for, not when the document opens: 6.8 MB of script.
  loadFactory: async () => (await import("./vendor/web-llm/index.js")).CreateMLCEngine,
  send: (message) => chrome.runtime.sendMessage(message),
});

chrome.runtime.onMessage.addListener(host.onMessage);
