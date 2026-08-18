/**
 * Offline KYC verification + QR proof-of-verification. Isolated package subpath
 * (`@annadata/pack-it-pkc/kyc`) — not re-exported from the root index, so hosts who don't use
 * KYC don't pay for tesseract.js / onnxruntime-web / @zxing/library in their default bundle.
 *
 * Test-only mock providers (`face/mock-providers.ts`) are intentionally NOT exported here —
 * tests import that file directly by relative path.
 */

export { runKycVerification } from "./pipeline.js";

export {
  PKC_KYC_VERSION,
  KYC_ASSET_ID_SELFIE,
  KYC_ASSET_ID_DOC_PHOTO,
  type KycBBox,
  type KycDocumentType,
  type KycInputKind,
  type KycOcrWord,
  type KycAsset,
  type KycParsedField,
  type KycFieldValidation,
  type KycFaceRegion,
  type KycIngestedPage,
  type KycIngestResult,
  type OcrRecognizeOptions,
  type OcrResult,
  type OcrProvider,
  type FaceMatchProvider,
  type BackgroundRemovalResult,
  type BackgroundRemovalProvider,
  type KycSigner,
  type KycVerifier,
  type DocumentTypeParser,
  type KycMatchResult,
  type KycStatus,
  type KycConfidenceBreakdown,
  type KycRecord,
  type KycQrPayload,
  type KycVerificationInput,
  type KycVerificationOptions,
  type KycVerificationResult,
} from "./types.js";

export {
  type KycPipelineConfig,
  DEFAULT_KYC_PIPELINE_CONFIG,
  resolveKycPipelineConfig,
} from "./kyc-config.js";

export { packKycPkc, unpackKycPkc } from "./pack-kyc.js";

export { detectKycInputKind, extractKycDocumentBlocks, imageDimensions, type KycIngestMeta } from "./ingest.js";

export { TesseractOcrProvider, type TesseractOcrProviderOptions } from "./ocr/tesseract-ocr-provider.js";

export {
  DOCUMENT_TYPE_PARSERS,
  getDocumentTypeParser,
  detectDocumentType,
  reconstructLines,
  type KycTextLine,
} from "./parse/document-types.js";
export { panParser, isValidPanFormat } from "./parse/pan.js";
export { aadhaarParser, isValidAadhaarFormat, verhoeffValidate } from "./parse/aadhaar.js";
export { genericIdParser } from "./parse/generic-id.js";

export { OnnxFaceMatchProvider, type OnnxFaceMatchProviderOptions } from "./face/face-match-provider.js";
export { OnnxBackgroundRemovalProvider } from "./face/background-removal-provider.js";
export {
  ensureOnnxSession,
  clearOnnxSessionCache,
  configureBrowserOrtWasm,
  BROWSER_ORT_WASM_PATHS,
  type EnsureOnnxSessionOptions,
} from "./face/onnx-runtime.js";

export { calculateKycConfidenceScore } from "./score.js";

export {
  maskKeepLast,
  maskPan,
  maskAadhaar,
  maskGenericId,
  maskIdNumber,
  maskKycFields,
  type MaskedKycFields,
} from "./mask.js";

export { buildKycQrPayload, serializeKycQrPayload, parseKycQrText, type BuildKycQrPayloadResult } from "./qr/payload.js";
export { createHmacSigner } from "./qr/sign.js";
export { generateKycQrCode, type GenerateKycQrCodeOptions, type GeneratedKycQrCode } from "./qr/generate.js";
export { scanKycQrCode, type ScanKycQrCodeOptions, type ScanKycQrCodeResult } from "./qr/scan.js";
