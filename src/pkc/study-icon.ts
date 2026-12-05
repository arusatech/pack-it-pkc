import { toBase64 } from "../utils/binary.js";
import { DEFAULT_PKC_ICON_SVG } from "./default-pkc-icon.js";
import { findStudyAsset } from "./study-assets.js";
import type { PkcStudyDocument, PkcStudyIcon, StudyAsset } from "./study-types.js";

const SVG_MIME = "image/svg+xml";

/** Hard cap for Study PKC list icons (CSS pixels). */
export const STUDY_LIST_ICON_MAX_PX = 32 as const;

/** True when the icon object has at least one usable field. */
export function hasStudyIcon(icon: PkcStudyIcon | null | undefined): boolean {
  if (!icon) return false;
  return !!(
    (typeof icon.svg === "string" && icon.svg.trim()) ||
    (typeof icon.emoji === "string" && icon.emoji.trim()) ||
    (typeof icon.assetId === "string" && icon.assetId.trim())
  );
}

/**
 * Clamp root `<svg>` presentation size to ≤ {@link STUDY_LIST_ICON_MAX_PX} CSS px.
 * Keeps `viewBox` so the graphic scales; sets width/height + max-* so list rows
 * can shrink on small screens but never exceed 32×32.
 */
export function clampStudyIconSvg(
  svg: string,
  maxPx: number = STUDY_LIST_ICON_MAX_PX,
): string {
  const raw = svg.trim();
  const open = raw.match(/^<svg\b[^>]*>/i);
  if (!open) return raw;

  let tag = open[0]!;
  const rest = raw.slice(tag.length);

  // Use `(?:^|\\s)` — not `\\b` — so we never match `stroke-width` / `stroke-height`.
  const readPx = (attr: string): number | null => {
    const m = new RegExp(`(?:^|\\s)${attr}\\s*=\\s*["']([^"']+)["']`, "i").exec(tag);
    if (!m) return null;
    const n = parseFloat(m[1]!);
    return Number.isFinite(n) ? n : null;
  };

  const w = readPx("width");
  const h = readPx("height");
  const cappedW = Math.min(maxPx, w && w > 0 ? w : maxPx);
  const cappedH = Math.min(maxPx, h && h > 0 ? h : maxPx);

  tag = tag.replace(/(?:^|\s)width\s*=\s*["'][^"']*["']/i, " ");
  tag = tag.replace(/(?:^|\s)height\s*=\s*["'][^"']*["']/i, " ");
  tag = tag.replace(/\s{2,}/g, " ");

  const maxStyle = `max-width:${maxPx}px;max-height:${maxPx}px;width:100%;height:auto`;
  const styleM = /\sstyle\s*=\s*["']([^"']*)["']/i.exec(tag);
  if (styleM) {
    let style = styleM[1] ?? "";
    style = style
      .replace(/max-width\s*:[^;]+;?/gi, "")
      .replace(/max-height\s*:[^;]+;?/gi, "")
      .replace(/(?:^|;)\s*width\s*:[^;]+;?/gi, "")
      .replace(/(?:^|;)\s*height\s*:[^;]+;?/gi, "")
      .replace(/;+/g, ";")
      .replace(/^;|;$/g, "")
      .trim();
    const next = style ? `${style};${maxStyle}` : maxStyle;
    tag = tag.replace(/\sstyle\s*=\s*["'][^"']*["']/i, ` style="${next}"`);
  } else {
    tag = tag.replace(/>$/, ` style="${maxStyle}">`);
  }

  if (!/\bviewBox\s*=/i.test(tag)) {
    tag = tag.replace(/>$/, ` viewBox="0 0 ${maxPx} ${maxPx}">`);
  }

  tag = tag.replace(/>$/, ` width="${cappedW}" height="${cappedH}">`);
  return tag + rest;
}

/** Drop empty fields; clamp SVG size; return undefined when nothing usable remains. */
export function normalizeStudyIcon(
  icon: PkcStudyIcon | null | undefined,
): PkcStudyIcon | undefined {
  if (!icon) return undefined;
  const out: PkcStudyIcon = {};
  if (typeof icon.svg === "string" && icon.svg.trim()) {
    out.svg = clampStudyIconSvg(icon.svg);
  }
  if (typeof icon.emoji === "string" && icon.emoji.trim()) {
    out.emoji = icon.emoji.trim();
  }
  if (typeof icon.assetId === "string" && icon.assetId.trim()) {
    out.assetId = icon.assetId.trim();
  }
  return hasStudyIcon(out) ? out : undefined;
}

export type ResolvedStudyListIcon =
  | { kind: "svg"; svg: string; mimeType: typeof SVG_MIME; maxPx: number }
  | { kind: "emoji"; emoji: string }
  | {
      kind: "asset";
      assetId: string;
      mimeType: string;
      data: Uint8Array;
      /** When mime is SVG, UTF-8 decoded markup (clamped like inline `svg`). */
      svg?: string;
      /** Hosts should render raster assets at ≤ this many CSS pixels. */
      maxPx: number;
    };

function decodeUtf8(data: Uint8Array): string {
  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder("utf-8").decode(data);
  }
  let s = "";
  for (let i = 0; i < data.length; i++) s += String.fromCharCode(data[i]!);
  return s;
}

function looksLikeSvgMarkup(s: string): boolean {
  const t = s.trim().toLowerCase();
  return t.startsWith("<svg") || (t.startsWith("<?xml") && t.includes("<svg"));
}

export type ResolveStudyListIconOptions = {
  /**
   * When the document has no usable `icon`, return the library default PKC SVG.
   * Default `true` so any host list UI always has something to show.
   */
  useDefault?: boolean;
};

/**
 * Resolve what a host should show in a PKC file list after `unpackStudyPkc`.
 * Preference: inline `icon.svg` → `icon.assetId` → `icon.emoji` →
 * {@link DEFAULT_PKC_ICON_SVG} (unless `useDefault: false`).
 * SVG markup is always clamped to ≤ {@link STUDY_LIST_ICON_MAX_PX}.
 */
export function resolveStudyListIcon(
  doc: Pick<PkcStudyDocument, "icon" | "assets">,
  assets?: StudyAsset[] | null,
  options?: ResolveStudyListIconOptions,
): ResolvedStudyListIcon | null {
  const useDefault = options?.useDefault !== false;
  const icon = normalizeStudyIcon(doc.icon);

  if (icon?.svg) {
    return {
      kind: "svg",
      svg: icon.svg,
      mimeType: SVG_MIME,
      maxPx: STUDY_LIST_ICON_MAX_PX,
    };
  }

  const assetList = assets ?? doc.assets;
  if (icon?.assetId) {
    const asset = findStudyAsset(assetList, icon.assetId);
    if (asset?.data?.length) {
      const mime = (asset.mimeType || "").toLowerCase() || "application/octet-stream";
      if (mime.includes("svg") || looksLikeSvgMarkup(decodeUtf8(asset.data).slice(0, 200))) {
        const svg = clampStudyIconSvg(decodeUtf8(asset.data).trim());
        return {
          kind: "asset",
          assetId: asset.id,
          mimeType: mime.includes("svg") ? SVG_MIME : mime,
          data: asset.data,
          svg,
          maxPx: STUDY_LIST_ICON_MAX_PX,
        };
      }
      return {
        kind: "asset",
        assetId: asset.id,
        mimeType: mime,
        data: asset.data,
        maxPx: STUDY_LIST_ICON_MAX_PX,
      };
    }
  }

  if (icon?.emoji) {
    return { kind: "emoji", emoji: icon.emoji };
  }

  if (useDefault) {
    return {
      kind: "svg",
      svg: DEFAULT_PKC_ICON_SVG,
      mimeType: SVG_MIME,
      maxPx: STUDY_LIST_ICON_MAX_PX,
    };
  }

  return null;
}

/**
 * Build a `data:` URL suitable for `<img src>` from a resolved list icon.
 * Returns null for emoji-only icons (render those as text).
 * SVG payloads are clamped to ≤32×32 before encoding.
 *
 * Host tip: `<img src={url} style={{ maxWidth: 32, maxHeight: 32, width: "100%", height: "auto" }} />`
 */
export function studyListIconToDataUrl(
  resolved: ResolvedStudyListIcon | null | undefined,
): string | null {
  if (!resolved) return null;
  if (resolved.kind === "emoji") return null;

  if (resolved.kind === "svg" || resolved.svg) {
    const svg = clampStudyIconSvg(
      resolved.kind === "svg" ? resolved.svg : resolved.svg!,
      resolved.maxPx ?? STUDY_LIST_ICON_MAX_PX,
    );
    return `data:${SVG_MIME};charset=utf-8,${encodeURIComponent(svg)}`;
  }

  const mime = resolved.mimeType || "application/octet-stream";
  return `data:${mime};base64,${toBase64(resolved.data)}`;
}
