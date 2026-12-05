import { SYSTEM_LOCAL_LLM_CHAT_ID, type GgufInferenceProvider } from "../inference/types.js";
import {
  SMOL_CHAT_MODEL_ID,
} from "../inference/model-catalog.js";
import { getActiveModelId, getLoadedModelId } from "../inference/model-session.js";
import { explainModelFailure } from "../inference/model-errors.js";
import {
  asFallbackProvider,
  type FallbackInferenceProvider,
} from "../inference/fallback-provider.js";
import type { PdfDocumentBlocks } from "../pdf/pdf-block-types.js";
import { defaultPkcStudyIcon } from "./default-pkc-icon.js";
import { packStudyPkc } from "./pack-study.js";
import { normalizeStudyIcon } from "./study-icon.js";
import { generateFlashCards, generateMcqsFromFlashCards } from "./study-cards.js";
import { chunkStudyBlocks } from "./study-chunk.js";
import { blocksToStudyDocumentParts } from "./study-from-blocks.js";
import {
  resolveStudyPipelineConfig,
  type StudyPipelineConfig,
} from "./study-rag-config.js";
import {
  PKC_STUDY_VERSION,
  type PkcStudyDocument,
  type PkcStudyIcon,
  type PkcStudyStats,
} from "./study-types.js";

export type GenerateStudyPkcOptions = {
  title?: string | null;
  source?: string | null;
  /**
   * List icon. When omitted, embeds {@link defaultPkcStudyIcon}.
   * Pass `null` to omit an icon from the packed catalog.
   */
  icon?: PkcStudyIcon | null;
  llmProvider?: GgufInferenceProvider | null;
  /** @deprecated Ignored — embeddings are computed by the executor at chat time. */
  embeddingProvider?: GgufInferenceProvider | null;
  chatModelId?: string;
  /** @deprecated Ignored — embeddings are not packed into Study PKC v3. */
  embeddingModelId?: string;
  onProgress?: (message: string) => void;
  generateFlashMcq?: boolean;
  /**
   * @deprecated Ignored — Study PKC v3 never stores embedding vectors.
   * The executor embeds chunks lazily with BGE.
   */
  generateEmbeddings?: boolean;
  /**
   * When true (default), use the LLM for flash answers: the OS built-in model first,
   * then Smol GGUF (downloaded/loaded on first fallback only).
   * Set false to finish faster with rule-based flashcards only.
   */
  loadChatModelIfNeeded?: boolean;
  /** Max ms to wait for the GGUF chat model load on fallback (default 120s). */
  chatModelLoadTimeoutMs?: number;
  /** @deprecated Ignored — no pack-time embedding. */
  embeddingModelLoadTimeoutMs?: number;
  /** Host overrides for chunk / Smol RAG knobs. */
  pipeline?: Partial<StudyPipelineConfig>;
};

export type GenerateStudyPkcResult = {
  document: PkcStudyDocument;
  pkc: Uint8Array;
  warnings: string[];
};

function buildStats(doc: Omit<PkcStudyDocument, "stats">): PkcStudyStats {
  return {
    blockCount: doc.blocks.length,
    chunkCount: doc.chunks.length,
    assetCount: doc.assets.length,
    flashCardCount: doc.flashCards.length,
    mcqCount: doc.mcqs.length,
    gameCount: doc.games.length,
  };
}

/**
 * Build a Study PKC v3 (blocks + text chunks + binary image assets + flash/MCQ).
 * Embedding vectors are not packed — the host runs BGE lazily at chat time.
 */
export async function generateStudyPkc(
  pdfBlocks: PdfDocumentBlocks,
  options: GenerateStudyPkcOptions = {},
): Promise<GenerateStudyPkcResult> {
  const warnings: string[] = [];
  const onProgress = options.onProgress;
  const pipeline = resolveStudyPipelineConfig(options.pipeline);
  const wantFlash = options.generateFlashMcq !== false;
  const chatModelId = options.chatModelId ?? getActiveModelId() ?? SMOL_CHAT_MODEL_ID;
  const llm = options.llmProvider ?? null;
  const loadChatIfNeeded = options.loadChatModelIfNeeded !== false;
  const chatLoadTimeout = options.chatModelLoadTimeoutMs ?? 120_000;

  onProgress?.("Mapping blocks…");
  const { blocks, markdown, assets } = blocksToStudyDocumentParts(pdfBlocks);

  onProgress?.("Chunking for RAG…");
  const chunks = chunkStudyBlocks(blocks, {
    chunkSizeTokens: pipeline.chunkSizeTokens,
    chunkOverlapTokens: pipeline.chunkOverlapTokens,
  });

  if (options.generateEmbeddings === true) {
    warnings.push(
      "generateEmbeddings is ignored in Study PKC v3 — embeddings are computed by the executor at chat time.",
    );
  }

  let flashCards = [] as Awaited<ReturnType<typeof generateFlashCards>>;
  let mcqs = [] as ReturnType<typeof generateMcqsFromFlashCards>;
  let usedChatModel: string | null = null;

  if (wantFlash) {
    let chatProvider: FallbackInferenceProvider | null = null;
    const chatAlreadyLoaded = !!llm && getLoadedModelId() === chatModelId;

    if (llm && (chatAlreadyLoaded || loadChatIfNeeded)) {
      // OS model first; the GGUF chat model is only downloaded/loaded if that returns nothing.
      chatProvider = asFallbackProvider(llm, {
        chatModelId,
        onStatus: onProgress,
        nCtx: pipeline.chatNCtx,
        loadTimeoutMs: chatLoadTimeout,
        loadingMessage: `Loading chat model ${chatModelId} (~100 MB). Needs free disk to download and free RAM to load…`,
      });
      onProgress?.(
        chatAlreadyLoaded
          ? `Using loaded chat model ${chatModelId} for flash answers…`
          : "Using on-device model for flash answers…",
      );
    } else {
      const skipMsg = explainModelFailure(chatModelId, "skipped for speed", "skip");
      onProgress?.(skipMsg);
      if (llm) {
        warnings.push(skipMsg);
      } else {
        warnings.push(
          "No LLM provider — flashcards use rule-based answers only; MCQs still generated from flash peers.",
        );
      }
    }

    onProgress?.("Generating flashcards…");
    flashCards = await generateFlashCards(blocks, chatProvider, onProgress);

    if (chatProvider) {
      if (chatProvider.usedEngines.has("llama-cpp-pro")) usedChatModel = chatModelId;
      else if (chatProvider.usedEngines.size > 0) usedChatModel = SYSTEM_LOCAL_LLM_CHAT_ID;
      else if (chatAlreadyLoaded) usedChatModel = chatModelId;

      const err = chatProvider.ggufLoadError;
      if (err) {
        const msg = explainModelFailure(
          chatModelId,
          err,
          /timed out/i.test(String(err)) ? "timeout" : "load",
        );
        onProgress?.(msg);
        warnings.push(
          chatProvider.usedEngines.size > 0
            ? `Chat model unavailable — some flash answers are rule-based. ${msg}`
            : `Chat model unavailable — using rule-based flash answers only. ${msg}`,
        );
      }
    }

    onProgress?.("Building MCQs from flashcards…");
    mcqs = generateMcqsFromFlashCards(flashCards);
  }

  const icon =
    options.icon === null
      ? undefined
      : normalizeStudyIcon(options.icon) ??
        normalizeStudyIcon(defaultPkcStudyIcon());

  const draft: Omit<PkcStudyDocument, "stats"> = {
    version: PKC_STUDY_VERSION,
    title: options.title ?? pdfBlocks.title ?? null,
    source: options.source ?? null,
    createdAt: new Date().toISOString(),
    markdown,
    blocks,
    chunks,
    flashCards,
    mcqs,
    assets,
    games: [],
    models: {
      chat: usedChatModel,
    },
    warnings: warnings.length ? warnings : undefined,
    ...(icon ? { icon } : {}),
  };

  const document: PkcStudyDocument = {
    ...draft,
    stats: buildStats(draft),
  };

  onProgress?.("Packing study PKC…");
  const pkc = packStudyPkc(document);
  onProgress?.(
    `Study PKC ready · ${document.stats.blockCount} blocks · ${document.stats.chunkCount} chunks · ${document.stats.assetCount} assets · ${document.stats.flashCardCount} flash · ${document.stats.mcqCount} MCQ`,
  );

  return { document, pkc, warnings };
}
