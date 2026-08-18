/**
 * Real offline background removal: a U2Netp-class portrait/saliency segmentation ONNX model.
 * See model-catalog.ts's KYC_BG_SEGMENT_MODEL_ID entry — U2Netp is recommended over
 * briaai/RMBG-1.4 specifically because RMBG-1.4 is non-commercial-license-only; swap providers
 * if your deployment has obtained a license for it.
 */

import { KYC_BG_SEGMENT_MODEL_ID } from "../../inference/model-catalog.js";
import type { BackgroundRemovalProvider, BackgroundRemovalResult } from "../types.js";
import { ensureOnnxSession } from "./onnx-runtime.js";
import { cropAndResizeRgb, decodeImageRgb, encodeRgbToPng, toChwTensorPerChannel } from "./preprocess.js";

const SEGMENT_INPUT_SIZE = 320;
const IMAGENET_MEAN: [number, number, number] = [123.675, 116.28, 103.53];
const IMAGENET_STD: [number, number, number] = [58.395, 57.12, 57.375];

/** Min-max normalize a raw saliency map to `[0,1]`, matching the reference U2Net postprocessing. */
function normalizeMask(raw: Float32Array): Float32Array {
  let min = Infinity;
  let max = -Infinity;
  for (const v of raw) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const range = max - min || 1;
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = (raw[i]! - min) / range;
  return out;
}

/** Nearest-neighbor upsample a `size x size` mask to `width x height`. */
function resizeMask(mask: Float32Array, size: number, width: number, height: number): Float32Array {
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(size - 1, Math.floor((y * size) / height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(size - 1, Math.floor((x * size) / width));
      out[y * width + x] = mask[sy * size + sx]!;
    }
  }
  return out;
}

export class OnnxBackgroundRemovalProvider implements BackgroundRemovalProvider {
  readonly kind = "onnx";

  async removeBackground(imageBytes: Uint8Array, _mimeType: string): Promise<BackgroundRemovalResult> {
    const ort = await import("onnxruntime-web");
    const session = await ensureOnnxSession(KYC_BG_SEGMENT_MODEL_ID);

    const img = decodeImageRgb(imageBytes);
    const resized = cropAndResizeRgb(img, null, SEGMENT_INPUT_SIZE);
    const chw = toChwTensorPerChannel(resized, IMAGENET_MEAN, IMAGENET_STD);
    const inputName = session.inputNames[0] ?? "input.1";
    const tensor = new ort.Tensor("float32", chw, [1, 3, SEGMENT_INPUT_SIZE, SEGMENT_INPUT_SIZE]);

    const outputs = await session.run({ [inputName]: tensor });
    const outputName = session.outputNames[0]!;
    const rawMask = new Float32Array(outputs[outputName]!.data as ArrayLike<number>);
    const mask = resizeMask(normalizeMask(rawMask), SEGMENT_INPUT_SIZE, img.width, img.height);

    // Composite onto flat white — improves embedding robustness by removing background clutter
    // without introducing a transparency channel the embedder wouldn't expect.
    const out = new Uint8Array(img.data.length);
    for (let i = 0; i < mask.length; i++) {
      const alpha = mask[i]!;
      out[i * 3] = Math.round(img.data[i * 3]! * alpha + 255 * (1 - alpha));
      out[i * 3 + 1] = Math.round(img.data[i * 3 + 1]! * alpha + 255 * (1 - alpha));
      out[i * 3 + 2] = Math.round(img.data[i * 3 + 2]! * alpha + 255 * (1 - alpha));
    }

    const png = encodeRgbToPng({ width: img.width, height: img.height, data: out });
    return { data: png, mimeType: "image/png" };
  }
}
