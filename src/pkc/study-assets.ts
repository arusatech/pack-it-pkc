/**
 * Study PKC binary asset helpers — data URL ↔ bytes, pkc-asset: refs, object URLs.
 */

import { fromBase64, toBase64 } from "../utils/binary.js";
import type { StudyAsset, StudyBlock } from "./study-types.js";

export const PKC_ASSET_SCHEME = "pkc-asset:" as const;

export type StudyAssetMeta = {
  id: string;
  mimeType: string;
};

/** Catalog entry written into the gzip JSON (no raw bytes). */
export function studyAssetToMeta(asset: StudyAsset): StudyAssetMeta {
  return { id: asset.id, mimeType: asset.mimeType };
}

export function isPkcAssetRef(value: string): boolean {
  return value.startsWith(PKC_ASSET_SCHEME);
}

export function pkcAssetRef(assetId: string): string {
  return `${PKC_ASSET_SCHEME}${assetId}`;
}

export function parsePkcAssetRef(value: string): string | null {
  if (!isPkcAssetRef(value)) return null;
  const id = value.slice(PKC_ASSET_SCHEME.length).trim();
  return id || null;
}

export function parseDataUrl(dataUrl: string): { mimeType: string; data: Uint8Array } | null {
  const m = /^data:([^;,]+)?(?:;charset=[^;,]+)?(;base64)?,(.*)$/i.exec(dataUrl.trim());
  if (!m) return null;
  const mimeType = (m[1] || "application/octet-stream").trim() || "application/octet-stream";
  const isBase64 = !!m[2];
  const payload = m[3] ?? "";
  try {
    if (isBase64) return { mimeType, data: fromBase64(payload) };
    return { mimeType, data: new TextEncoder().encode(decodeURIComponent(payload)) };
  } catch {
    return null;
  }
}

export function assetToDataUrl(asset: StudyAsset): string {
  return `data:${asset.mimeType};base64,${toBase64(asset.data)}`;
}

export function assetToObjectUrl(asset: StudyAsset): string {
  const copy = new Uint8Array(asset.data);
  const blob = new Blob([copy], { type: asset.mimeType });
  return URL.createObjectURL(blob);
}

export function findStudyAsset(
  assets: StudyAsset[] | undefined,
  assetId: string | undefined | null,
): StudyAsset | undefined {
  if (!assetId || !assets?.length) return undefined;
  return assets.find((a) => a.id === assetId);
}

export function resolveBlockImageSrc(
  block: StudyBlock,
  assets: StudyAsset[] | undefined,
  preferObjectUrl = false,
): string | null {
  const asset = findStudyAsset(assets, block.assetId);
  if (!asset) return null;
  return preferObjectUrl ? assetToObjectUrl(asset) : assetToDataUrl(asset);
}

/** FNV-1a 32-bit hex for content-addressed asset ids. */
export function hashBytesHex(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Decode a data URL into a StudyAsset, reusing an existing asset when bytes match.
 */
export function registerDataUrlAsset(
  dataUrl: string,
  assets: StudyAsset[],
  byHash: Map<string, string>,
  preferredId?: string,
): string | undefined {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed || parsed.data.length === 0) return undefined;
  const hash = hashBytesHex(parsed.data);
  const existing = byHash.get(hash);
  if (existing) return existing;
  const id = preferredId && !assets.some((a) => a.id === preferredId)
    ? preferredId
    : `asset-${hash}`;
  assets.push({ id, mimeType: parsed.mimeType, data: parsed.data });
  byHash.set(hash, id);
  return id;
}

/** Replace `data:image/...` markdown image targets with `pkc-asset:` refs via a lookup map. */
export function rewriteMarkdownDataUrls(
  markdown: string,
  replace: (dataUrl: string) => string | null,
): string {
  return markdown.replace(
    /!\[([^\]]*)\]\((data:[^)\s]+)\)/g,
    (full, alt: string, dataUrl: string) => {
      const next = replace(dataUrl);
      if (!next) return full;
      return `![${alt}](${next})`;
    },
  );
}

/** Resolve `pkc-asset:` markdown image refs to data URLs for display. */
export function hydrateMarkdownAssetRefs(
  markdown: string,
  assets: StudyAsset[] | undefined,
): string {
  if (!assets?.length) return markdown;
  const byId = new Map(assets.map((a) => [a.id, a]));
  return markdown.replace(
    /!\[([^\]]*)\]\((pkc-asset:[^)\s]+)\)/g,
    (full, alt: string, ref: string) => {
      const id = parsePkcAssetRef(ref);
      if (!id) return full;
      const asset = byId.get(id);
      if (!asset) return full;
      return `![${alt}](${assetToDataUrl(asset)})`;
    },
  );
}
