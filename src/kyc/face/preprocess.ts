/**
 * Platform-neutral image decode + resize for ONNX face/segmentation preprocessing.
 *
 * Reuses `mupdf` (already a dependency) as the image codec: `new mupdf.Image(bytes)` decodes
 * JPEG/PNG/etc. the same way MuPDF decodes embedded PDF image XObjects — no canvas, no extra
 * decode dependency, and it works identically in Node and the browser/WASM build.
 */

import mupdf from "mupdf";
import type { KycBBox } from "../types.js";

export interface DecodedRgb {
  width: number;
  height: number;
  /** RGB, 3 bytes/pixel, row-major. */
  data: Uint8Array;
}

export function decodeImageRgb(bytes: Uint8Array): DecodedRgb {
  const image = new mupdf.Image(bytes);
  try {
    const pixmap = image.toPixmap();
    try {
      const width = pixmap.getWidth();
      const height = pixmap.getHeight();
      const comps = pixmap.getNumberOfComponents();
      const src = pixmap.getPixels();
      if (comps === 3) return { width, height, data: new Uint8Array(src) };

      const rgb = new Uint8Array(width * height * 3);
      for (let i = 0, p = 0; i < width * height; i++, p += comps) {
        rgb[i * 3] = src[p]!;
        rgb[i * 3 + 1] = src[p + (comps > 1 ? 1 : 0)]!;
        rgb[i * 3 + 2] = src[p + (comps > 2 ? 2 : 0)]!;
      }
      return { width, height, data: rgb };
    } finally {
      pixmap.destroy();
    }
  } finally {
    image.destroy();
  }
}

/** Absolute pixel bbox from a normalized `[0,1]` {@link KycBBox} and image dimensions. */
export function denormalizeBBox(bbox: KycBBox, width: number, height: number): { x: number; y: number; w: number; h: number } {
  return {
    x: Math.max(0, Math.round(bbox.x * width)),
    y: Math.max(0, Math.round(bbox.y * height)),
    w: Math.max(1, Math.round(bbox.w * width)),
    h: Math.max(1, Math.round(bbox.h * height)),
  };
}

/** Nearest-neighbor crop + resize to `size x size` RGB — adequate for detector/embedder inputs. */
export function cropAndResizeRgb(
  src: DecodedRgb,
  crop: { x: number; y: number; w: number; h: number } | null,
  size: number,
): DecodedRgb {
  const cx = crop?.x ?? 0;
  const cy = crop?.y ?? 0;
  const cw = crop?.w ?? src.width;
  const ch = crop?.h ?? src.height;
  const out = new Uint8Array(size * size * 3);

  for (let oy = 0; oy < size; oy++) {
    const sy = Math.min(src.height - 1, Math.max(0, cy + Math.floor((oy * ch) / size)));
    for (let ox = 0; ox < size; ox++) {
      const sx = Math.min(src.width - 1, Math.max(0, cx + Math.floor((ox * cw) / size)));
      const srcIdx = (sy * src.width + sx) * 3;
      const dstIdx = (oy * size + ox) * 3;
      out[dstIdx] = src.data[srcIdx]!;
      out[dstIdx + 1] = src.data[srcIdx + 1]!;
      out[dstIdx + 2] = src.data[srcIdx + 2]!;
    }
  }
  return { width: size, height: size, data: out };
}

/**
 * Aspect-preserving resize into a `size x size` canvas, padded with `pad` — the standard SCRFD
 * preprocessing ("letterbox"). Returns the scale + offsets needed to map detections in
 * model-input space back to original-image pixel space.
 */
export function letterboxResizeRgb(
  src: DecodedRgb,
  size: number,
  pad = 114,
): { img: DecodedRgb; scale: number; padX: number; padY: number } {
  const scale = Math.min(size / src.width, size / src.height);
  const scaledW = Math.max(1, Math.round(src.width * scale));
  const scaledH = Math.max(1, Math.round(src.height * scale));
  const padX = Math.floor((size - scaledW) / 2);
  const padY = Math.floor((size - scaledH) / 2);

  const out = new Uint8Array(size * size * 3).fill(pad);
  for (let oy = 0; oy < scaledH; oy++) {
    const sy = Math.min(src.height - 1, Math.floor(oy / scale));
    for (let ox = 0; ox < scaledW; ox++) {
      const sx = Math.min(src.width - 1, Math.floor(ox / scale));
      const srcIdx = (sy * src.width + sx) * 3;
      const dstIdx = ((oy + padY) * size + (ox + padX)) * 3;
      out[dstIdx] = src.data[srcIdx]!;
      out[dstIdx + 1] = src.data[srcIdx + 1]!;
      out[dstIdx + 2] = src.data[srcIdx + 2]!;
    }
  }
  return { img: { width: size, height: size, data: out }, scale, padX, padY };
}

/** HWC RGB uint8 -> NCHW float32, `(pixel - mean) / std` per channel (InsightFace convention: mean 127.5, std 128). */
export function toChwTensor(img: DecodedRgb, mean = 127.5, std = 128): Float32Array {
  const { width, height, data } = img;
  const out = new Float32Array(3 * width * height);
  const plane = width * height;
  for (let i = 0; i < plane; i++) {
    out[i] = (data[i * 3]! - mean) / std; // R
    out[plane + i] = (data[i * 3 + 1]! - mean) / std; // G
    out[plane * 2 + i] = (data[i * 3 + 2]! - mean) / std; // B
  }
  return out;
}

/** HWC RGB uint8 -> NCHW float32 with per-channel mean/std in 0-255 pixel scale (e.g. ImageNet stats × 255). */
export function toChwTensorPerChannel(img: DecodedRgb, mean: [number, number, number], std: [number, number, number]): Float32Array {
  const { width, height, data } = img;
  const out = new Float32Array(3 * width * height);
  const plane = width * height;
  for (let i = 0; i < plane; i++) {
    out[i] = (data[i * 3]! - mean[0]) / std[0];
    out[plane + i] = (data[i * 3 + 1]! - mean[1]) / std[1];
    out[plane * 2 + i] = (data[i * 3 + 2]! - mean[2]) / std[2];
  }
  return out;
}

/** Encode raw HWC RGB bytes back to PNG via mupdf (already a dependency). */
export function encodeRgbToPng(img: DecodedRgb): Uint8Array {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, img.width, img.height], false);
  try {
    // Assumes getPixels() returns a live view over the pixmap's backing buffer (standard
    // mupdf.js/wasm binding behavior) rather than a copy — verify against the installed mupdf
    // version if pixel writes don't show up in the encoded PNG.
    pixmap.getPixels().set(img.data);
    return pixmap.asPNG();
  } finally {
    pixmap.destroy();
  }
}

/** Encode raw HWC RGB bytes to JPEG via mupdf — used for small, size-budgeted QR thumbnails. */
export function encodeRgbToJpeg(img: DecodedRgb, quality = 0.6): Uint8Array {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, img.width, img.height], false);
  try {
    pixmap.getPixels().set(img.data);
    return pixmap.asJPEG(Math.round(Math.max(0, Math.min(1, quality)) * 100));
  } finally {
    pixmap.destroy();
  }
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) sumSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(sumSq) || 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! / norm;
  return out;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) dot += a[i]! * b[i]!;
  // Inputs are expected L2-normalized already; clamp defensively against fp drift.
  return Math.max(-1, Math.min(1, dot));
}
