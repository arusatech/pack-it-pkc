# Changelog

## 1.5.0

### Added

- **`@annadata/pack-it-pkc/p2p`** — optional peer-to-peer session layer (WebRTC data channels). The PKC file still does no networking; the host app supplies signalling (`sendSignal` / `onSignal`) and optional STUN. No TURN by default.
  - `createP2pHost` / `joinP2pSession`: duel (chess, 2 players) or group (cards, host + up to 5 guests).
  - Host validates chess moves with `chess.js` and relays; group actions are host-ordered.
  - Message envelope with seq/ack, 64 KB cap; sync via FEN + move list; memory transport for Vitest loopback.
  - `MemorySignallingHub`, `Ride`-ready game-agnostic `sendAction` path for later reuse.

## 1.4.1

### Fixed

- **No more 45 s wait per item when the built-in model hangs or is busy.** After a timeout or error, `trySystemLlmComplete()` sets the status to `error`, so the next 30 s of calls go straight to GGUF. Before, a batch such as flash-card generation waited the full 45 s timeout on every card. Android AICore returns `BUSY` under its per-app quota. Empty replies don't trigger the back-off.
- **`HybridCapacitorProvider` uses the shared OS-model path.** `complete()` and `refreshChatBackend()` now go through `trySystemLlmComplete()` and the cached `getSystemLlmStatus()`. Before, the hybrid:
  - called `systemAvailability()` on every `complete()`;
  - prompted without a timeout;
  - reused one plugin session, so conversation history grew until it overflowed the ~4k-token context;
  - sent ChatML templates to the built-in model.

  ChatML-only prompts now go straight to GGUF, and the OS-only fields (`instructions`, `userPrompt`) are never forwarded to GGUF.
- `src/convert/docx/math/omml.ts` type-checks again: cheerio ≥ 1.1 no longer re-exports `Element`, so it is imported from `domhandler`, which cheerio depends on.

### Added

- `toSystemLlmRequest(messages, options)` (exported): the plain-text OS-model request used by the fallback and hybrid providers. Priority is `userPrompt`, then non-system messages, then a non-ChatML `prompt`. It returns `null` for a ChatML-only prompt.
- `src/utils/with-timeout.ts`: one shared `withTimeout` / `TimeoutError`, replacing two local copies.

## 1.4.0

### Added

- **Built-in OS model first for all text generation.** Study chat (`answerStudyQuestion`), flash answers (`generateStudyPkc` / `generateFlashCards`), and math/chemistry assist (`llmPlainToLatex`, `llmPlainToMhchem`) now try the phone's built-in model through `@capacitor/local-llm` (Apple Intelligence on iOS, Gemini Nano on Android). They fall back to GGUF through `llama-cpp-pro` only when the built-in model is unavailable, errors, times out (45 s), or returns empty text.
- `src/inference/system-llm.ts`: `getSystemLlmStatus()`, `trySystemLlmComplete()`, `setSystemLlmPlugin()`, `registerSystemLlmLoader()`, `getSystemLlmEngine()`.
  - `available` and `unsupported` are cached for the session. Other results are re-checked after 30 s.
  - The error codes `UNIMPLEMENTED`, `UNAVAILABLE`, `LOCAL_LLM_UNSUPPORTED_PLATFORM` and `LOCAL_LLM_WEB_NOT_SUPPORTED` count as `unsupported`.
  - On Android, a `downloadable` status starts `LocalLLM.download()` once, in the background.
  - Output is capped at 256 tokens (Android's limit). Prompts are kept at or under 4000 characters.
- `src/inference/fallback-provider.ts`: `FallbackInferenceProvider`, `createFallbackProvider(gguf, { chatModelId })`, `asFallbackProvider()`, `isSystemLlmAvailable()`. `embedText`, `loadModel` and `unloadModel` pass straight through to the GGUF provider.
- `CompletionOptions.instructions` / `CompletionOptions.userPrompt`: a plain-text request for the built-in model, sent alongside the existing ChatML `prompt` / `messages` for GGUF.
- `buildStudyRagPlainPrompt()`: a plain-text study RAG prompt with per-passage limits of `[900, 600, 500, 400, 300]` characters.
- `AnswerStudyQuestionResult.engine`: `'apple-intelligence' | 'gemini-nano' | 'llama-cpp-pro'`, set on `generative` replies.

### Changed

- GGUF chat loading is lazy. The five generation call sites no longer call `ensureModelReady()` before generating. The fallback provider calls it inside `complete()`, only when the built-in model can't answer, so SmolLM2 is never downloaded or loaded when the built-in model answers.
  - `answerStudyQuestion` sends the "Loading chat model…" status only on the GGUF path.
  - `generateStudyPkc` records `models.chat` as `system-local-llm` when only the built-in model answered.
- Embeddings (BGE, `embedText`) are unchanged and stay on GGUF only.

### Fixed

- **Wrapping `createHybridCapacitorProvider()`:** when the built-in model failed, the hybrid provider retried it with the ChatML prompt and no timeout. A hanging built-in model therefore hung the request forever. The fallback provider now falls back to the hybrid's GGUF side (`HybridCapacitorProvider.getGgufProvider()`). The built-in model is tried once, with the 45 s timeout.
- **Android `downloadable`:** `createHybridCapacitorProvider()` and `LocalLlmChatAdapter.isAvailable()` no longer wait for `LocalLLM.download()`. The download starts once per session in the background. The guard is shared with `system-llm.ts` (`startSystemLlmDownload()`). Chat uses GGUF until Gemini Nano is ready.

### Dependencies

- **Optional peer dependency `@capacitor/local-llm` (`>=1.0.0`, `peerDependenciesMeta.optional: true`)**, like `llama-cpp-pro`. 1.3.0 declared it for the `inference/local-llm` entry. The package root now uses it too.
- The root entry never imports the plugin with a literal specifier, so web and Node builds work without it installed. Capacitor hosts connect it with `setSystemLlmPlugin(LocalLLM)`. Calling `createHybridCapacitorProvider()` from `@annadata/pack-it-pkc/inference/local-llm` also connects it.
- `GgufInferenceProvider` is backward compatible. Existing providers work unchanged.
