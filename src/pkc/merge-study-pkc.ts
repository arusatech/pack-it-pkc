import { packStudyPkc, unpackStudyPkc } from "./pack-study.js";
import { normalizeStudyGames } from "./games/assemble-game.js";
import {
  PKC_STUDY_VERSION,
  type FlashCard,
  type Mcq,
  type PkcStudyDocument,
  type PkcStudyVideo,
  type RagChunk,
  type StudyAsset,
  type StudyBlock,
  type StudyGame,
} from "./study-types.js";
import { hashBytesHex } from "./study-assets.js";
import { withVideoTranscriptChunks } from "./study-video.js";

export type MergeStudySource = {
  /** Display / section label (usually the source file name). */
  label: string;
  document: PkcStudyDocument;
};

export type MergeStudyDocumentsOptions = {
  /** Output title. Defaults to the first document's title (or first label). */
  title?: string | null;
  /** Output source field. Defaults to the first label. */
  source?: string | null;
};

function prefixId(docIdx: number, id: string): string {
  const safe = id && id.trim() ? id.trim() : `auto-${docIdx}`;
  // Avoid double-prefixing if already merged once.
  if (safe.startsWith(`m${docIdx}_`)) return safe;
  return `m${docIdx}_${safe}`;
}

function remapBlock(docIdx: number, block: StudyBlock, assetIdMap: Map<string, string>): StudyBlock {
  const next: StudyBlock = { ...block, id: prefixId(docIdx, block.id) };
  if (block.assetId) {
    const mapped = assetIdMap.get(block.assetId);
    if (mapped) next.assetId = mapped;
  }
  return next;
}

function remapChunk(docIdx: number, chunk: RagChunk): RagChunk {
  return {
    ...chunk,
    chunkId: prefixId(docIdx, chunk.chunkId),
    blockId: prefixId(docIdx, chunk.blockId),
  };
}

function remapFlashCard(docIdx: number, card: FlashCard): FlashCard {
  return {
    ...card,
    id: prefixId(docIdx, card.id),
    blockId: prefixId(docIdx, card.blockId),
    solution: {
      ...card.solution,
      imageIds: card.solution?.imageIds?.map((id) => prefixId(docIdx, id)),
    },
  };
}

function remapMcq(docIdx: number, mcq: Mcq): Mcq {
  return {
    ...mcq,
    id: prefixId(docIdx, mcq.id),
    blockId: prefixId(docIdx, mcq.blockId),
    imageIds: mcq.imageIds?.map((id) => prefixId(docIdx, id)),
  };
}

function remapVideo(docIdx: number, video: PkcStudyVideo, assetIdMap: Map<string, string>): PkcStudyVideo {
  return {
    ...video,
    id: prefixId(docIdx, video.id),
    ...(video.assetId ? { assetId: assetIdMap.get(video.assetId) ?? video.assetId } : {}),
    cues: (video.cues ?? []).map((cue) => ({
      ...cue,
      id: prefixId(docIdx, cue.id),
      target: { ...cue.target, id: prefixId(docIdx, cue.target.id) },
    })),
  };
}

function remapGame(docIdx: number, game: StudyGame): StudyGame {
  return {
    ...game,
    id: prefixId(docIdx, game.id),
  };
}

function sectionMarkdown(label: string, markdown: string): string {
  const body = (markdown ?? "").trim();
  const heading = `## Merged from: ${label}`;
  if (!body) return heading;
  return `${heading}\n\n${body}`;
}

function rewriteAssetRefsInMarkdown(markdown: string, assetIdMap: Map<string, string>): string {
  if (!assetIdMap.size) return markdown;
  return markdown.replace(/!\[([^\]]*)\]\(pkc-asset:([^)\s]+)\)/g, (full, alt: string, id: string) => {
    const mapped = assetIdMap.get(id);
    if (!mapped) return full;
    return `![${alt}](pkc-asset:${mapped})`;
  });
}

/**
 * Merge two or more Study PKC documents into one.
 * Flash cards and MCQs are concatenated into their respective arrays (with
 * remapped ids so sources do not collide). Blocks, chunks, assets, videos, and games
 * follow the same pattern. Identical asset bytes are deduplicated.
 */
export function mergeStudyDocuments(
  sources: MergeStudySource[],
  options: MergeStudyDocumentsOptions = {},
): PkcStudyDocument {
  if (sources.length < 2) {
    throw new Error("Merge requires at least 2 Study PKC documents");
  }

  const first = sources[0]!;
  const blocks: StudyBlock[] = [];
  const chunks: RagChunk[] = [];
  const flashCards: FlashCard[] = [];
  const mcqs: Mcq[] = [];
  const games: StudyGame[] = [];
  const videos: PkcStudyVideo[] = [];
  const assets: StudyAsset[] = [];
  const assetByHash = new Map<string, string>();
  const markdownParts: string[] = [];
  const warnings: string[] = [];
  const chatModels = new Set<string>();

  for (let i = 0; i < sources.length; i++) {
    const src = sources[i]!;
    const doc = src.document;
    if (doc.version !== PKC_STUDY_VERSION) {
      throw new Error(
        `Source "${src.label}" is not a Study PKC v${PKC_STUDY_VERSION} document (got version ${doc.version})`,
      );
    }

    const assetIdMap = new Map<string, string>();
    for (const asset of doc.assets ?? []) {
      const hash = hashBytesHex(asset.data);
      const existing = assetByHash.get(hash);
      if (existing) {
        assetIdMap.set(asset.id, existing);
        continue;
      }
      const newId = prefixId(i, asset.id);
      assets.push({ id: newId, mimeType: asset.mimeType, data: asset.data });
      assetByHash.set(hash, newId);
      assetIdMap.set(asset.id, newId);
    }

    markdownParts.push(
      rewriteAssetRefsInMarkdown(sectionMarkdown(src.label, doc.markdown ?? ""), assetIdMap),
    );

    for (const b of doc.blocks ?? []) blocks.push(remapBlock(i, b, assetIdMap));
    // Transcript chunks are rebuilt from the merged videos below.
    for (const c of doc.chunks ?? []) if (!c.videoId) chunks.push(remapChunk(i, c));
    for (const f of doc.flashCards ?? []) flashCards.push(remapFlashCard(i, f));
    for (const m of doc.mcqs ?? []) mcqs.push(remapMcq(i, m));
    for (const g of doc.games ?? []) games.push(remapGame(i, g));
    for (const v of doc.videos ?? []) videos.push(remapVideo(i, v, assetIdMap));

    if (doc.models?.chat) chatModels.add(doc.models.chat);
    if (doc.warnings?.length) {
      for (const w of doc.warnings) warnings.push(`[${src.label}] ${w}`);
    }
  }

  warnings.unshift(`Merged ${sources.length} Study PKC files: ${sources.map((s) => s.label).join(", ")}`);

  const mergedGames = normalizeStudyGames(games);

  const merged: PkcStudyDocument = {
    version: PKC_STUDY_VERSION,
    title: options.title ?? first.document.title ?? first.label,
    source: options.source ?? first.label,
    createdAt: new Date().toISOString(),
    markdown: markdownParts.join("\n\n---\n\n"),
    blocks,
    chunks,
    flashCards,
    mcqs,
    assets,
    games: mergedGames,
    ...(videos.length > 0 ? { videos } : {}),
    models: {
      chat: [...chatModels][0] ?? first.document.models?.chat ?? null,
    },
    stats: {
      blockCount: blocks.length,
      chunkCount: chunks.length,
      assetCount: assets.length,
      flashCardCount: flashCards.length,
      mcqCount: mcqs.length,
      gameCount: mergedGames.length,
    },
    warnings,
  };
  merged.chunks = withVideoTranscriptChunks(merged);
  merged.stats.chunkCount = merged.chunks.length;
  return merged;
}

export type MergeStudyPkcBytesInput = {
  label: string;
  bytes: Uint8Array;
};

export type MergeStudyPkcFilesOptions = MergeStudyDocumentsOptions & {
  /**
   * Output file base name (no extension). When omitted, uses the first source
   * label with `.study.pkc` / `.pkc` stripped.
   */
  outputBaseName?: string | null;
};

function stemFromLabel(label: string): string {
  const name = label.replace(/\\/g, "/").split("/").pop() || label;
  return name
    .replace(/\.study\.pkc$/i, "")
    .replace(/\.pkc$/i, "")
    .replace(/\.study$/i, "");
}

/**
 * Unpack multiple Study PKC binaries, merge documents, and re-pack.
 * Returns the merged document, packed bytes, and a suggested `.study.pkc` filename.
 */
export function mergeStudyPkcFiles(
  inputs: MergeStudyPkcBytesInput[],
  options: MergeStudyPkcFilesOptions = {},
): { document: PkcStudyDocument; pkc: Uint8Array; filename: string } {
  if (inputs.length < 2) {
    throw new Error("Merge requires at least 2 Study PKC files");
  }

  const sources: MergeStudySource[] = inputs.map((input) => ({
    label: input.label,
    document: unpackStudyPkc(input.bytes),
  }));

  const document = mergeStudyDocuments(sources, {
    title: options.title,
    source: options.source ?? inputs[0]!.label,
  });
  const pkc = packStudyPkc(document);
  const base =
    (options.outputBaseName && options.outputBaseName.trim()) ||
    stemFromLabel(inputs[0]!.label) ||
    "merged";
  const filename = base.toLowerCase().endsWith(".study.pkc")
    ? base
    : `${base.replace(/\.pkc$/i, "")}.study.pkc`;

  return { document, pkc, filename };
}
