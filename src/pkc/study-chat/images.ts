/**
 * Attach diagram images from Study PKC blocks to chat replies.
 *
 * Prefer figures whose **OCR/caption was retrieved via BGE/USearch** (image-kind
 * chunks), then flash card imageIds, then same-page / blockId fallbacks.
 */

import { assetToDataUrl, findStudyAsset } from "../study-assets.js";
import type { PkcStudyDocument, StudyBlock } from "../study-types.js";
import type { RankedChunk } from "./hybrid.js";

export interface StudyChatImage {
  src: string;
  caption?: string;
  blockId?: string;
  /**
   * Full searchable text from the figure (caption + PDF/OCR “text in image”).
   * Used so chat replies include equations/labels from diagrams, not only the PNG.
   */
  ocrText?: string;
}

function imageBlocks(doc: PkcStudyDocument): StudyBlock[] {
  return (doc.blocks ?? []).filter(
    (b) => b.kind === "image" && !!b.assetId && !!findStudyAsset(doc.assets, b.assetId),
  );
}

function chunkMeta(
  doc: PkcStudyDocument,
  chunkId: string,
): { page?: number; blockId?: string; kind?: string } {
  if (chunkId.startsWith("flash:")) {
    const id = chunkId.slice("flash:".length);
    const fc = doc.flashCards?.find((c) => c.id === id);
    return { page: fc?.page, blockId: fc?.blockId };
  }
  if (chunkId.startsWith("mcq:")) {
    const id = chunkId.slice("mcq:".length);
    const m = doc.mcqs?.find((c) => c.id === id);
    return { page: m?.page, blockId: m?.blockId };
  }
  const chunk = doc.chunks?.find((c) => c.chunkId === chunkId);
  return { page: chunk?.page, blockId: chunk?.blockId, kind: chunk?.kind };
}

/**
 * Resolve up to `maxImages` figures related to retrieved chunks (as data URLs).
 */
export function resolveStudyChatImages(
  doc: PkcStudyDocument,
  rankedChunks: RankedChunk[],
  maxImages = 3,
): StudyChatImage[] {
  const images = imageBlocks(doc);
  if (!images.length || !rankedChunks.length) return [];

  const byId = new Map(images.map((b) => [b.id, b]));
  const byPage = new Map<number, StudyBlock[]>();
  for (const img of images) {
    const list = byPage.get(img.page) ?? [];
    list.push(img);
    byPage.set(img.page, list);
  }

  const seen = new Set<string>();
  const out: StudyChatImage[] = [];

  const tryAdd = (block: StudyBlock | undefined, caption?: string) => {
    if (!block?.assetId || seen.has(block.assetId) || out.length >= maxImages) return;
    const asset = findStudyAsset(doc.assets, block.assetId);
    if (!asset) return;
    seen.add(block.assetId);
    const ocrBody = [block.title, block.content, block.ocrText]
      .map((s) => (s ?? "").trim())
      .filter(Boolean)
      .filter((s, i, arr) => arr.findIndex((t) => t === s) === i)
      .join("\n\n")
      .trim();
    const label =
      caption ||
      block.title ||
      block.ocrText?.trim().slice(0, 120) ||
      block.content?.trim().slice(0, 120) ||
      "Figure";
    out.push({
      src: assetToDataUrl(asset),
      caption: label,
      blockId: block.id,
      ocrText: ocrBody || undefined,
    });
  };

  // Pass 1: vector/BM25 hit is an image chunk (OCR/caption matched the query).
  for (const ranked of rankedChunks) {
    if (out.length >= maxImages) break;
    const meta = chunkMeta(doc, ranked.chunkId);
    if (meta.kind === "image" && meta.blockId) {
      const img = byId.get(meta.blockId);
      tryAdd(img, img?.title || ranked.text.slice(0, 80));
    }
  }

  // Pass 2: flash cards with explicit image ids + same-page / blockId fallbacks.
  for (const ranked of rankedChunks) {
    if (out.length >= maxImages) break;
    const meta = chunkMeta(doc, ranked.chunkId);

    if (ranked.chunkId.startsWith("flash:")) {
      const id = ranked.chunkId.slice("flash:".length);
      const fc = doc.flashCards?.find((c) => c.id === id);
      for (const imageId of fc?.solution?.imageIds ?? []) {
        tryAdd(byId.get(imageId), fc?.info?.slice(0, 80));
      }
    }

    if (meta.blockId) {
      tryAdd(byId.get(meta.blockId));
    }

    if (meta.page != null) {
      for (const img of byPage.get(meta.page) ?? []) {
        tryAdd(img, img.title || `Figure (page ${meta.page})`);
      }
    }
  }

  return out;
}
