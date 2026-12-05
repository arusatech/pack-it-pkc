# pack-it-pkc

[![Actions Status](https://github.com/arusatech/pack-it-pkc/workflows/CI/badge.svg)](https://github.com/arusatech/pack-it-pkc/actions)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![npm](https://img.shields.io/npm/v/@annadata/pack-it-pkc.svg)](https://www.npmjs.com/package/@annadata/pack-it-pkc/)
[![Support: ANNADATA.AI](https://img.shields.io/badge/AI-ANNADATA.AI-orange.svg)](https://annadata.ai/)
[![Principal Engineer / Architect: Mr. Yakub Mohammad](https://img.shields.io/badge/Principal%20Architect-Mr.%20Yakub%20Mohammad-blue.svg)](https://annadata.ai/)

Installable TypeScript library for host apps (Annadata, PKC tool, or any other). Two pillars:

1. **Documents (core)** — decode/parse PDFs and other files into structured sections, images, markdown, and Study PKC (RAG + flash + MCQ).
2. **Game packing (lean)** — schema, cartridge template, default PKC icon, and `createCustomStudyPkc`. **Game UIs** stay in the app.

The Study PKC file format is documented in [PKC_FORMAT.md](PKC_FORMAT.md). Game authoring: [docs/DEVELOPING_STUDY_GAME_PKC.md](docs/DEVELOPING_STUDY_GAME_PKC.md).

### Document / PDF pipeline (MuPDF + OCR)

Apps pass PDF **bytes**; this library owns extraction (no need for the app to embed MuPDF itself):

| Need | API |
|------|-----|
| PDF → structured blocks (text, headings, images, formulas, bboxes) | `extractPdfBlocks` / `extractPdfPageBlocks` ([MuPDF.js](https://www.npmjs.com/package/mupdf)) |
| Words / layout for forms & regions | `pageToWords`, `extractFormSegmentsFromWords`, `processBlockRegionFromPdf` |
| PDF → markdown | `extractPdfMarkdown` or `MarkItDown` / `convertBytes` |
| Page raster / editor | `renderPdfPageDataUrl`, `PdfCanvasEditor` (`@annadata/pack-it-pkc/pdf/editor`) |
| Blocks → Study PKC v3 | `generateStudyPkc(pdfBlocks)` or `generateStudyPkcFromBytes(bytes, meta)` |
| Scanned ID / image OCR (KYC) | `@annadata/pack-it-pkc/kyc` — Tesseract OCR + parsers (separate entry so hosts that skip KYC do not pull OCR/ONNX) |

```typescript
import {
  extractPdfBlocks,
  generateStudyPkc,
  generateStudyPkcFromBytes,
} from "@annadata/pack-it-pkc";

// Prefer the one-shot path for uploads:
const { document, pkc } = await generateStudyPkcFromBytes(pdfBytes, {
  filename: "chapter.pdf",
  extension: ".pdf",
});

// Or extract first (e.g. edit in PdfCanvasEditor), then pack:
const { blocks } = await extractPdfBlocks(pdfBytes, { filename: "chapter.pdf" });
const packed = await generateStudyPkc(blocks, { title: "Chapter 1" });
```

Peer dep: **`mupdf`**. Scanned-page OCR for KYC uses **`tesseract.js`** on the `/kyc` subpath.

## Pack a game cartridge (host apps)

```typescript
import {
  createCustomStudyPkc,
  resolvePlayableGameHtml,
  STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS,
} from "@annadata/pack-it-pkc";

const { document, pkc } = createCustomStudyPkc({
  title: "My Game",
  kind: "chess", // any string your app understands
  html: "<!-- your cartridge markup -->",
  css: "/* … */",
  js: "/* reads window.__PKC_GAME__; postMessage to host */",
  bridge: { permissions: [...STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS] },
  icon: { svg: "<svg viewBox='0 0 24 24'>…</svg>" }, // ≤32×32 after clamp
  config: { mode: "multiplayer" },
});
const html = resolvePlayableGameHtml(document.games[0]!);
```

## Peer-to-peer play

The `.pkc` file does **no networking**. Optional WebRTC sessions live in `@annadata/pack-it-pkc/p2p`; the host app supplies signalling (lobby / QR) and STUN.

```typescript
import {
  createP2pHost,
  joinP2pSession,
  MemorySignallingHub, // tests / local only
} from "@annadata/pack-it-pkc/p2p";

const hub = new MemorySignallingHub();
const host = createP2pHost({
  packId: "Games/Chess.pkc",
  game: "chess",
  maxPlayers: 2,
  displayName: "Alice",
  signalling: hub.createAdapter("alice"),
  transportKind: "memory",
});
const invite = host.createInvite();

const guest = joinP2pSession({
  invite,
  displayName: "Bob",
  signalling: hub.createAdapter("bob"),
  transportKind: "memory",
});
```

### Ride session helpers (no UI in this library)

```typescript
import {
  RideLockRegistry,
  handleRideCartMessage,
  buildHostLocationMessage,
  buildHostPresenceMessage,
  filterNearbyUsers,
  STUDY_RIDE_BRIDGE_PERMISSIONS,
  createCustomStudyPkc,
} from "@annadata/pack-it-pkc";

// App owns the ride HTML/CSS/JS; library owns lock/ETA/GPS message helpers.
const { pkc } = createCustomStudyPkc({
  kind: "ride",
  html: rideHtml,
  css: rideCss,
  js: rideJs,
  bridge: { permissions: [...STUDY_RIDE_BRIDGE_PERMISSIONS] },
});

const registry = new RideLockRegistry();
window.addEventListener("message", (ev) => {
  const result = handleRideCartMessage(ev.data, {
    fromUserId: "user-1",
    registry,
  });
  if (!result) return;
  for (const out of result.outbound) {
    // deliver via your realtime layer
  }
});
```

## What's new in v1.4.0

- All text generation (study chat, flash answers, math/chem assist) tries the phone's built-in model first: **Apple Intelligence** on iOS, **Gemini Nano** on Android. It falls back to SmolLM2 GGUF only when the built-in model can't answer. The GGUF chat model is downloaded/loaded only on that fallback. Embeddings stay on BGE GGUF.
- `answerStudyQuestion` results include `engine`: `apple-intelligence`, `gemini-nano` or `llama-cpp-pro`.
- Capacitor hosts connect the optional peer `@capacitor/local-llm` once at startup. Web/Node builds don't need it.

```typescript
import { LocalLLM } from "@capacitor/local-llm";
import { setSystemLlmPlugin } from "@annadata/pack-it-pkc";

setSystemLlmPlugin(LocalLLM);
```

See [CHANGELOG.md](CHANGELOG.md).

## What's new in v1.3.0

- **`@annadata/pack-it-pkc/inference/local-llm`** — `createHybridCapacitorProvider()` uses **Apple Intelligence** (iOS) or **Gemini Nano** (Android) for chat when available; **BGE-micro GGUF** for embeddings; **SmolLM2 GGUF** only as last-resort chat on web or unsupported devices.
- **`@annadata/pack-it-pkc/kyc`** — fully client-side KYC: OCR, PAN/Aadhaar parsing, ONNX face match, background removal, confidence scoring, masked QR artifact.
- Optional peer **`@capacitor/local-llm`** (CapacitorLABS experimental plugin).

## On-device inference

| Role | Primary | Fallback |
|------|---------|----------|
| **Chat** (study RAG, flashcards, math/chem assist) | Apple Intelligence / Gemini Nano via `@capacitor/local-llm` | SmolLM2-135M GGUF via `llama-cpp-pro` |
| **Embeddings** (hybrid BM25 + vector retrieval) | BGE-micro GGUF via `llama-cpp-pro` | — (required for vector search) |

Recommended host wiring:

```typescript
import { createHybridCapacitorProvider } from "@annadata/pack-it-pkc/inference/local-llm";

const llm = await createHybridCapacitorProvider();
// Pass to generateStudyPkc, answerStudyQuestion, MarkItDown, PdfCanvasEditor, etc.
```

GGUF-only hosts can keep using `CapacitorGgufProvider` from `@annadata/pack-it-pkc/inference/capacitor`.

**Platform notes** (Capacitor Local LLM):

- iOS text LLM requires iOS 26+ with Apple Intelligence enabled.
- Android requires a Gemini Nano–capable device (e.g. Pixel 9+); call `systemAvailability()` / `download()` before first prompt.
- Web/PWA: system LLM unavailable → SmolLM GGUF fallback automatically.
- Android caps `maximumOutputTokens` at 256; study RAG clamps accordingly on that path.

## Install

```bash
npm install @annadata/pack-it-pkc

# Optional peers (host app)
npm install llama-cpp-pro            # BGE embeddings + SmolLM chat fallback
npm install @capacitor/local-llm     # Apple Intelligence / Gemini Nano chat
npm install @capacitor/filesystem    # native model download (iOS/Android/desktop Capacitor)
```

Local link while developing the host app:

```bash
npm install ../pack-it-pkc
```

## Public API

| Import | Use |
|--------|-----|
| `@annadata/pack-it-pkc` | Convert/pack Study PKC; **games packing**: `createCustomStudyPkc`, `buildStudyGameCartridgeTemplate`, `DEFAULT_PKC_ICON_SVG`, `resolveStudyListIcon`; RAG chat; model catalog/download |
| `@annadata/pack-it-pkc/inference/local-llm` | `createHybridCapacitorProvider` (recommended on Capacitor native) |
| `@annadata/pack-it-pkc/inference/capacitor` | `CapacitorGgufProvider` (GGUF only) |
| `@annadata/pack-it-pkc/pdf/editor` | `PdfCanvasEditor` (DOM) |
| `@annadata/pack-it-pkc/pdf/editor.css` | Editor styles |
| `@annadata/pack-it-pkc/kyc` | `runKycVerification`, KYC PKC pack/unpack, QR sign/generate/scan |
| `@annadata/pack-it-pkc/p2p` | WebRTC host/guest sessions; signalling interface only |
| `@annadata/pack-it-pkc/assets/manifest` | KaTeX + language font path helpers |

### Convert + pack

```typescript
import { MarkItDown, packToPkc, generateStudyPkc } from "@annadata/pack-it-pkc";
import { createHybridCapacitorProvider } from "@annadata/pack-it-pkc/inference/local-llm";

const llm = await createHybridCapacitorProvider();
const md = new MarkItDown({ llmProvider: llm });

// Browser / Capacitor / PWA — pass bytes (not filesystem paths)
const result = await md.convertBytes(pdfBytes, { filename: "doc.pdf", extension: ".pdf" });
const pkc = packToPkc(result.markdown, { title: result.title, source: "doc.pdf" });
```

`convertLocal("/path")` is **Node-only**. In browser/Capacitor use `convertBytes` / `convert(Uint8Array)`.

### Study PKC v3 (RAG + flash + MCQ + binary assets)

```typescript
import { generateStudyPkc, unpackStudyPkc, answerStudyQuestion } from "@annadata/pack-it-pkc";

const { document, pkc, warnings } = await generateStudyPkc(pdfBlocks, {
  llmProvider: llm,
  onProgress: console.log,
});
// Study v3: text chunks + binary image assets (no packed embeddings).
// Host runs BGE lazily at chat time (optional durable StudyEmbeddingCache).

const loaded = unpackStudyPkc(pkc); // container PKC\x02
await answerStudyQuestion({
  doc: loaded,
  query: "…",
  provider: llm,
  embeddingCache, // e.g. IndexedDB Float32 cache in the PKC app
});
```

**Breaking vs ≤1.2.x:** Study schema is **v3**; packs use container **`PKC\x02`** with raw assets. Legacy Study v2 packs are not readable — re-generate.

### PDF canvas editor

```typescript
import { PdfCanvasEditor } from "@annadata/pack-it-pkc/pdf/editor";
import "@annadata/pack-it-pkc/pdf/editor.css";
import "@annadata/pack-it-pkc/assets/katex/katex.css";

const editor = new PdfCanvasEditor({
  container,
  fileName: "doc.pdf",
  pdfBytes,
  doc: pdfBlocks,
  llmProvider: llm,
  onChange: (doc) => { /* persist */ },
});
```

### Models

With `createHybridCapacitorProvider()`, chat may skip SmolLM download when the system LLM is ready (`skipChatGgufDownload`). Embeddings always use BGE:

```typescript
import {
  downloadModel,
  ensureModelReady,
  ensureEmbeddingModelReady,
  DEFAULT_OFFLINE_MODEL_ID,
  SMOL_CHAT_MODEL_ID,
  SYSTEM_LOCAL_LLM_CHAT_ID,
} from "@annadata/pack-it-pkc";

// BGE (~17 MB) — required for hybrid vector retrieval
await ensureEmbeddingModelReady(llm, DEFAULT_OFFLINE_MODEL_ID);

// Chat — skips SmolLM when Apple Intelligence / Gemini Nano is available
await ensureModelReady(llm); // may resolve to SYSTEM_LOCAL_LLM_CHAT_ID

// Force GGUF chat path (web / fallback)
await downloadModel(SMOL_CHAT_MODEL_ID);
await ensureModelReady(llm, SMOL_CHAT_MODEL_ID);
```

Storage: PWA → OPFS; native Capacitor → `@capacitor/filesystem` Data dir; Node → `~/.cache/pack-it-pkc/models`. ONNX KYC models use the same download machinery (`runtime: "onnx"` in catalog).

### Offline KYC verification + QR proof

```typescript
import { runKycVerification, createHmacSigner, scanKycQrCode } from "@annadata/pack-it-pkc/kyc";

const signer = createHmacSigner(hostSuppliedKey); // host-injected — never a baked-in default
const result = await runKycVerification(
  { documentBytes: idPhotoOrPdfBytes, filename: "id.jpg", selfieBytes },
  { sign: signer, onStatus: console.log },
);

result.record.confidence.status; // "verified" | "needs_review" | "rejected"
result.pkc; // full unmasked record (PKC\x02 container) — local archival only
result.qrPayload; // masked fields + optional photo thumbnail
result.qrCodeImage?.dataUrl;

const scanned = await scanKycQrCode(scannedQrImageBytes, { verify: signer });
scanned.status; // "valid" | "tampered" | "unsigned" | "unparseable"
```

Supports PAN and Aadhaar (Verhoeff checksum) with generic-ID fallback. Face match (SCRFD + MobileFaceNet-class embed) and background removal (U2Netp) are pluggable. Out of scope: liveness, live registry lookups, asymmetric signing.

## Architecture

```
assets/         # Static KaTeX + language fonts (copied to dist/assets)
src/
  assets/       # Path helpers (manifest.ts)
  detect/       # Magic-byte format detection
  convert/      # MarkItDown + format converters
  inference/    # Catalog, download, session, CapacitorGgufProvider, hybrid local-llm
  pdf/          # Block extract + PdfCanvasEditor
  pkc/          # Markdown PKC v1 + Study PKC v3 + RAG chat
  kyc/          # Offline KYC + QR (separate subpath entry)
  types/ utils/
```

## Host requirements

| Dependency | Purpose |
|------------|---------|
| `mupdf` | PDF extraction (AGPL-3.0) |
| `llama-cpp-pro` | BGE embeddings; SmolLM chat fallback |
| `@capacitor/local-llm` | Apple Intelligence / Gemini Nano chat (optional; native Capacitor) |
| `@capacitor/filesystem` | Native model storage (optional; PWA uses OPFS) |
| `tesseract.js` / `onnxruntime-web` / `@zxing/library` | Only when importing `@annadata/pack-it-pkc/kyc` |

## Scripts

| Command | Description |
|---------|-------------|
| `npm run build` | Build `dist/` (+ copy KaTeX/assets) |
| `npm test` | Vitest |
| `npm run test:manual` | Local Vite harness |
| `npm run prepublishOnly` | Build + test before publish |

## Publish

```bash
npm run build && npm test
npm publish --access public
```

Scoped package: [`@annadata/pack-it-pkc`](https://www.npmjs.com/package/@annadata/pack-it-pkc).

## License

MIT — Mr. Yakub Mohammad &lt;yakub@annadata.ai&gt;

PDF conversion uses [MuPDF.js](https://www.npmjs.com/package/mupdf) (AGPL-3.0). Distributing this library with PDF support requires complying with the AGPL.
