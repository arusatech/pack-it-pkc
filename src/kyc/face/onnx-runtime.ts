/**
 * ONNX session lifecycle for KYC face/segmentation models — a parallel, KYC-scoped sibling to
 * `src/inference/model-session.ts`, NOT a generalization of it. GGUF's single-active-model
 * assumption (`model-session.ts` explicitly unloads the chat model before loading the embed
 * model) is load-bearing there because llama.cpp contexts are memory-heavy; KYC needs 3
 * concurrent small ONNX sessions (detect + embed + segment, tens of MB total), so a plain
 * `Map`-based cache is the right shape and doesn't touch GGUF's swap logic.
 *
 * Model file fetch/cache is delegated to the existing `download-model.ts` (generalized to
 * support non-`.gguf` extensions via `ModelCatalogEntry.fileExt`).
 */

import { downloadModel, type DownloadModelOptions, type DownloadProgress } from "../../inference/download-model.js";
import { modelUrlForId } from "../../inference/model-catalog.js";

function isNodeRuntime(): boolean {
  return typeof process !== "undefined" && !!process.versions?.node;
}

// onnxruntime-web's types are only needed structurally here; avoid a hard type-only import
// so this file doesn't force the dependency's types to resolve for consumers who never call it.
type OrtInferenceSession = {
  run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: ArrayLike<number>; dims: readonly number[] }>>;
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
};

const sessionCache = new Map<string, Promise<OrtInferenceSession>>();

export interface EnsureOnnxSessionOptions {
  onProgress?: (progress: DownloadProgress) => void;
  download?: DownloadModelOptions;
}

/**
 * Ensure a catalog ONNX model is available locally and return a cached inference session.
 *
 * Node: the on-device cached file is read back and handed to onnxruntime-web as bytes.
 * Browser/Capacitor: onnxruntime-web is handed the catalog URL and fetches it itself —
 * `downloadModel()` still runs first for its on-device cache/manifest bookkeeping, but wiring
 * that cached copy into onnxruntime-web's own load path (vs. a fresh fetch) is not done in this
 * pass; a natural follow-up is a generic cross-backend byte read-back helper in
 * `download-model.ts`.
 */
export async function ensureOnnxSession(
  modelId: string,
  options: EnsureOnnxSessionOptions = {},
): Promise<OrtInferenceSession> {
  const cached = sessionCache.get(modelId);
  if (cached) return cached;

  const promise = (async () => {
    const ort = await import("onnxruntime-web");
    const info = await downloadModel(modelId, { ...options.download, onProgress: options.onProgress });

    if (isNodeRuntime()) {
      const { readFile } = await import("node:fs/promises");
      const bytes = new Uint8Array(await readFile(info.path));
      return (await ort.InferenceSession.create(bytes)) as unknown as OrtInferenceSession;
    }
    const url = modelUrlForId(modelId) ?? info.path;
    return (await ort.InferenceSession.create(url)) as unknown as OrtInferenceSession;
  })();

  sessionCache.set(modelId, promise);
  try {
    return await promise;
  } catch (err) {
    sessionCache.delete(modelId);
    throw err;
  }
}

export function clearOnnxSessionCache(): void {
  sessionCache.clear();
}

export type { OrtInferenceSession };
