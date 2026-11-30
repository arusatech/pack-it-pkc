export type {
  GgufInferenceProvider,
  GgufProviderFactory,
  VisionRequest,
  ChatMessage,
  CompletionOptions,
  LoadModelOptions,
  InferencePlatform,
} from "./types.js";
export { SYSTEM_LOCAL_LLM_CHAT_ID } from "./types.js";

export {
  DEFAULT_OFFLINE_MODEL_ID,
  SMOL_CHAT_MODEL_ID,
  CHAT_MODEL_IDS,
  EMBEDDING_MODEL_IDS,
  BGE_EMBEDDING_DIMENSION,
  BGE_MICRO_V2_GGUF_URL,
  SMOL_CHAT_MODEL_GGUF_URL,
  createModelCatalog,
  getModelById,
  modelUrlForId,
  sameOriginOnnxUrl,
  resolveOnnxModelUrl,
  isChatCapableModel,
  listModels,
  type ModelCatalogEntry,
  type ModelCatalogStatus,
} from "./model-catalog.js";

export {
  downloadModel,
  download_model,
  isModelDownloaded,
  listDownloadedModels,
  getModelLocalPath,
  deleteModel,
  getAcharyaFsBridge,
  getAcharyaDownloadsRoot,
  ACHARYA_DOWNLOADS_DIR_NAME,
  type DownloadProgress,
  type DownloadedModelInfo,
  type DownloadModelOptions,
} from "./download-model.js";

export { explainModelFailure } from "./model-errors.js";

export {
  setActiveModelId,
  getActiveModelId,
  getLoadedModelId,
  clearLoadedModelId,
  ensureModelReady,
  ensureEmbeddingModelReady,
  listModelsWithStatus,
  type EnsureModelReadyOptions,
} from "./model-session.js";

export {
  getSystemLlmStatus,
  getSystemLlmEngine,
  trySystemLlmComplete,
  setSystemLlmPlugin,
  registerSystemLlmLoader,
  resetSystemLlmState,
  startSystemLlmDownload,
  SYSTEM_LLM_MAX_OUTPUT_TOKENS,
  SYSTEM_LLM_MAX_PROMPT_CHARS,
  SYSTEM_LLM_PROMPT_TIMEOUT_MS,
  SYSTEM_LLM_RECHECK_MS,
  toSystemLlmRequest,
  type SystemLlmStatus,
  type SystemLlmAvailability,
  type SystemLlmPlugin,
  type SystemLlmRequest,
  type SystemLlmEngine,
  type TextGenerationEngine,
} from "./system-llm.js";

export {
  FallbackInferenceProvider,
  createFallbackProvider,
  asFallbackProvider,
  isFallbackProvider,
  isSystemLlmAvailable,
  type FallbackProviderOptions,
  type CompletionResult,
  type GgufFallbackSource,
} from "./fallback-provider.js";
