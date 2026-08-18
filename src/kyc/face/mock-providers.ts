/**
 * Deterministic test-only providers — never re-exported from `src/kyc/index.ts`. Tests import
 * this file directly by relative path. Production defaults are the real ONNX providers
 * (`face-match-provider.ts` / `background-removal-provider.ts`).
 */

import type { BackgroundRemovalProvider, BackgroundRemovalResult, FaceMatchProvider, KycFaceRegion } from "../types.js";

/** Cheap byte-histogram "embedding" — deterministic, no model, good enough to unit-test the pipeline's wiring. */
function crudeEmbedding(bytes: Uint8Array): Float32Array {
  const buckets = new Float32Array(16);
  for (let i = 0; i < bytes.length; i++) buckets[bytes[i]! % 16] += 1;
  const sum = buckets.reduce((a, b) => a + b, 0) || 1;
  for (let i = 0; i < buckets.length; i++) buckets[i] = buckets[i]! / sum;
  return buckets;
}

export class MockFaceMatchProvider implements FaceMatchProvider {
  readonly kind = "mock";

  async detectFace(imageBytes: Uint8Array): Promise<KycFaceRegion | null> {
    if (!imageBytes.length) return null;
    return { bbox: { x: 0.25, y: 0.15, w: 0.5, h: 0.6 }, score: 0.99 };
  }

  async embedFace(imageBytes: Uint8Array): Promise<Float32Array> {
    return crudeEmbedding(imageBytes);
  }

  compare(a: Float32Array, b: Float32Array): number {
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i]! * b[i]!;
      normA += a[i]! * a[i]!;
      normB += b[i]! * b[i]!;
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB) || 1;
    return Math.max(0, Math.min(1, dot / denom));
  }
}

export class NoopBackgroundRemovalProvider implements BackgroundRemovalProvider {
  readonly kind = "noop";

  async removeBackground(imageBytes: Uint8Array, mimeType: string): Promise<BackgroundRemovalResult> {
    return { data: imageBytes, mimeType };
  }
}
