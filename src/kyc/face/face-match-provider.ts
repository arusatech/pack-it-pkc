/**
 * Real offline face match: SCRFD (detect) + a MobileFaceNet-class ArcFace embedder (512-d),
 * both ONNX via onnxruntime-web. See model-catalog.ts's KYC_FACE_DETECT_MODEL_ID /
 * KYC_FACE_EMBED_MODEL_ID entries for the specific weight files and their licensing caveats.
 */

import { KYC_FACE_DETECT_MODEL_ID, KYC_FACE_EMBED_MODEL_ID } from "../../inference/model-catalog.js";
import type { FaceMatchProvider, KycFaceRegion } from "../types.js";
import { ensureOnnxSession, type EnsureOnnxSessionOptions } from "./onnx-runtime.js";
import {
  cosineSimilarity,
  cropAndResizeRgb,
  decodeImageRgb,
  denormalizeBBox,
  l2Normalize,
  letterboxResizeRgb,
  toChwTensor,
  type DecodedRgb,
} from "./preprocess.js";
import { decodeScrfd, SCRFD_STRIDES } from "./scrfd-decode.js";

const DETECT_INPUT_SIZE = 640;
const EMBED_INPUT_SIZE = 112;

async function runDetect(img: DecodedRgb, scoreThreshold: number): Promise<KycFaceRegion | null> {
  const ort = await import("onnxruntime-web");
  const session = await ensureOnnxSession(KYC_FACE_DETECT_MODEL_ID);

  const { img: letterboxed, scale, padX, padY } = letterboxResizeRgb(img, DETECT_INPUT_SIZE);
  const chw = toChwTensor(letterboxed, 127.5, 128);
  const inputName = session.inputNames[0] ?? "input.1";
  const tensor = new ort.Tensor("float32", chw, [1, 3, DETECT_INPUT_SIZE, DETECT_INPUT_SIZE]);

  const outputs = await session.run({ [inputName]: tensor });
  const names = session.outputNames;
  const hasKps = names.length >= 9;
  const scoreOutputs = SCRFD_STRIDES.map((_, i) => new Float32Array(outputs[names[i]!]!.data as ArrayLike<number>));
  const bboxOutputs = SCRFD_STRIDES.map(
    (_, i) => new Float32Array(outputs[names[i + 3]!]!.data as ArrayLike<number>),
  );
  void hasKps; // keypoints (if present) are outputs[6..8]; not used for match scoring

  const detections = decodeScrfd(scoreOutputs, bboxOutputs, DETECT_INPUT_SIZE, scoreThreshold);
  if (!detections.length) return null;

  const best = detections.reduce((a, b) => (b.score > a.score ? b : a));
  const [mx1, my1, mx2, my2] = best.bbox;
  // Map from letterboxed model-input space back to original image pixel space, then normalize.
  const x1 = Math.max(0, (mx1 - padX) / scale);
  const y1 = Math.max(0, (my1 - padY) / scale);
  const x2 = Math.min(img.width, (mx2 - padX) / scale);
  const y2 = Math.min(img.height, (my2 - padY) / scale);

  return {
    bbox: {
      x: x1 / img.width,
      y: y1 / img.height,
      w: (x2 - x1) / img.width,
      h: (y2 - y1) / img.height,
    },
    score: best.score,
  };
}

async function runEmbed(img: DecodedRgb, region: KycFaceRegion | null | undefined): Promise<Float32Array> {
  const ort = await import("onnxruntime-web");
  const session = await ensureOnnxSession(KYC_FACE_EMBED_MODEL_ID);

  const crop = region ? denormalizeBBox(region.bbox, img.width, img.height) : null;
  const resized = cropAndResizeRgb(img, crop, EMBED_INPUT_SIZE);
  const chw = toChwTensor(resized, 127.5, 127.5);
  const inputName = session.inputNames[0] ?? "input.1";
  const tensor = new ort.Tensor("float32", chw, [1, 3, EMBED_INPUT_SIZE, EMBED_INPUT_SIZE]);

  const outputs = await session.run({ [inputName]: tensor });
  const outputName = session.outputNames[0]!;
  const raw = new Float32Array(outputs[outputName]!.data as ArrayLike<number>);
  return l2Normalize(raw);
}

export interface OnnxFaceMatchProviderOptions {
  faceDetectMinScore?: number;
  session?: EnsureOnnxSessionOptions;
}

export class OnnxFaceMatchProvider implements FaceMatchProvider {
  readonly kind = "onnx";
  private readonly scoreThreshold: number;

  constructor(options: OnnxFaceMatchProviderOptions = {}) {
    this.scoreThreshold = options.faceDetectMinScore ?? 0.5;
  }

  async detectFace(imageBytes: Uint8Array): Promise<KycFaceRegion | null> {
    const img = decodeImageRgb(imageBytes);
    return runDetect(img, this.scoreThreshold);
  }

  async embedFace(imageBytes: Uint8Array, region?: KycFaceRegion | null): Promise<Float32Array> {
    const img = decodeImageRgb(imageBytes);
    return runEmbed(img, region);
  }

  compare(a: Float32Array, b: Float32Array): number {
    // Both inputs are L2-normalized by embedFace(); cosine similarity in [-1,1] -> [0,1].
    return (cosineSimilarity(a, b) + 1) / 2;
  }
}
