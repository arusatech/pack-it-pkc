import { gzipSync, gunzipSync } from "fflate";
import { utf8Decode, utf8Encode } from "../utils/binary.js";

/** Markdown / legacy single-JSON container. */
export const PKC_MAGIC = new Uint8Array([0x50, 0x4b, 0x43, 0x01]); // PKC\x01
/** Study container with gzip JSON catalog + raw binary assets. */
export const PKC_MAGIC_V2 = new Uint8Array([0x50, 0x4b, 0x43, 0x02]); // PKC\x02
export const PKC_VERSION = 1;

export interface PkcDocument {
  version: number;
  title?: string | null;
  source?: string | null;
  mimetype?: string | null;
  markdown: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface PackOptions {
  title?: string | null;
  source?: string | null;
  mimetype?: string | null;
  metadata?: Record<string, unknown>;
}

export type PkcBinaryAsset = {
  id: string;
  mimeType: string;
  data: Uint8Array;
};

function magicEquals(data: Uint8Array, magic: Uint8Array, offset = 0): boolean {
  if (data.length < offset + magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (data[offset + i] !== magic[i]) return false;
  }
  return true;
}

export function isPkcMagicV1(data: Uint8Array): boolean {
  return magicEquals(data, PKC_MAGIC);
}

export function isPkcMagicV2(data: Uint8Array): boolean {
  return magicEquals(data, PKC_MAGIC_V2);
}

export function isPkcMagic(data: Uint8Array): boolean {
  return isPkcMagicV1(data) || isPkcMagicV2(data);
}

/**
 * Pack arbitrary JSON into the PKC v1 binary container
 * (magic header + uint32 BE length + gzip payload).
 */
export function packPkcJson(doc: unknown): Uint8Array {
  const json = utf8Encode(JSON.stringify(doc));
  const compressed = gzipSync(json);
  const out = new Uint8Array(PKC_MAGIC.length + 4 + compressed.length);
  out.set(PKC_MAGIC, 0);
  new DataView(out.buffer).setUint32(PKC_MAGIC.length, compressed.length, false);
  out.set(compressed, PKC_MAGIC.length + 4);
  return out;
}

/**
 * Unpack a PKC v1 binary container to its JSON payload (no schema validation).
 */
export function unpackPkcJson(data: Uint8Array): unknown {
  if (data.length < PKC_MAGIC.length + 4) throw new Error("Invalid PKC: too short");
  if (!isPkcMagicV1(data)) throw new Error("Invalid PKC magic header (expected PKC\\x01)");
  const payloadLen = new DataView(data.buffer, data.byteOffset).getUint32(PKC_MAGIC.length, false);
  const end = PKC_MAGIC.length + 4 + payloadLen;
  if (end > data.length) throw new Error("Invalid PKC: truncated gzip payload");
  const payload = data.subarray(PKC_MAGIC.length + 4, end);
  return JSON.parse(utf8Decode(gunzipSync(payload)));
}

function appendCString(parts: number[], value: string): void {
  const bytes = utf8Encode(value);
  for (let i = 0; i < bytes.length; i++) parts.push(bytes[i]!);
  parts.push(0);
}

function readCString(
  data: Uint8Array,
  offset: number,
): { value: string; next: number } {
  if (offset >= data.length) throw new Error("Invalid PKC v2: truncated CString");
  let end = offset;
  while (end < data.length && data[end] !== 0) end++;
  if (end >= data.length) throw new Error("Invalid PKC v2: unterminated CString");
  return {
    value: utf8Decode(data.subarray(offset, end)),
    next: end + 1,
  };
}

/**
 * Pack a JSON catalog + raw binary assets into PKC container v2:
 * PKC\\x02 | uint32 BE catalogLen | gzip(catalog) | uint32 BE assetCount |
 * for each: id\\0 | mime\\0 | uint32 BE len | raw bytes
 */
export function packPkcV2(catalog: unknown, assets: PkcBinaryAsset[] = []): Uint8Array {
  const seen = new Set<string>();
  for (const asset of assets) {
    if (!asset?.id?.trim()) throw new Error("Invalid PKC v2 asset: missing id");
    if (seen.has(asset.id)) throw new Error(`Invalid PKC v2 asset: duplicate id "${asset.id}"`);
    seen.add(asset.id);
    if (!asset.mimeType?.trim()) throw new Error(`Invalid PKC v2 asset "${asset.id}": missing mimeType`);
    if (!(asset.data instanceof Uint8Array)) {
      throw new Error(`Invalid PKC v2 asset "${asset.id}": data must be Uint8Array`);
    }
  }

  const compressed = gzipSync(utf8Encode(JSON.stringify(catalog)));
  const assetParts: number[] = [];
  for (const asset of assets) {
    appendCString(assetParts, asset.id);
    appendCString(assetParts, asset.mimeType);
    const len = asset.data.length;
    assetParts.push((len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff);
    for (let i = 0; i < asset.data.length; i++) assetParts.push(asset.data[i]!);
  }

  const headerLen = PKC_MAGIC_V2.length + 4 + compressed.length + 4;
  const out = new Uint8Array(headerLen + assetParts.length);
  let o = 0;
  out.set(PKC_MAGIC_V2, o);
  o += PKC_MAGIC_V2.length;
  const view = new DataView(out.buffer);
  view.setUint32(o, compressed.length, false);
  o += 4;
  out.set(compressed, o);
  o += compressed.length;
  view.setUint32(o, assets.length, false);
  o += 4;
  out.set(assetParts, o);
  return out;
}

/**
 * Unpack PKC container v2 → catalog JSON + raw assets.
 */
export function unpackPkcV2(data: Uint8Array): {
  catalog: unknown;
  assets: PkcBinaryAsset[];
} {
  if (data.length < PKC_MAGIC_V2.length + 4 + 4) {
    throw new Error("Invalid PKC v2: too short");
  }
  if (!isPkcMagicV2(data)) throw new Error("Invalid PKC magic header (expected PKC\\x02)");

  const view = new DataView(data.buffer, data.byteOffset);
  let o = PKC_MAGIC_V2.length;
  const catalogLen = view.getUint32(o, false);
  o += 4;
  if (catalogLen <= 0 || o + catalogLen + 4 > data.length) {
    throw new Error("Invalid PKC v2: bad catalog length");
  }
  const catalogBytes = data.subarray(o, o + catalogLen);
  o += catalogLen;
  let catalog: unknown;
  try {
    catalog = JSON.parse(utf8Decode(gunzipSync(catalogBytes)));
  } catch (err) {
    throw new Error(
      `Invalid PKC v2: catalog gunzip/JSON failed (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  const assetCount = view.getUint32(o, false);
  o += 4;
  if (assetCount < 0 || assetCount > 1_000_000) {
    throw new Error("Invalid PKC v2: bad asset count");
  }

  const assets: PkcBinaryAsset[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < assetCount; i++) {
    const idRead = readCString(data, o);
    o = idRead.next;
    const mimeRead = readCString(data, o);
    o = mimeRead.next;
    if (o + 4 > data.length) throw new Error("Invalid PKC v2: truncated asset length");
    const len = view.getUint32(o, false);
    o += 4;
    if (len < 0 || o + len > data.length) {
      throw new Error(`Invalid PKC v2: truncated asset "${idRead.value}"`);
    }
    if (!idRead.value.trim()) throw new Error("Invalid PKC v2: empty asset id");
    if (seen.has(idRead.value)) {
      throw new Error(`Invalid PKC v2: duplicate asset id "${idRead.value}"`);
    }
    seen.add(idRead.value);
    if (!mimeRead.value.trim()) {
      throw new Error(`Invalid PKC v2: missing mimeType for "${idRead.value}"`);
    }
    assets.push({
      id: idRead.value,
      mimeType: mimeRead.value,
      data: data.subarray(o, o + len),
    });
    o += len;
  }

  if (o !== data.length) {
    throw new Error("Invalid PKC v2: trailing bytes after assets");
  }

  return { catalog, assets };
}

/**
 * Pack Markdown into PKC binary container (magic header + gzip JSON payload).
 */
export function packToPkc(markdown: string, options: PackOptions = {}): Uint8Array {
  const doc: PkcDocument = {
    version: PKC_VERSION,
    title: options.title ?? null,
    source: options.source ?? null,
    mimetype: options.mimetype ?? "text/markdown",
    markdown,
    metadata: options.metadata ?? {},
    createdAt: new Date().toISOString(),
  };
  return packPkcJson(doc);
}

export function unpackPkc(data: Uint8Array): PkcDocument {
  return unpackPkcJson(data) as PkcDocument;
}

export interface PackAndConvertOptions extends PackOptions {
  markItDown?: import("../convert/mark-it-down.js").MarkItDownOptions;
}

/**
 * End-to-end: convert any supported document to Markdown, then pack into PKC.
 */
export async function packIt(
  source: import("../convert/mark-it-down.js").ConvertSource,
  options: PackAndConvertOptions = {},
): Promise<{ pkc: Uint8Array; document: PkcDocument; conversion: import("../types/converter.js").DocumentConverterResult }> {
  const { MarkItDown } = await import("../convert/mark-it-down.js");
  const engine = new MarkItDown(options.markItDown);
  const conversion = await engine.convert(source);
  const document: PkcDocument = {
    version: PKC_VERSION,
    title: options.title ?? conversion.title ?? null,
    source: options.source ?? (typeof source === "string" ? source : null),
    mimetype: options.mimetype ?? null,
    markdown: conversion.markdown,
    metadata: options.metadata ?? {},
    createdAt: new Date().toISOString(),
  };
  const pkc = packToPkc(conversion.markdown, options);
  return { pkc, document, conversion };
}
