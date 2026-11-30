/**
 * Load Study/plain PKC and answer questions (annadata PremodelService chat parity).
 */

import type { GgufInferenceProvider } from "../../inference/types.js";
import { getActiveModelId } from "../../inference/model-session.js";
import { asFallbackProvider } from "../../inference/fallback-provider.js";
import type { TextGenerationEngine } from "../../inference/system-llm.js";
import { isPkcMagicV1, unpackPkc, type PkcDocument } from "../pack.js";
import { unpackStudyPkc } from "../pack-study.js";
import { PKC_STUDY_VERSION, type PkcStudyDocument, type RagChunk } from "../study-types.js";
import { retrieveStudyContext } from "./retrieve.js";
import type { StudyEmbeddingCache } from "./embed-chunks.js";
import { resolveStudyChatImages, passageTextsForAnswer, stripReplyImageArtifacts, type StudyChatImage } from "./images.js";
import {
  STUDY_CHAT_NO_CONTEXT_FALLBACK,
  STUDY_CHAT_RAG_STOP,
  buildStudyRagChatPrompt,
  buildStudyRagPlainPrompt,
  clampStudyChatReply,
  extractStudyReplyFromContext,
} from "./reply.js";
import { packSentencesIntoChunks, splitSentences } from "../study-chunk.js";
import {
  resolveStudyPipelineConfig,
  type StudyPipelineConfig,
} from "../study-rag-config.js";
import { assessStudyRetrievalRelevance } from "./relevance.js";

function chunkMarkdown(markdown: string): RagChunk[] {
  const sentences = splitSentences(markdown);
  const units =
    sentences.length > 0
      ? packSentencesIntoChunks(sentences)
      : markdown.trim()
        ? packSentencesIntoChunks([markdown.trim()])
        : [];

  return units.map((text, idx) => ({
    chunkId: `md-${idx}`,
    blockId: `md-${idx}`,
    page: 1,
    kind: "text" as const,
    text,
  }));
}

function pkcDocumentToStudyDoc(doc: PkcDocument): PkcStudyDocument {
  const markdown = typeof doc.markdown === "string" ? doc.markdown : "";
  const chunks = chunkMarkdown(markdown);
  return {
    version: PKC_STUDY_VERSION,
    title: doc.title ?? null,
    source: doc.source ?? null,
    createdAt: doc.createdAt || new Date().toISOString(),
    markdown,
    blocks: [],
    chunks,
    flashCards: [],
    mcqs: [],
    assets: [],
    games: [],
    models: { chat: null },
    stats: {
      blockCount: 0,
      chunkCount: chunks.length,
      assetCount: 0,
      flashCardCount: 0,
      mcqCount: 0,
      gameCount: 0,
    },
    warnings: ["Loaded as plain PKC (markdown only) — no flash cards or MCQs."],
  };
}

/** Load Study PKC (v3) or plain markdown PKC (v1) for chat. */
export function loadPkcForChat(bytes: Uint8Array): PkcStudyDocument {
  // Prefer container magic: v2 = Study, v1 = plain markdown JSON.
  if (!isPkcMagicV1(bytes)) {
    try {
      return unpackStudyPkc(bytes);
    } catch (err) {
      throw new Error(
        `Unsupported PKC file (expected Study PKC v${PKC_STUDY_VERSION}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  try {
    const peeked = unpackPkc(bytes) as PkcDocument & { version?: number };
    const version = Number(peeked.version ?? 0);
    // Reject legacy Study v2 that was stored in container v1.
    if (version === 2) {
      throw new Error(
        "Legacy Study PKC v2 is no longer supported. Re-generate with pack-it-pkc ≥ 1.2.4.",
      );
    }
    if (typeof peeked.markdown === "string") return pkcDocumentToStudyDoc(peeked);
  } catch (err) {
    if (err instanceof Error && /Legacy Study PKC v2/.test(err.message)) throw err;
    /* fall through */
  }

  try {
    return unpackStudyPkc(bytes);
  } catch (err) {
    throw new Error(
      `Unsupported PKC file (expected v1 markdown or Study PKC v${PKC_STUDY_VERSION}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

export interface AnswerStudyQuestionOptions {
  doc: PkcStudyDocument;
  query: string;
  provider: GgufInferenceProvider | null;
  chatModelId?: string | null;
  /** Load BGE, embed corpus if needed, and fuse vector hits (default true). */
  useVectors?: boolean;
  /** Host overrides for retrieval + Smol generation knobs. */
  pipeline?: Partial<StudyPipelineConfig>;
  /** Optional durable embedding cache (e.g. IndexedDB). */
  embeddingCache?: StudyEmbeddingCache;
  onStatus?: (msg: string) => void;
}

export interface AnswerStudyQuestionResult {
  text: string;
  mode: "extractive" | "generative" | "no-context";
  retrievalMode: string;
  /**
   * Model that wrote a `generative` reply: the OS built-in model
   * (`apple-intelligence` / `gemini-nano`) or GGUF (`llama-cpp-pro`).
   * Unset for `extractive` and `no-context` replies.
   */
  engine?: TextGenerationEngine;
  /** Diagrams whose OCR overlaps the reply / ranked passages. */
  images?: StudyChatImage[];
}

function withOverlappingImages(
  doc: PkcStudyDocument,
  ranked: Parameters<typeof resolveStudyChatImages>[1],
  result: AnswerStudyQuestionResult,
  query: string,
): AnswerStudyQuestionResult {
  const text = stripReplyImageArtifacts(result.text);
  const images = resolveStudyChatImages(doc, ranked, {
    maxImages: 3,
    passageText: text,
    query,
  });
  const next = { ...result, text };
  return images.length ? { ...next, images } : next;
}

/**
 * Answer a question against a Study PKC document.
 * Extractive-first; generative only when retrieval is on-topic.
 * Off-topic queries return {@link STUDY_CHAT_NO_CONTEXT_FALLBACK} (no hallucination).
 * Figures are attached via OCR overlap with the reply/snippets — never dumped into text.
 */
export async function answerStudyQuestion(
  opts: AnswerStudyQuestionOptions,
): Promise<AnswerStudyQuestionResult> {
  const q = opts.query.trim();
  if (!q) {
    return { text: "", mode: "no-context", retrievalMode: "none" };
  }

  const pipeline = resolveStudyPipelineConfig(opts.pipeline);
  const replyClamp = {
    maxWords: pipeline.maxReplyWords,
    maxSentences: pipeline.maxReplySentences,
  };

  const {
    snippets,
    ranked,
    mode: retrievalMode,
    relevance,
  } = await retrieveStudyContext(opts.doc, q, {
    provider: opts.provider,
    useVectors: opts.useVectors,
    pipeline,
    embeddingCache: opts.embeddingCache,
    onStatus: opts.onStatus,
  });

  if (!snippets.length || retrievalMode === "no-match" || relevance?.relevant === false) {
    return {
      text: STUDY_CHAT_NO_CONTEXT_FALLBACK,
      mode: "no-context",
      retrievalMode: retrievalMode === "no-match" ? "no-match" : retrievalMode,
    };
  }

  const answerSnippets = passageTextsForAnswer(opts.doc, ranked);
  if (!answerSnippets.length) {
    // Image OCR may have ranked, but replies come from prose/formula only.
    return {
      text: STUDY_CHAT_NO_CONTEXT_FALLBACK,
      mode: "no-context",
      retrievalMode,
    };
  }

  // Relevance gate applies to BOTH extractive and generative paths.
  // Without this, off-topic queries (e.g. "python fibonacci" on electrochemistry PKC)
  // get an extractive snippet that happens to share a common token ("code" in "anode").
  const gate = relevance ?? assessStudyRetrievalRelevance(q, ranked, {
    minVectorScore: pipeline.minVectorScore,
    minLexicalOverlap: pipeline.minLexicalOverlap,
  });
  if (!gate.relevant) {
    return {
      text: STUDY_CHAT_NO_CONTEXT_FALLBACK,
      mode: "no-context",
      retrievalMode: "no-match",
    };
  }

  const extractive = extractStudyReplyFromContext(q, answerSnippets, replyClamp);
  if (extractive) {
    return withOverlappingImages(opts.doc, ranked, {
      text: extractive,
      mode: "extractive",
      retrievalMode,
    }, q);
  }

  if (!opts.provider) {
    return {
      text: STUDY_CHAT_NO_CONTEXT_FALLBACK,
      mode: "no-context",
      retrievalMode,
    };
  }

  const chatModelId = opts.chatModelId || getActiveModelId();
  // OS model first; the GGUF chat model is only downloaded/loaded if that returns nothing.
  const llm = asFallbackProvider(opts.provider, {
    chatModelId,
    requireChatCapable: true,
    onStatus: opts.onStatus,
    nCtx: pipeline.chatNCtx,
    loadingMessage: "Loading chat model…",
  });
  try {
    // Two prompts: plain text for Apple Intelligence / Gemini Nano, ChatML for SmolLM2 GGUF.
    const plain = buildStudyRagPlainPrompt(q, answerSnippets);
    const request = {
      prompt: buildStudyRagChatPrompt(q, answerSnippets),
      instructions: plain.instructions,
      userPrompt: plain.prompt,
      maxTokens: pipeline.nPredict,
      stop: STUDY_CHAT_RAG_STOP,
    };
    let { text: reply, engine } = await llm.completeDetailed([], {
      ...request,
      temperature: pipeline.temperature,
    });

    let cleaned = clampStudyChatReply(reply, replyClamp);
    if (!cleaned) {
      ({ text: reply, engine } = await llm.completeDetailed([], {
        ...request,
        temperature: pipeline.temperatureRetry,
      }));
      cleaned = clampStudyChatReply(reply, replyClamp);
    }

    if (!cleaned) {
      return {
        text: STUDY_CHAT_NO_CONTEXT_FALLBACK,
        mode: "no-context",
        retrievalMode,
      };
    }

    return withOverlappingImages(opts.doc, ranked, {
      text: cleaned,
      mode: "generative",
      retrievalMode,
      engine,
    }, q);
  } catch {
    return {
      text: STUDY_CHAT_NO_CONTEXT_FALLBACK,
      mode: "no-context",
      retrievalMode,
    };
  }
}
