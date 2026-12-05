# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`@annadata/pack-it-pkc` — installable TypeScript library (not an app). Four jobs:

1. **Convert** arbitrary documents (PDF/DOCX/PPTX/XLSX/HTML/EPUB/audio/images/etc.) to Markdown (`MarkItDown`, a JS port of Microsoft's `markitdown`).
2. **Edit** PDF content as structured blocks (`PdfCanvasEditor`), including math/chemistry normalization via KaTeX/mhchem.
3. **Pack** converted content into the custom binary **PKC** format — either a plain Markdown PKC or a **Study PKC v3** (RAG chunks + flashcards + MCQs + binary image assets + mini HTML games), and answer questions against a Study PKC via a local RAG chat pipeline.
4. **Verify** identity documents fully offline (`src/kyc/`, subpath `@annadata/pack-it-pkc/kyc`) — OCR + field parsing/validation + real ONNX face match + QR proof-of-verification. See the dedicated section below.

GGUF inference (chat/embedding/vision) is provided by the host app through `llama-cpp-pro` only — this library never talks to a network LLM API. `llama-cpp-pro` and `@capacitor/filesystem` are optional peer deps; the library must degrade gracefully when they're absent (Node has no Capacitor filesystem, browser/Capacitor has no Node fs).

## Commands

```bash
npm run build         # tsup -> dist/ (ESM+CJS+dts) + copy-plugin-assets.mjs (assets/ -> dist/assets)
npm run dev            # tsup --watch
npm test               # vitest run (all tests, Node environment)
npm run test:watch     # vitest watch mode
npx vitest run test/study-chunk.test.ts        # single test file
npx vitest run -t "name of test"               # filter by test name
npm run test:manual    # Vite harness in test/manual-convert for manual/browser conversion checks
npm run prepublishOnly # build + test (runs automatically on npm publish)
```

There is no lint script wired into `package.json` (eslint is a devDependency but unconfigured); rely on `tsc`/vitest for correctness checks.

Tests live in `test/*.test.ts` and are matched by `vitest.config.ts` (`environment: "node"`). Fixtures for DOCX/XLSX/PPTX are generated on the fly by `test/office-fixtures.ts` rather than checked in as binary files.

## Build / packaging shape

- **Entry points** (`tsup.config.ts`): `src/index.ts` (main), `src/inference/capacitor-provider.ts`, `src/pdf/editor.ts`, `src/assets/manifest.ts`, `src/kyc/index.ts` — each gets its own ESM+CJS+`.d.ts` output, matching the `exports` map in `package.json`. When adding a new public subpath export, update both `tsup.config.ts` entry list and `package.json#exports`. `kyc` is a separate entry specifically so `tesseract.js`/`onnxruntime-web`/`@zxing/library` never land in the default `index.js` bundle for hosts that don't use KYC — the root `src/index.ts` intentionally does NOT re-export anything from `src/kyc/`.
- Heavy/native-ish or platform-specific deps (`mupdf`, `katex`, `mammoth`, `xlsx`, `jszip`, `llama-cpp-pro`, `@capacitor/filesystem`, `tesseract.js`, `onnxruntime-web`, `@zxing/library`, etc.) are marked `external` in `tsup.config.ts` — they are peer/runtime deps of the host, not bundled.
- `esbuildOptions.platform = "neutral"` — code must stay runtime-agnostic (Node, browser, Capacitor/PWA). Don't assume `fs`, `process`, or DOM globals are available; guard with runtime checks (see `isNodeRuntime()` in `src/convert/mark-it-down.ts`) and use dynamic `import(/* @vite-ignore */ "node:fs/promises")` for Node-only paths.
- `assets/` at repo root (KaTeX CSS/JS + language fonts) is static and copied to `dist/assets` by `scripts/copy-plugin-assets.mjs`; `src/assets/manifest.ts` exports path helpers (`KATEX_ASSETS`, `LANGUAGE_FONT_IDS`, etc.) so hosts import assets by package path instead of hardcoding `dist/` layout.
- `src/types/peer-modules.d.ts` hand-declares minimal ambient types for untyped/optional deps (`@kenjiuno/msgreader`, `youtube-transcript-api-js`, `music-metadata`, `mammoth`, `xlsx`, `jszip`, `@capacitor/filesystem`, `llama-cpp-pro`). Extend this file rather than pulling in `@types/*` packages for these.

## Architecture

```
src/
  detect/       # Magic-byte + extension/MIME format detection (no ONNX/Magika)
  convert/      # MarkItDown orchestrator + per-format converters (converters/*)
  pdf/          # PDF block extraction (MuPDF), PdfCanvasEditor, math/chemistry normalize+LLM-assist
  pkc/          # PKC pack/unpack (v1 markdown, v2 Study), study RAG pipeline, game builders
  inference/    # GGUF provider contract, model catalog, download, session management
  kyc/          # Offline KYC verification + QR proof (separate "kyc" build entry — see below)
  types/        # Cross-cutting types + exceptions + ambient module declarations
  utils/        # ByteStream, binary/uri helpers, markdown normalization
```

### Convert pipeline (`src/convert/`)

`MarkItDown` (`mark-it-down.ts`) is a converter **registry + dispatcher**, a JS port of Microsoft's MarkItDown. Converters self-register in priority order (`PRIORITY_SPECIFIC_FILE_FORMAT` beats `PRIORITY_GENERIC_FILE_FORMAT`); each implements `DocumentConverter` (`types/converter.ts`) and returns a `DocumentConverterResult` (markdown + title). Entry points: `convert()` dispatches on source type (path string / URI / bytes / `ByteStream` / `Response`); `convertLocal()` is Node-only (reads via `node:fs/promises`); `convertBytes()`/`convert(Uint8Array)` work everywhere else (browser/Capacitor/PWA — this is what hosts should use outside Node). Format detection (`src/detect/format-detector.ts`) sniffs magic bytes first, falls back to extension/MIME and `file-type`/`chardet` for text vs binary — deliberately avoids ONNX/Magika to stay lightweight and platform-neutral.

New format support = new file in `convert/converters/`, registered in `convert/converters/index.ts` and wired into `MarkItDown.enableBuiltins()`.

### PDF pipeline (`src/pdf/`)

MuPDF (`mupdf`, external/peer, AGPL-3.0) extracts PDF content into a structured block model (`PdfDocumentBlocks` / `PdfBlock`, see `pdf-block-types.ts`) rather than flat text — blocks carry type, bbox, and page info so they round-trip back to Markdown (`pdf-blocks-to-markdown.ts`) or into Study PKC chunks. `PdfCanvasEditor` (`pdf-canvas-editor.ts` + `.css`, exported separately as `pdf/editor`) is a DOM-based editor over these blocks. Math and chemistry get special handling: `math-normalize.ts`/`chemistry-normalize.ts` do rule-based normalization, `math-llm-assist.ts`/`chemistry-llm-assist.ts` escalate to the host's GGUF provider for LaTeX/mhchem conversion when rules aren't enough, and `katex-service.ts` renders formula previews using the bundled KaTeX assets.

### PKC format (`src/pkc/pack.ts`)

Two binary container versions, distinguished by magic bytes at offset 0:
- **`PKC\x01`** (`PKC_MAGIC`) — legacy/plain container: header + uint32 BE length + gzip'd JSON (`PkcDocument`: markdown + metadata). `packPkcJson`/`unpackPkcJson`.
- **`PKC\x02`** (`PKC_MAGIC_V2`) — Study container: gzip JSON catalog + raw (uncompressed) binary assets appended after, used for Study PKC v3 so images aren't gzip'd redundantly. `packStudyPkc`/`unpackStudyPkc` (`pack-study.ts`).

`isPkcMagic`/`isPkcMagicV1`/`isPkcMagicV2` gate parsing. **Study PKC v3 is a breaking schema change from ≤1.2.x**: old Study v2 packs (stored inside a v1 container) are explicitly rejected at load time (see the `version === 2` check in `study-chat/answer.ts#loadPkcForChat`) — there is no migration path, hosts must re-generate.

### Study PKC generation (`src/pkc/generate-study-pkc.ts` + `study-from-blocks.ts`, `study-chunk.ts`, `study-cards.ts`)

Pipeline: `PdfDocumentBlocks` → `blocksToStudyDocumentParts()` (maps PDF blocks to `StudyBlock[]` + markdown + `StudyAsset[]` binary images) → `chunkStudyBlocks()` (sentence-aware chunking into `RagChunk[]`, token-budgeted via `study-rag-config.ts` constants) → optionally `generateFlashCards()`/`generateMcqsFromFlashCards()` (uses the chat GGUF model if `loadChatModelIfNeeded`) → `packStudyPkc()`. **Study PKC v3 never packs embedding vectors** — `generateEmbeddings`/`embeddingProvider`/`embeddingModelId` options are deprecated no-ops; the host computes BGE embeddings lazily at chat time via an optional durable `StudyEmbeddingCache` (e.g. IndexedDB), not at pack time. Keep this asymmetry in mind: pack-time code should never assume vectors exist on a chunk.

### Study RAG chat (`src/pkc/study-chat/`)

`answerStudyQuestion()` (`answer.ts`) is the top-level entry, extractive-first / generative-fallback:
1. `retrieve.ts` — hybrid retrieval: BM25 (`bm25.ts`) lexical + vector search (`../vector/`, USearch HNSW or exact cosine fallback) fused via `hybrid.ts#fuseRankedLists`. Vector embeddings are computed lazily/cached through `embed-chunks.ts` (`ensureStudyChunkEmbeddings`, corpus fingerprinting so a cache entry invalidates if the doc changes).
2. `relevance.ts#assessStudyRetrievalRelevance` — a **relevance gate** applied to both extractive and generative paths, using min vector score + min lexical term overlap. This exists specifically to stop off-topic queries from getting a spurious extractive snippet via incidental token overlap (see the comment in `answer.ts` re: "python fibonacci" vs. "anode") — don't bypass this gate when touching the answer flow.
3. `reply.ts#extractStudyReplyFromContext` — tries to answer directly from retrieved passages first (extractive, no LLM call).
4. Only if extraction fails and a provider is present: builds a RAG prompt (`buildStudyRagChatPrompt`), calls the chat model with `pipeline.temperature`, retries once at `pipeline.temperatureRetry` if the reply doesn't clean up via `clampStudyChatReply`.
5. `images.ts` attaches figures **only** by OCR-text overlap with the final reply/ranked passages (`resolveStudyChatImages`) — images are never dumped into the reply text directly.
6. Any failure/no-match/irrelevant-query path returns `STUDY_CHAT_NO_CONTEXT_FALLBACK` rather than hallucinating — preserve this fail-closed behavior.

All tunable knobs (chunk size/overlap, top-k, score thresholds, temperature, reply length, USearch HNSW params) are centralized in `study-rag-config.ts` (`DEFAULT_STUDY_PIPELINE_CONFIG`, `resolveStudyPipelineConfig`) and overridable per-call via a `pipeline` option — prefer adding new knobs there over hardcoding constants in call sites.

`loadPkcForChat()` accepts either container version and normalizes both to `PkcStudyDocument`, so the chat pipeline never branches on container version beyond initial load.

### Study games (library vs host apps)

This library stays **lean**: it does **not** ship first-party game cartridges (chess / sudoku / ball-sort / tic-tac-toe / ride UI). Host apps (Annadata, the PKC Electron tool) own HTML/CSS/JS modules and call `createCustomStudyPkc()` to pack them.

What stays here is the common ground:

- `createCustomStudyPkc` + `assembleGameDocument` / `resolvePlayableGameHtml` — pack & stitch any cartridge
- `src/pkc/bridge.ts` — host↔cartridge `postMessage` contract (close, presence, invite, session-sync, location, ride…)
- `@annadata/pack-it-pkc/p2p` — WebRTC host/guest sessions (signalling supplied by the app)
- `src/pkc/ride/ride-session.ts` + `ride-host.ts` — nearby lock, ETA, GPS message helpers (no ride UI)

`STUDY_GAME_MODULE_VERSION` / `STUDY_GAME_MAX_DOCUMENT_BYTES` gate what `resolvePlayableGameHtml`/`isPlayableStudyGame` will render — bump the version if the module contract changes.

### Offline KYC verification (`src/kyc/`, subpath `@annadata/pack-it-pkc/kyc`)

`runKycVerification()` (`pipeline.ts`) is the top-level entry — same options/result shape as `generateStudyPkc` (`onProgress`/`onStatus` callbacks, `warnings[]` on the result). Fully client-side, no network calls anywhere in this module:

1. `ingest.ts` — PDF path reuses `extractPdfBlocks` (real MuPDF block/text extraction, already used elsewhere) plus a new scanned-PDF heuristic (`pageToWords` empty across all pages ⇒ `needsOcr`); plain-image path (jpg/png camera capture — MuPDF has no structural tagging for a flat photo) is new, with EXIF-orientation detection and PNG/JPEG header-only dimension parsing. Every word bbox is normalized to `[0,1]` fractions **at ingest time**, tagged `source: "pdf-text" | "ocr"`, so downstream parsers never care which engine produced a word.
2. `ocr/tesseract-ocr-provider.ts` — Tesseract.js OCR runs only on pages/images flagged `needsOcr`.
3. `parse/` — a `DocumentTypeParser` registry (mirrors `convert/converters/index.ts`'s pattern): `pan.ts` (regex + real 4th-character holder-type structural check — PAN has no public offline checksum) and `aadhaar.ts` (12-digit + the actual **Verhoeff checksum** UIDAI uses, not just a regex) both extract fields via label-proximity over reading-order-reconstructed lines (`reconstructLines`); `generic-id.ts` is the fallback.
4. `face/` — **real** ONNX models via `onnxruntime-web`, decoded/encoded through `mupdf`'s `Image`/`Pixmap` classes (already a dependency — no canvas needed, works in Node and browser alike): `face-match-provider.ts` (SCRFD detect + MobileFaceNet-class ArcFace embed + cosine similarity) and `background-removal-provider.ts` (U2Netp-class portrait segmentation, composited onto flat white before matching). `onnx-runtime.ts` is a **parallel, KYC-scoped session cache** — deliberately NOT a generalization of `inference/model-session.ts`, because GGUF's single-active-model swap semantics there are load-bearing (memory-heavy llama.cpp contexts), whereas KYC needs 3 small ONNX sessions loaded concurrently. `face/mock-providers.ts` (deterministic, no model) exists ONLY for tests — imported by relative path, never re-exported from `kyc/index.ts`.
5. `score.ts` — weighted confidence (`documentFormatScore` + `fieldCompletenessScore` + optional `faceMatchScore`) → `verified` / `needs_review` / `rejected`, all thresholds/weights centralized in `kyc-config.ts` (`DEFAULT_KYC_PIPELINE_CONFIG`, `resolveKycPipelineConfig`) — same override pattern as `study-rag-config.ts`.
6. `mask.ts` — PAN (keep last 4) / Aadhaar (UIDAI's real "mask first 8, show last 4" convention) / generic masking. **Masking happens only when building the QR artifact** (`qr/payload.ts`) — the archived record (`pack-kyc.ts` → `packKycPkc`, reusing `pkc/pack.ts`'s generic `PKC\x02` container directly, bypassing the unrelated Study PKC schema on purpose) keeps full unmasked values.
7. `qr/` — `payload.ts` builds a capacity-budgeted payload (downscale-then-drop-thumbnail fallback against `qrMaxPayloadBytes`, surfaced via `warnings[]`), `sign.ts` does HMAC-SHA256 signing via Web Crypto (`crypto.subtle` — zero new dependency) with a **host-injected key only, never a baked-in default** — documented as tamper-evidence, not non-repudiation (HMAC is symmetric; a self-service app's own operator can still forge payloads since any embedded secret is extractable from the client bundle). `generate.ts`/`scan.ts` wrap `@zxing/library` for QR encode/decode.

Explicitly out of scope (see comments in the code, not silently missing): liveness/anti-spoofing, live government registry lookups (would require network, contradicting offline-first), asymmetric/non-repudiable signing.

⚠️ The three ONNX model catalog entries in `inference/model-catalog.ts` (`KYC_FACE_DETECT_MODEL_ID`, `KYC_FACE_EMBED_MODEL_ID`, `KYC_BG_SEGMENT_MODEL_ID`) carry `url`s that are the right model **class/size** for offline mobile KYC but are flagged inline for URL/license verification before production use — swap via the pluggable `faceMatchProvider`/`backgroundRemovalProvider` options if needed. `briaai/RMBG-1.4` was deliberately avoided as the segmentation default (non-commercial-license-only); U2Netp is used instead.

### Inference (`src/inference/`)

`GgufInferenceProvider` (`types.ts`) is the abstract contract the whole library codes against (`complete`, `embedText`, `describeImage`, `describeDocument`, model load/unload) — implemented by the host via `llama-cpp-pro`; `capacitor-provider.ts` (exported as `inference/capacitor`) is the concrete Capacitor/PWA/desktop implementation. `model-catalog.ts` defines the GGUF models the study pipeline uses (`bge_micro_v2` embed, `smollm2_135m_instruct_q4_k_m` chat) plus the ONNX models `src/kyc/face/` uses, each entry now carrying an optional `runtime: "gguf" | "onnx"` + `fileExt` discriminator; `download-model.ts` handles fetch+progress across targets (PWA → OPFS, native Capacitor → `@capacitor/filesystem` Data dir, Node → `~/.cache/pack-it-pkc/models`) for **both** runtimes via the same storage/manifest machinery — only the file extension is catalog-driven now, everything else was already format-agnostic. `model-session.ts` (GGUF-only, single-active-model) tracks which chat/embed model is currently loaded to avoid redundant reloads; `src/kyc/face/onnx-runtime.ts` is the separate ONNX-flavored equivalent (see the KYC section above for why it isn't a generalization of this file). When adding a new model, update `model-catalog.ts` first — most other code resolves models by id through it.

## Conventions

- All internal imports use explicit `.js` extensions (ESM NodeNext-style resolution), even though source files are `.ts` — match this in new files (`import { x } from "./foo.js"`).
- Public API surface is curated through re-exports in `src/index.ts` and `src/pkc/index.ts`/`src/pkc/study-chat/index.ts` — when adding something meant to be public, export it from the relevant barrel file, not just the implementing module.
- Options objects on public functions favor `@deprecated ... Ignored — ...` JSDoc over removing fields outright, to avoid breaking host call sites across the v2→v3 Study schema transition — follow this pattern when evolving other public options types.
- Runtime-neutral by construction: don't add unguarded Node builtins, DOM globals, or Capacitor calls to shared code paths; branch/guard as `mark-it-down.ts` and `download-model.ts` do.
