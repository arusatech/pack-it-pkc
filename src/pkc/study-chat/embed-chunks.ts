/**
 * Lazy Study chunk embeddings — computed by the executor, never packed into PKC.
 */

import type { GgufInferenceProvider } from "../../inference/types.js";
import { ensureEmbeddingModelReady } from "../../inference/model-session.js";
import {
  BGE_EMBEDDING_DIMENSION,
  DEFAULT_OFFLINE_MODEL_ID,
} from "../../inference/model-catalog.js";
import type { StudyPipelineConfig } from "../study-rag-config.js";

export type StudyChunkEmbeddingRecord = {
  chunkId: string;
  text: string;
  embedding: number[];
};

export type StudyEmbeddingCacheKeyParts = {
  contentFingerprint: string;
  embeddingModelId: string;
  dimensions: number;
};

/** Async cache for corpus vectors (in-memory or host IndexedDB). */
export interface StudyEmbeddingCache {
  get(key: string): Promise<StudyChunkEmbeddingRecord[] | null>;
  set(key: string, records: StudyChunkEmbeddingRecord[]): Promise<void>;
  clear?(): Promise<void> | void;
}

export function studyEmbeddingCacheKey(parts: StudyEmbeddingCacheKeyParts): string {
  return `${parts.contentFingerprint}|${parts.embeddingModelId}|${parts.dimensions}`;
}

/** Stable fingerprint of ordered searchable corpus texts. */
export function fingerprintStudyCorpus(
  chunks: Array<{ chunkId: string; text: string }>,
): string {
  // FNV-1a 32 over "id\\0text\\n" units — fast, good enough for cache isolation.
  let h = 0x811c9dc5;
  const feed = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
  };
  for (const c of chunks) {
    feed(c.chunkId);
    h ^= 0;
    h = Math.imul(h, 0x01000193);
    feed(c.text);
    h ^= 0x0a;
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

class MemoryStudyEmbeddingCache implements StudyEmbeddingCache {
  private readonly map = new Map<string, StudyChunkEmbeddingRecord[]>();

  async get(key: string): Promise<StudyChunkEmbeddingRecord[] | null> {
    return this.map.get(key) ?? null;
  }

  async set(key: string, records: StudyChunkEmbeddingRecord[]): Promise<void> {
    this.map.set(key, records);
  }

  clear(): void {
    this.map.clear();
  }
}

const defaultMemoryCache = new MemoryStudyEmbeddingCache();

export function getDefaultStudyEmbeddingCache(): StudyEmbeddingCache {
  return defaultMemoryCache;
}

export function clearDefaultStudyEmbeddingCache(): void {
  defaultMemoryCache.clear();
}

export type EnsureStudyChunkEmbeddingsOptions = {
  provider: GgufInferenceProvider;
  pipeline: StudyPipelineConfig;
  embeddingModelId?: string;
  cache?: StudyEmbeddingCache;
  onStatus?: (msg: string) => void;
};

/**
 * Ensure all corpus chunks have embeddings (cache hit or BGE batch).
 */
export async function ensureStudyChunkEmbeddings(
  corpus: Array<{ chunkId: string; text: string }>,
  opts: EnsureStudyChunkEmbeddingsOptions,
): Promise<{
  records: StudyChunkEmbeddingRecord[];
  cacheKey: string;
  fromCache: boolean;
  dimensions: number;
  embeddingModelId: string;
}> {
  const embeddingModelId = opts.embeddingModelId ?? DEFAULT_OFFLINE_MODEL_ID;
  const cache = opts.cache ?? getDefaultStudyEmbeddingCache();
  const fingerprint = fingerprintStudyCorpus(corpus);
  // Dimensions may be unknown until first embed; probe cache with configured dim first.
  const configuredDim = opts.pipeline.embeddingDimensions || BGE_EMBEDDING_DIMENSION;
  const probeKey = studyEmbeddingCacheKey({
    contentFingerprint: fingerprint,
    embeddingModelId,
    dimensions: configuredDim,
  });

  const cached = await cache.get(probeKey);
  if (cached && cached.length === corpus.length) {
    return {
      records: cached,
      cacheKey: probeKey,
      fromCache: true,
      dimensions: cached[0]?.embedding.length ?? configuredDim,
      embeddingModelId,
    };
  }

  if (!opts.provider.embedText) {
    throw new Error("Provider has no embedText()");
  }

  opts.onStatus?.(`Loading embedding model ${embeddingModelId}…`);
  await ensureEmbeddingModelReady(opts.provider, embeddingModelId, {
    onStatus: opts.onStatus,
    nCtx: opts.pipeline.embeddingNCtx,
  });

  const records: StudyChunkEmbeddingRecord[] = [];
  for (let i = 0; i < corpus.length; i++) {
    const item = corpus[i]!;
    opts.onStatus?.(`Embedding chunks ${i + 1}/${corpus.length}…`);
    const embedding = await opts.provider.embedText!(item.text);
    if (!embedding?.length) {
      throw new Error(`Empty embedding for chunk ${item.chunkId}`);
    }
    records.push({ chunkId: item.chunkId, text: item.text, embedding });
  }

  const dimensions = records[0]?.embedding.length ?? configuredDim;
  const cacheKey = studyEmbeddingCacheKey({
    contentFingerprint: fingerprint,
    embeddingModelId,
    dimensions,
  });
  await cache.set(cacheKey, records);
  // Also store under configured dim key when they match so probe hits next time.
  if (cacheKey !== probeKey) {
    await cache.set(probeKey, records);
  }

  return { records, cacheKey, fromCache: false, dimensions, embeddingModelId };
}
