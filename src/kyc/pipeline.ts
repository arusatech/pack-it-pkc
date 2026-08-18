/**
 * Top-level orchestrator: ingest -> ocr (if needed) -> detect doc type -> parse -> validate ->
 * (if selfie) background-removal -> face-match -> score -> pack (full unmasked record) ->
 * build + sign + render the QR-facing artifact. Mirrors `generateStudyPkc`'s options/result
 * shape (`onProgress`/`onStatus` callbacks, `warnings[]` on the result).
 */

import { resolveKycPipelineConfig } from "./kyc-config.js";
import { extractKycDocumentBlocks } from "./ingest.js";
import { TesseractOcrProvider } from "./ocr/tesseract-ocr-provider.js";
import { detectDocumentType, getDocumentTypeParser } from "./parse/document-types.js";
import { OnnxFaceMatchProvider } from "./face/face-match-provider.js";
import { OnnxBackgroundRemovalProvider } from "./face/background-removal-provider.js";
import { calculateKycConfidenceScore } from "./score.js";
import { packKycPkc } from "./pack-kyc.js";
import { buildKycQrPayload, serializeKycQrPayload } from "./qr/payload.js";
import { generateKycQrCode } from "./qr/generate.js";
import {
  KYC_ASSET_ID_DOC_PHOTO,
  KYC_ASSET_ID_SELFIE,
  PKC_KYC_VERSION,
  type KycAsset,
  type KycMatchResult,
  type KycOcrWord,
  type KycRecord,
  type KycVerificationInput,
  type KycVerificationOptions,
  type KycVerificationResult,
} from "./types.js";

export async function runKycVerification(
  input: KycVerificationInput,
  options: KycVerificationOptions = {},
): Promise<KycVerificationResult> {
  const warnings: string[] = [];
  const pipeline = resolveKycPipelineConfig(options.pipeline);
  const onProgress = options.onProgress;
  const onStatus = options.onStatus;

  onProgress?.("Ingesting document…");
  const ingest = await extractKycDocumentBlocks(input.documentBytes, {
    mimetype: input.documentMimeType,
    filename: input.filename,
  });
  warnings.push(...ingest.warnings);

  const ocrProvider = options.ocrProvider ?? new TesseractOcrProvider();
  const allWords: KycOcrWord[] = [];
  const fullTextParts: string[] = [];
  for (const page of ingest.pages) {
    if (page.needsOcr) {
      onProgress?.(`Running OCR on page ${page.index + 1}…`);
      try {
        const result = await ocrProvider.recognize(page.imageBytes);
        allWords.push(...result.words);
        fullTextParts.push(result.text);
      } catch (err) {
        warnings.push(`OCR failed on page ${page.index + 1}: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      allWords.push(...page.words);
      fullTextParts.push(page.words.map((w) => w.text).join(" "));
    }
  }
  const fullText = fullTextParts.join("\n");

  onProgress?.("Detecting document type…");
  const documentType = input.documentType ?? detectDocumentType(allWords, fullText).parser.id;
  const parser = getDocumentTypeParser(documentType);

  onProgress?.("Parsing fields…");
  const fields = parser.parseFields(allWords, fullText);
  const validations = parser.validateFields(fields);

  const assets: KycAsset[] = [];
  let match: KycMatchResult | null = null;

  if (ingest.candidateDocPhoto) {
    assets.push({
      id: KYC_ASSET_ID_DOC_PHOTO,
      mimeType: ingest.candidateDocPhoto.mimeType,
      data: ingest.candidateDocPhoto.data,
    });
  }

  if (input.selfieBytes) {
    onProgress?.("Processing selfie…");
    const bgProvider = options.backgroundRemovalProvider ?? new OnnxBackgroundRemovalProvider();
    const faceProvider =
      options.faceMatchProvider ?? new OnnxFaceMatchProvider({ faceDetectMinScore: pipeline.faceDetectMinScore });

    let selfieBytes = input.selfieBytes;
    let selfieMime = input.selfieMimeType ?? "image/jpeg";
    try {
      onStatus?.("Removing selfie background…");
      const bgResult = await bgProvider.removeBackground(selfieBytes, selfieMime);
      selfieBytes = bgResult.data;
      selfieMime = bgResult.mimeType;
    } catch (err) {
      warnings.push(`Background removal failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    assets.push({ id: KYC_ASSET_ID_SELFIE, mimeType: selfieMime, data: selfieBytes });

    try {
      onStatus?.("Matching face…");
      const docPhoto = ingest.candidateDocPhoto;
      const selfieFace = await faceProvider.detectFace(selfieBytes);
      const docFace = docPhoto ? await faceProvider.detectFace(docPhoto.data) : null;
      const faceDetectedInSelfie = !!selfieFace;
      const faceDetectedInDocument = !!docFace;

      if (selfieFace && docPhoto && docFace) {
        const selfieEmbedding = await faceProvider.embedFace(selfieBytes, selfieFace);
        const docEmbedding = await faceProvider.embedFace(docPhoto.data, docFace);
        const score = faceProvider.compare(selfieEmbedding, docEmbedding);
        match = { score, matched: score >= pipeline.faceMatchThreshold, faceDetectedInDocument, faceDetectedInSelfie };
      } else {
        warnings.push("Could not locate a face in the selfie and/or document photo — skipping face match.");
        match = { score: 0, matched: false, faceDetectedInDocument, faceDetectedInSelfie };
      }
    } catch (err) {
      warnings.push(`Face match failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  onProgress?.("Scoring…");
  const confidence = calculateKycConfidenceScore(fields, validations, parser.expectedFieldKeys, match, pipeline);

  const record: KycRecord = {
    version: PKC_KYC_VERSION,
    documentType,
    fields,
    validations,
    match,
    confidence,
    assets,
    createdAt: new Date().toISOString(),
    warnings,
  };

  onProgress?.("Packing record…");
  const pkc = packKycPkc(record);

  const result: KycVerificationResult = { record, pkc, warnings };

  if (options.includeQr !== false) {
    onProgress?.("Building QR payload…");
    try {
      const built = await buildKycQrPayload(record, pipeline, { sign: options.sign });
      warnings.push(...built.warnings);
      result.qrPayload = built.payload;
      result.qrSignature = built.signature;

      const text = serializeKycQrPayload(built.payload, built.signature);
      const qr = await generateKycQrCode(text);
      result.qrCodeImage = { dataUrl: qr.dataUrl, format: "png" };
    } catch (err) {
      warnings.push(`QR generation failed: ${err instanceof Error ? err.message : String(err)}`);
      result.qrCodeImage = null;
    }
  }

  return result;
}
