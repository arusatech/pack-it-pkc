/**
 * Study PKC retrieval: FlexSearch BM25 + BGE vector hybrid via USearch / exact cosine.
 * Off-topic queries (weak cosine + no lexical overlap) return empty snippets → "not found".
 *
 * Study v3 packs store text only; corpus vectors are embedded lazily and cached.
 */

import type { GgufInferenceProvider } from "../../inference/types.js";
import { ensureEmbeddingModelReady } from "../../inference/model-session.js";
import {
  BGE_EMBEDDING_DIMENSION,
  DEFAULT_OFFLINE_MODEL_ID,
} from "../../inference/model-catalog.js";
import {
  resolveStudyPipelineConfig,
  type StudyPipelineConfig,
} from "../study-rag-config.js";
import type { PkcStudyDocument } from "../study-types.js";
import { createStudyVectorIndex } from "../vector/create-index.js";
import type { StudyVectorIndex } from "../vector/types.js";
import { studyBm25 } from "./bm25.js";
import {
  clearDefaultStudyEmbeddingCache,
  ensureStudyChunkEmbeddings,
  fingerprintStudyCorpus,
  type StudyEmbeddingCache,
} from "./embed-chunks.js";
import { fuseRankedLists, type RankedChunk } from "./hybrid.js";
import { assessStudyRetrievalRelevance, lexicalOverlapRatio } from "./relevance.js";

export type StudyRetrieveMode = "hybrid" | "bm25-only" | "bm25-no-vectors" | "no-match";

export interface StudyRetrieveResult {
  snippets: string[];
  ranked: RankedChunk[];
  mode: StudyRetrieveMode;
  /** Which dense index backed the vector arm (when hybrid). */
  vectorBackend?: StudyVectorIndex["backend"];
  /** Why retrieval was accepted or rejected. */
  relevance?: ReturnType<typeof assessStudyRetrievalRelevance>;
  /** True when corpus vectors came from cache this call. */
  embeddingsFromCache?: boolean;
}

export type RetrieveStudyContextOptions = {
  provider?: GgufInferenceProvider | null;
  /** When true (default), load BGE, embed corpus if needed, and run vector arm. */
  useVectors?: boolean;
  /** Host pipeline overrides (merged with defaults). */
  pipeline?: Partial<StudyPipelineConfig>;
  /** Explicit Top_K overrides (win over pipeline when set). */
  bm25Limit?: number;
  vectorLimit?: number;
  fuseCap?: number;
  /** Embedding model id (default BGE micro). */
  embeddingModelId?: string;
  /** Optional durable cache (IndexedDB); defaults to in-memory. */
  embeddingCache?: StudyEmbeddingCache;
  onStatus?: (msg: string) => void;
};

/** Build searchable corpus: RAG chunks + flash cards + MCQs. */
export function collectStudySearchChunks(
  doc: PkcStudyDocument,
): Array<{ chunkId: string; text: string }> {
  const out: Array<{ chunkId: string; text: string }> = [];

  for (const c of doc.chunks ?? []) {
    const text = (c.text ?? "").trim();
    if (!text) continue;
    out.push({
      chunkId: c.chunkId || `chunk-${out.length}`,
      text,
    });
  }

  for (const fc of doc.flashCards ?? []) {
    const text = [fc.info, fc.solution?.text].filter(Boolean).join("\n").trim();
    if (!text) continue;
    out.push({ chunkId: `flash:${fc.id}`, text });
  }

  for (const m of doc.mcqs ?? []) {
    const text = [m.question, ...(m.options ?? []), m.explanation]
      .filter(Boolean)
      .join("\n")
      .trim();
    if (!text) continue;
    out.push({ chunkId: `mcq:${m.id}`, text });
  }

  if (out.length === 0 && doc.markdown?.trim()) {
    const parts = doc.markdown
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length > 40);
    parts.forEach((text, i) => out.push({ chunkId: `md-${i}`, text }));
  }

  return out;
}

function docIndexKey(doc: PkcStudyDocument): string {
  const corpus = collectStudySearchChunks(doc);
  return `${doc.source ?? "study"}|${doc.createdAt}|${fingerprintStudyCorpus(corpus)}|${corpus.length}`;
}

function ensureBm25Index(doc: PkcStudyDocument): string {
  const key = docIndexKey(doc);
  if (!studyBm25.has(key)) {
    studyBm25.buildIndex(
      key,
      collectStudySearchChunks(doc).map((c) => ({ chunkId: c.chunkId, text: c.text })),
    );
  }
  return key;
}

type CachedVectorIndex = {
  key: string;
  index: StudyVectorIndex;
};

const vectorIndexCache = new Map<string, CachedVectorIndex>();

async function ensureVectorIndex(
  indexKey: string,
  withVectors: Array<{ chunkId: string; text: string; embedding: number[] }>,
  pipeline: StudyPipelineConfig,
  dimensions: number,
): Promise<StudyVectorIndex> {
  const cached = vectorIndexCache.get(indexKey);
  if (cached && cached.index.size() === withVectors.length) {
    return cached.index;
  }

  const index = await createStudyVectorIndex(dimensions || BGE_EMBEDDING_DIMENSION, {
    usearchConnectivity: pipeline.usearchConnectivity,
    usearchExpansionAdd: pipeline.usearchExpansionAdd,
    usearchExpansionSearch: pipeline.usearchExpansionSearch,
  });
  index.add(
    withVectors.map((c) => ({
      chunkId: c.chunkId,
      text: c.text,
      embedding: c.embedding,
    })),
  );
  vectorIndexCache.set(indexKey, { key: indexKey, index });
  return index;
}

/** Drop cached dense indexes (tests / memory pressure). */
export function clearStudyVectorIndexCache(): void {
  vectorIndexCache.clear();
  clearDefaultStudyEmbeddingCache();
}

function attachBestVectorScores(
  fused: RankedChunk[],
  vectorHits: RankedChunk[],
): RankedChunk[] {
  const byId = new Map(vectorHits.map((h) => [h.chunkId, h.vectorScore ?? h.score]));
  return fused.map((h) => ({
    ...h,
    vectorScore: byId.get(h.chunkId),
  }));
}

/**
 * Lexical scan over the full corpus so substring hits like "chemistry" inside
 * "Electrochemistry", or fuzzy "Daniel"≈"Daniell", still enter the fuse list
 * when FlexSearch token search misses them.
 */
function lexicalCorpusHits(
  corpus: Array<{ chunkId: string; text: string }>,
  query: string,
  limit: number,
): RankedChunk[] {
  if (limit <= 0 || corpus.length === 0) return [];
  const scored: RankedChunk[] = [];
  for (const chunk of corpus) {
    const overlap = lexicalOverlapRatio(query, chunk.text);
    if (overlap <= 0) continue;
    scored.push({
      chunkId: chunk.chunkId,
      text: chunk.text,
      score: overlap,
    });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0;
  });
  return scored.slice(0, limit);
}

function gateRelevant(
  query: string,
  ranked: RankedChunk[],
  mode: StudyRetrieveMode,
  pipeline: StudyPipelineConfig,
  vectorBackend?: StudyVectorIndex["backend"],
  embeddingsFromCache?: boolean,
): StudyRetrieveResult {
  const relevance = assessStudyRetrievalRelevance(query, ranked, {
    minVectorScore: pipeline.minVectorScore,
    minLexicalOverlap: pipeline.minLexicalOverlap,
  });
  if (!relevance.relevant || ranked.length === 0) {
    return {
      snippets: [],
      ranked: [],
      mode: "no-match",
      vectorBackend,
      relevance,
      embeddingsFromCache,
    };
  }
  return {
    snippets: ranked.map((r) => r.text).filter(Boolean),
    ranked,
    mode,
    vectorBackend,
    relevance,
    embeddingsFromCache,
  };
}

export async function retrieveStudyContext(
  doc: PkcStudyDocument,
  query: string,
  opts?: RetrieveStudyContextOptions,
): Promise<StudyRetrieveResult> {
  const q = query.trim();
  const pipeline = resolveStudyPipelineConfig(opts?.pipeline);
  const bm25Limit = opts?.bm25Limit ?? pipeline.bm25TopK;
  const vectorLimit = opts?.vectorLimit ?? pipeline.vectorTopK;
  const fuseCap = opts?.fuseCap ?? pipeline.fuseTopK;

  const indexKey = ensureBm25Index(doc);
  const bm25Hits = studyBm25.search(indexKey, q, bm25Limit).map(
    (h): RankedChunk => ({
      chunkId: h.chunkId,
      text: h.text,
      score: h.score,
    }),
  );

  const corpus = collectStudySearchChunks(doc);
  // Substring / fuzzy lexical arm (chemistry⊂Electrochemistry, Daniel≈Daniell).
  const lexicalHits = lexicalCorpusHits(corpus, q, bm25Limit);
  const lexicalBm25 = fuseRankedLists(bm25Hits, lexicalHits, Math.max(bm25Limit, lexicalHits.length));

  const provider = opts?.provider ?? null;
  const wantVectors =
    opts?.useVectors !== false && corpus.length > 0 && !!provider?.embedText;

  if (!wantVectors) {
    const ranked = lexicalBm25.slice(0, fuseCap);
    return gateRelevant(
      q,
      ranked,
      provider?.embedText ? "bm25-only" : "bm25-no-vectors",
      pipeline,
    );
  }

  try {
    const embedded = await ensureStudyChunkEmbeddings(corpus, {
      provider: provider!,
      pipeline,
      embeddingModelId: opts?.embeddingModelId ?? DEFAULT_OFFLINE_MODEL_ID,
      cache: opts?.embeddingCache,
      onStatus: opts?.onStatus,
    });

    opts?.onStatus?.("Embedding query for hybrid retrieval…");
    await ensureEmbeddingModelReady(
      provider!,
      opts?.embeddingModelId ?? DEFAULT_OFFLINE_MODEL_ID,
      {
        onStatus: opts?.onStatus,
        nCtx: pipeline.embeddingNCtx,
      },
    );
    const queryVec = await provider!.embedText!(q);
    opts?.onStatus?.("Searching USearch / vector index…");
    const vectorIndexKey = `${indexKey}|${embedded.cacheKey}`;
    const vectorIndex = await ensureVectorIndex(
      vectorIndexKey,
      embedded.records,
      pipeline,
      embedded.dimensions,
    );
    const vectorHits = vectorIndex
      .search(queryVec, vectorLimit)
      .filter((h) => h.score >= pipeline.minVectorScore)
      .map(
        (h): RankedChunk => ({
          chunkId: h.chunkId,
          text: h.text,
          score: h.score,
          vectorScore: h.score,
        }),
      );

    const fused = attachBestVectorScores(
      fuseRankedLists(vectorHits, lexicalBm25, fuseCap),
      vectorHits,
    );
    return gateRelevant(
      q,
      fused,
      "hybrid",
      pipeline,
      vectorIndex.backend,
      embedded.fromCache,
    );
  } catch {
    const ranked = lexicalBm25.slice(0, fuseCap);
    return gateRelevant(q, ranked, "bm25-only", pipeline);
  }
}
