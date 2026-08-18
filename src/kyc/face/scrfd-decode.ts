/**
 * SCRFD output decode — anchor generation + distance-to-bbox + greedy NMS, following the
 * reference algorithm from InsightFace's official `scrfd.py` (detection/scrfd/tools/scrfd.py).
 *
 * ⚠️ Output order assumption: the official ONNX export emits outputs grouped BY TYPE across
 * strides — `[score_8, score_16, score_32, bbox_8, bbox_16, bbox_32, (kps_8, kps_16, kps_32)]`
 * — not grouped by stride. This matches InsightFace's own export tooling; a differently
 * exported/converted SCRFD file could order outputs differently. Verify `session.outputNames`
 * against a real inference run before relying on this in production, and adjust `STRIDES`/
 * `NUM_ANCHORS`/`outputOrder` if the chosen model export deviates.
 */

export const SCRFD_STRIDES = [8, 16, 32] as const;
const NUM_ANCHORS = 2;

export interface ScrfdDetection {
  /** [x1,y1,x2,y2] in model-input pixel space. */
  bbox: [number, number, number, number];
  score: number;
}

function generateAnchorCenters(inputSize: number, stride: number): Array<[number, number]> {
  const grid = Math.ceil(inputSize / stride);
  const centers: Array<[number, number]> = [];
  for (let y = 0; y < grid; y++) {
    for (let x = 0; x < grid; x++) {
      for (let a = 0; a < NUM_ANCHORS; a++) {
        centers.push([x * stride, y * stride]);
      }
    }
  }
  return centers;
}

function iou(a: [number, number, number, number], b: [number, number, number, number]): number {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

function greedyNms(detections: ScrfdDetection[], iouThreshold: number): ScrfdDetection[] {
  const sorted = [...detections].sort((a, b) => b.score - a.score);
  const kept: ScrfdDetection[] = [];
  for (const det of sorted) {
    if (kept.every((k) => iou(k.bbox, det.bbox) <= iouThreshold)) kept.push(det);
  }
  return kept;
}

/**
 * @param scoreOutputs One Float32Array per stride (order matches {@link SCRFD_STRIDES}), each `[N]`.
 * @param bboxOutputs One Float32Array per stride, each `[N,4]` (already stride-scaled distances).
 */
export function decodeScrfd(
  scoreOutputs: Float32Array[],
  bboxOutputs: Float32Array[],
  inputSize: number,
  scoreThreshold = 0.5,
  nmsThreshold = 0.4,
): ScrfdDetection[] {
  const detections: ScrfdDetection[] = [];

  SCRFD_STRIDES.forEach((stride, strideIdx) => {
    const scores = scoreOutputs[strideIdx];
    const bboxes = bboxOutputs[strideIdx];
    if (!scores || !bboxes) return;
    const centers = generateAnchorCenters(inputSize, stride);

    for (let i = 0; i < scores.length && i < centers.length; i++) {
      const score = scores[i]!;
      if (score < scoreThreshold) continue;
      const [cx, cy] = centers[i]!;
      const dl = bboxes[i * 4]! * stride;
      const dt = bboxes[i * 4 + 1]! * stride;
      const dr = bboxes[i * 4 + 2]! * stride;
      const db = bboxes[i * 4 + 3]! * stride;
      detections.push({
        bbox: [cx - dl, cy - dt, cx + dr, cy + db],
        score,
      });
    }
  });

  return greedyNms(detections, nmsThreshold);
}
