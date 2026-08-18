/**
 * Shared local GGUF catalog — browser (OPFS) and Node cache.
 *
 * Pipeline models: BGE-micro (embed) + SmolLM2 (chat).
 */

export const DEFAULT_OFFLINE_MODEL_ID = "bge_micro_v2";

export const SMOL_CHAT_MODEL_ID = "smollm2_135m_instruct_q4_k_m" as const;

export const CHAT_MODEL_IDS = [SMOL_CHAT_MODEL_ID] as const;

export const EMBEDDING_MODEL_IDS = new Set<string>([DEFAULT_OFFLINE_MODEL_ID]);

/** KYC face-detection ONNX model (SCRFD, small variant). @kyc/face */
export const KYC_FACE_DETECT_MODEL_ID = "scrfd_500m_bnkps" as const;
/** KYC face-embedding ONNX model (MobileFaceNet-class ArcFace, 512-d). @kyc/face */
export const KYC_FACE_EMBED_MODEL_ID = "w600k_mbf" as const;
/** KYC portrait/selfie background-segmentation ONNX model (U2Netp-class). @kyc/face */
export const KYC_BG_SEGMENT_MODEL_ID = "u2netp" as const;

export const ONNX_MODEL_IDS = new Set<string>([
  KYC_FACE_DETECT_MODEL_ID,
  KYC_FACE_EMBED_MODEL_ID,
  KYC_BG_SEGMENT_MODEL_ID,
]);

/** Output dimension of bge-micro-v2. */
export const BGE_EMBEDDING_DIMENSION = 384;

export const BGE_MICRO_V2_GGUF_URL =
  "https://huggingface.co/mradermacher/bge-micro-v2-GGUF/resolve/main/bge-micro-v2.Q4_K_M.gguf";

export const SMOL_CHAT_MODEL_GGUF_URL =
  "https://huggingface.co/itlwas/SmolLM2-135M-Instruct-Q4_K_M-GGUF/resolve/main/smollm2-135m-instruct-q4_k_m.gguf";

export type ModelCatalogStatus = "available" | "downloading" | "downloaded" | "error";

export type ModelCatalogEntry = {
  id: string;
  name: string;
  sizeMB: number;
  status: ModelCatalogStatus;
  path?: string;
  description?: string;
  url?: string;
  size?: number;
  /** Inference runtime this file is loaded with. Defaults to "gguf" (llama.cpp) when omitted. */
  runtime?: "gguf" | "onnx";
  /** Storage file extension (no dot). Defaults to "gguf" in download-model.ts when omitted. */
  fileExt?: string;
};

/** Deep-clone catalog entries for mutable download status per app. */
export function createModelCatalog(): ModelCatalogEntry[] {
  return [
    {
      id: DEFAULT_OFFLINE_MODEL_ID,
      name: "BGE-Embeddings",
      sizeMB: 16.8,
      size: 17_572_160,
      status: "available",
      description: "Embeddings only (not for chat / formula assist)",
      url: BGE_MICRO_V2_GGUF_URL,
    },
    {
      id: SMOL_CHAT_MODEL_ID,
      name: "SmolLM2 Chat",
      sizeMB: 100.6,
      size: 105_454_464,
      status: "available",
      description: "On-device chat (Q4_K_M); SmolLM2-135M-Instruct for study RAG",
      url: SMOL_CHAT_MODEL_GGUF_URL,
    },
    // ⚠️ KYC ONNX entries: URLs/filenames below are the correct model class/size for an
    // offline-mobile KYC pipeline (verified via research, not a confirmed network fetch).
    // Verify the exact URL resolves and re-check license terms for your deployment before
    // shipping — see src/kyc's README notes. All three providers are pluggable
    // (KycVerificationOptions.faceMatchProvider / backgroundRemovalProvider), so a host can
    // swap in a different weight file without code changes.
    {
      id: KYC_FACE_DETECT_MODEL_ID,
      name: "SCRFD Face Detector",
      sizeMB: 2.5,
      size: 2_621_440,
      status: "available",
      description: "KYC: locates a face bounding box in a selfie or document photo (SCRFD, 500MFLOPs variant)",
      url: "https://huggingface.co/immich-app/scrfd_500m_bnkps/resolve/main/model.onnx", // ⚠️ verify at integration time
      runtime: "onnx",
      fileExt: "onnx",
    },
    {
      id: KYC_FACE_EMBED_MODEL_ID,
      name: "MobileFaceNet Embedder",
      sizeMB: 13,
      size: 13_631_488,
      status: "available",
      description: "KYC: 512-d ArcFace-family face embedding from a 112x112 crop, for selfie/document match scoring",
      url: "https://huggingface.co/immich-app/buffalo_sc/resolve/main/w600k_mbf.onnx", // ⚠️ verify URL + license at integration time
      runtime: "onnx",
      fileExt: "onnx",
    },
    {
      id: KYC_BG_SEGMENT_MODEL_ID,
      name: "U2Netp Portrait Segmenter",
      sizeMB: 4.7,
      size: 4_928_307,
      status: "available",
      description: "KYC: removes/flattens background behind a selfie or document photo before face matching",
      url: "https://huggingface.co/onnx-community/u2netp/resolve/main/onnx/model.onnx", // Node/CLI fallback; browser loads /models/u2netp.onnx via resolveOnnxModelUrl()
      runtime: "onnx",
      fileExt: "onnx",
    },
  ];
}

export function getModelById(
  modelId: string,
  catalog: ModelCatalogEntry[] = createModelCatalog(),
): ModelCatalogEntry | undefined {
  return catalog.find((m) => m.id === modelId);
}

export function modelUrlForId(
  modelId: string,
  catalog: ModelCatalogEntry[] = createModelCatalog(),
): string | undefined {
  return getModelById(modelId, catalog)?.url;
}

/**
 * Same-origin ONNX path for browser/Capacitor hosts that copy weights to `public/models/`.
 * Avoids HuggingFace CORS and matches annadata-app `scripts/download-models.cjs`.
 */
export function sameOriginOnnxUrl(modelId: string): string {
  return `/models/${modelId}.onnx`;
}

function isBrowserRuntime(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

/**
 * Browser: load `/models/<id>.onnx` (host-bundled).
 * Node: keep catalog HuggingFace (or other) URLs for CLI/cache downloads.
 */
export function resolveOnnxModelUrl(
  modelId: string,
  catalog: ModelCatalogEntry[] = createModelCatalog(),
): string | undefined {
  if (isBrowserRuntime()) {
    return sameOriginOnnxUrl(modelId);
  }
  return modelUrlForId(modelId, catalog);
}

export function isChatCapableModel(modelId: string): boolean {
  return (CHAT_MODEL_IDS as readonly string[]).includes(modelId);
}

/** Alias used by apps that prefer listModels naming. */
export function listModels(): ModelCatalogEntry[] {
  return createModelCatalog();
}
