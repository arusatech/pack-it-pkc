/**
 * Tunable KYC pipeline knobs — score weights, verification thresholds, QR capacity policy.
 * Host apps pass `Partial<KycPipelineConfig>` into {@link runKycVerification}; use
 * {@link resolveKycPipelineConfig} to merge overrides over defaults. Mirrors
 * `src/pkc/study-rag-config.ts`'s pattern.
 */

export type KycPipelineConfig = {
  /** Weight of document-format validity in the overall score (no selfie provided). */
  formatWeightNoFace: number;
  /** Weight of field completeness in the overall score (no selfie provided). */
  completenessWeightNoFace: number;
  /** Weight of document-format validity in the overall score (selfie provided). */
  formatWeightWithFace: number;
  /** Weight of field completeness in the overall score (selfie provided). */
  completenessWeightWithFace: number;
  /** Weight of face-match score in the overall score (selfie provided). */
  faceWeight: number;
  /** Minimum face-match cosine similarity (0-1) to count as "matched". */
  faceMatchThreshold: number;
  /** Overall score at/above which status is "verified" (and face match, if present, meets threshold). */
  verifiedThreshold: number;
  /** Overall score at/above which status is "needs_review" rather than "rejected". */
  reviewThreshold: number;
  /** Minimum face detector confidence (0-1) to accept a detected face region. */
  faceDetectMinScore: number;
  /** Target max encoded QR payload size in bytes (ZXing QR practical ceiling is ~2-3KB for alphanumeric/byte mode). */
  qrMaxPayloadBytes: number;
  /** Thumbnail downscale attempts (edge px) tried in order before dropping the photo from the QR payload. */
  qrThumbnailEdgeAttempts: number[];
  /** JPEG quality (0-1) used when compressing the QR thumbnail. */
  qrThumbnailQuality: number;
};

export const DEFAULT_KYC_PIPELINE_CONFIG: KycPipelineConfig = {
  formatWeightNoFace: 0.5,
  completenessWeightNoFace: 0.5,
  formatWeightWithFace: 0.3,
  completenessWeightWithFace: 0.3,
  faceWeight: 0.4,
  faceMatchThreshold: 0.75,
  verifiedThreshold: 0.8,
  reviewThreshold: 0.5,
  faceDetectMinScore: 0.5,
  qrMaxPayloadBytes: 2200,
  qrThumbnailEdgeAttempts: [96, 64, 48, 32],
  qrThumbnailQuality: 0.6,
};

export function resolveKycPipelineConfig(
  overrides?: Partial<KycPipelineConfig> | null,
): KycPipelineConfig {
  if (!overrides) return { ...DEFAULT_KYC_PIPELINE_CONFIG };
  return { ...DEFAULT_KYC_PIPELINE_CONFIG, ...overrides };
}
