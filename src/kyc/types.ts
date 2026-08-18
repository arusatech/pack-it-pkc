/**
 * Offline KYC (identity document + selfie) verification domain types.
 *
 * Everything here is engine-agnostic: {@link KycOcrWord} is produced either from a PDF's
 * digital text layer (MuPDF `pageToWords`) or from real OCR (Tesseract) — see `ingest.ts`
 * for the normalization boundary that makes both sources interchangeable to parsers.
 */

/** Normalized bounding box — fractions of page/image width & height, origin top-left. */
export interface KycBBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type KycDocumentType = "pan" | "aadhaar" | "generic_id";

export type KycInputKind = "pdf" | "image";

/**
 * A single recognized word, normalized to `[0,1]` coordinates regardless of source engine.
 * `source` distinguishes ground-truth PDF text (no real confidence concept) from OCR output
 * (a genuine probabilistic score) — field parsers/scoring should not treat these the same way.
 */
export interface KycOcrWord {
  text: string;
  bbox: KycBBox;
  /** 0–1. Always 1 for `source: "pdf-text"` (no OCR uncertainty involved). */
  confidence: number;
  source: "pdf-text" | "ocr";
}

/** Binary asset embedded in a {@link KycRecord} — mirrors `StudyAsset`'s shape. */
export interface KycAsset {
  id: string;
  mimeType: string;
  data: Uint8Array;
}

export interface KycParsedField {
  key: string;
  value: string;
  /** 0–1 extraction confidence (label-proximity heuristic strength, weighted by underlying word confidence). */
  confidence: number;
  source: "pdf-text" | "ocr";
}

export interface KycFieldValidation {
  key: string;
  valid: boolean;
  reason?: string;
}

export interface KycFaceRegion {
  bbox: KycBBox;
  /** Detector confidence, 0–1. */
  score: number;
}

/** One page's ingested text, ready for OCR (if `needsOcr`) and/or field parsing. */
export interface KycIngestedPage {
  index: number;
  /** Rendered raster bytes for this page (used for OCR / face-region search). Always PNG. */
  imageBytes: Uint8Array;
  width: number;
  height: number;
  /** Words already available from a PDF's digital text layer; empty when `needsOcr`. */
  words: KycOcrWord[];
  /** True when no digital text layer was found — caller must run {@link OcrProvider}. */
  needsOcr: boolean;
}

export interface KycIngestResult {
  kind: KycInputKind;
  pages: KycIngestedPage[];
  /** Best-guess crop of the document's photo (ID photo), if one was located. PNG/JPEG bytes. */
  candidateDocPhoto?: { data: Uint8Array; mimeType: string; bbox: KycBBox; page: number } | null;
  warnings: string[];
}

// ── Pluggable providers ─────────────────────────────────────────────────────

export interface OcrRecognizeOptions {
  lang?: string;
}

export interface OcrResult {
  text: string;
  /** 0–1 overall confidence. */
  confidence: number;
  words: KycOcrWord[];
}

export interface OcrProvider {
  recognize(imageBytes: Uint8Array, options?: OcrRecognizeOptions): Promise<OcrResult>;
}

export interface FaceMatchProvider {
  readonly kind: string;
  /** Locate the primary face in an image; null when none found above threshold. */
  detectFace(imageBytes: Uint8Array): Promise<KycFaceRegion | null>;
  /** 512-d (or provider-defined) embedding for the given image, optionally cropped to `region`. */
  embedFace(imageBytes: Uint8Array, region?: KycFaceRegion | null): Promise<Float32Array>;
  /** Cosine similarity mapped to 0–1 ("1" = identical). */
  compare(a: Float32Array, b: Float32Array): number;
}

export interface BackgroundRemovalResult {
  data: Uint8Array;
  mimeType: string;
}

export interface BackgroundRemovalProvider {
  readonly kind: string;
  removeBackground(imageBytes: Uint8Array, mimeType: string): Promise<BackgroundRemovalResult>;
}

/** Host-injected HMAC signer/verifier — see qr/sign.ts. No default key is ever baked in. */
export interface KycSigner {
  sign(payload: string): Promise<string>;
}
export interface KycVerifier {
  verify(payload: string, signature: string): Promise<boolean>;
}

// ── Document type parser registry ───────────────────────────────────────────

export interface DocumentTypeParser {
  readonly id: KycDocumentType;
  /** 0–1 confidence that `words` belong to this document type. */
  detect(words: KycOcrWord[], fullText: string): number;
  parseFields(words: KycOcrWord[], fullText: string): KycParsedField[];
  validateFields(fields: KycParsedField[]): KycFieldValidation[];
  /** Field keys this parser expects when the document is well-formed (used for completeness scoring). */
  readonly expectedFieldKeys: readonly string[];
}

// ── Matching + scoring ───────────────────────────────────────────────────────

export interface KycMatchResult {
  score: number;
  matched: boolean;
  faceDetectedInDocument: boolean;
  faceDetectedInSelfie: boolean;
}

export type KycStatus = "verified" | "needs_review" | "rejected";

export interface KycConfidenceBreakdown {
  documentFormatScore: number;
  fieldCompletenessScore: number;
  faceMatchScore: number | null;
  overall: number;
  status: KycStatus;
}

// ── Record + QR payload ──────────────────────────────────────────────────────

export const PKC_KYC_VERSION = 1;

/** Standard asset ids used within a {@link KycRecord}'s `assets[]`. */
export const KYC_ASSET_ID_SELFIE = "selfie";
export const KYC_ASSET_ID_DOC_PHOTO = "doc-photo";

/** Full local KYC record — unmasked, includes full-resolution assets. Never shipped as-is over QR. */
export interface KycRecord {
  version: number;
  documentType: KycDocumentType;
  fields: KycParsedField[];
  validations: KycFieldValidation[];
  match: KycMatchResult | null;
  confidence: KycConfidenceBreakdown;
  assets: KycAsset[];
  createdAt: string;
  warnings: string[];
}

/** Masked, QR-facing proof-of-verification payload. */
export interface KycQrPayload {
  v: number;
  status: KycStatus;
  firstName: string;
  lastName: string;
  dob: string;
  idType: KycDocumentType;
  idNumberMasked: string;
  /** Small base64 data URL, heavily downscaled/compressed — kept within QR capacity. */
  photoThumbnail: string | null;
  issuedAt: string;
}

export interface KycVerificationInput {
  documentBytes: Uint8Array;
  documentMimeType?: string;
  filename?: string;
  documentType?: KycDocumentType;
  selfieBytes?: Uint8Array;
  selfieMimeType?: string;
}

export interface KycVerificationOptions {
  ocrProvider?: OcrProvider;
  faceMatchProvider?: FaceMatchProvider;
  backgroundRemovalProvider?: BackgroundRemovalProvider;
  pipeline?: Partial<import("./kyc-config.js").KycPipelineConfig>;
  includeQr?: boolean;
  sign?: KycSigner;
  onProgress?: (message: string) => void;
  onStatus?: (message: string) => void;
}

export interface KycVerificationResult {
  record: KycRecord;
  /** Full unmasked record + full-res assets, packed via packKycPkc. Local archival only. */
  pkc: Uint8Array;
  qrPayload?: KycQrPayload;
  qrSignature?: string;
  qrCodeImage?: { dataUrl: string; format: "png" | "svg" } | null;
  warnings: string[];
}
