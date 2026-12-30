# Vendored: `@mlc-ai/web-llm` 0.2.89

The browser bundle of WebLLM, as published on npm, **copied unmodified**. It is what
`offscreen.js` imports to run the storyboard model in the browser (brief 026). Nothing here is
built, and nothing is loaded from a remote script: the extension ships this file.

| | |
|---|---|
| Package | `@mlc-ai/web-llm` |
| Version | `0.2.89` |
| Tarball | `https://registry.npmjs.org/@mlc-ai/web-llm/-/web-llm-0.2.89.tgz` |
| Tarball integrity (npm) | `sha512-DfWwDED9Lrdh3IspBvDiJypGqQ4KVrjz1FYNQc9fqNOyetpk8QvWj75mld8aEaGGWfU1/83yNZw5vFI6599Fxg==` |
| Tarball shasum (npm) | `d98cd9852327857bed7cbe1747f0e3c8b71ecc16` |
| Vendored on | 2026-12-30 |
| Upstream | `https://github.com/mlc-ai/web-llm` |

| File here | From the tarball | SHA-256 |
|---|---|---|
| `index.js` | `package/lib/index.js` | `2655840c7eb90cd8b310a3e3394a91fae30d20012fd8274e9291d688e88325b5` |
| `LICENSE` | `package/LICENSE` (Apache-2.0) | `87935f332472db09253871326ef23d5d6a45f4fd2e6c96772f72052866dfab0d` |

`apps/extension/test/webgpu.test.js` holds `index.js` to that SHA-256: an edit, or a different
version dropped in its place, turns the suite red.

## What the file is

One self-contained ES module (about 6.8 MB): no `import` of another module, no `eval`, no
`new Function`. Rollup has already inlined the package's runtime dependencies, each under its
own notice inside the file: `loglevel` (MIT, © 2013 Tim Perry), `@mlc-ai/web-runtime`,
`@mlc-ai/web-tokenizers` and `@mlc-ai/web-xgrammar` (Apache-2.0), TypeScript's helpers
(© Microsoft, permission notice in the file) and API types adapted from `openai-node`
(© 2024 OpenAI, Apache-2.0). The source map (`index.js.map`, 7 MB) is not vendored; the last line of
`index.js` still names it, so DevTools may note that it is missing. That is harmless.

## What it downloads when it runs

Not this file's code — the **model**. On first use WebLLM fetches, and keeps in the browser's
cache, for `Qwen2.5-1.5B-Instruct-q4f16_1-MLC`:

- the weights and tokenizer from `https://huggingface.co/mlc-ai/Qwen2.5-1.5B-Instruct-q4f16_1-MLC`
  (roughly 1 GB; Hugging Face redirects to its own file hosts);
- the compiled model library, one `.wasm`, from
  `https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/main/web-llm-models/v0_2_87/base/Qwen2-1.5B-Instruct-q4f16_1_cs1k-webgpu.wasm`.

That `.wasm` is why the manifest's `extension_pages` policy carries `'wasm-unsafe-eval'`.

## Updating

Download the new tarball, check it against the integrity npm publishes, copy `lib/index.js`
and `LICENSE` over these two, and update this file and the SHA-256 in the test. Check that the
model id is still in the new version's `prebuiltAppConfig` (the test does).
