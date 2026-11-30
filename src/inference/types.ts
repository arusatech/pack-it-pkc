export interface VisionRequest {
  bytes: Uint8Array;
  mimeType: string;
  prompt: string;
  model?: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CompletionOptions {
  model?: string;
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
  /** Raw prompt (e.g. SmolLM2 ChatML). When set, `messages` are ignored. */
  prompt?: string;
  /** Stop sequences for completion. */
  stop?: string[];
  /** Sampling top-k (forwarded to llama-cpp when supported). */
  topK?: number;
  /** Sampling top-p / nucleus (forwarded to llama-cpp when supported). */
  topP?: number;
  /**
   * Plain-text system rules for the OS built-in model (Apple Intelligence / Gemini Nano).
   * Used with `userPrompt`. GGUF providers ignore it.
   */
  instructions?: string;
  /**
   * Plain-text user prompt for the OS built-in model. When set, the fallback provider
   * sends `instructions` + `userPrompt` to the OS model and keeps `prompt` (ChatML) /
   * `messages` for GGUF. GGUF providers ignore it.
   */
  userPrompt?: string;
}

export type LoadModelOptions = {
  modelPath: string;
  /** Catalog id when known (preferred over inferring from path). */
  modelId?: string;
  contextId?: number;
  embedding?: boolean;
  /** Override llama.cpp n_ctx (chat default 2048, embed default 512). */
  nCtx?: number;
  /** Override llama.cpp n_batch. */
  nBatch?: number;
  /** Override llama.cpp n_gpu_layers (default 99). */
  nGpuLayers?: number;
  onProgress?: (progress: number) => void;
};

export type InferencePlatform = "capacitor" | "local-llm" | "hybrid";

/** Sentinel id when chat is the OS model (Apple Intelligence / Gemini Nano), not a GGUF. */
export const SYSTEM_LOCAL_LLM_CHAT_ID = "system-local-llm" as const;

/**
 * Platform-agnostic inference for on-device chat + GGUF embeddings.
 * Chat may be CapacitorGgufProvider (SmolLM) or Capacitor Local LLM (Apple Intelligence / Gemini Nano).
 */
export interface GgufInferenceProvider {
  readonly platform: InferencePlatform;
  /**
   * When true, `ensureModelReady` skips downloading SmolLM and does not load a chat GGUF.
   * Used when Apple Intelligence / Gemini Nano is ready. Embeddings still use BGE GGUF.
   */
  readonly skipChatGgufDownload?: boolean;

  loadModel(options: LoadModelOptions): Promise<void>;
  unloadModel?(contextId?: number): Promise<void>;

  complete(messages: ChatMessage[], options?: CompletionOptions): Promise<string>;

  /** Dense embedding for the currently loaded embedding model (e.g. BGE). */
  embedText?(text: string): Promise<number[]>;

  /** Multimodal: describe an image using a vision GGUF model */
  describeImage?(request: VisionRequest): Promise<string | null>;

  /** Multimodal: OCR / layout extraction for PDF or scanned docs */
  describeDocument?(request: VisionRequest): Promise<string | null>;
}

export type GgufProviderFactory = () => Promise<GgufInferenceProvider>;
