/**
 * Build the masked, QR-facing proof-of-verification payload from a full {@link KycRecord}.
 * Masking happens ONLY here — the archival PKC record stays unmasked, see pack-kyc.ts.
 */

import { toBase64, utf8Encode } from "../../utils/binary.js";
import { cropAndResizeRgb, decodeImageRgb, encodeRgbToJpeg } from "../face/preprocess.js";
import type { KycPipelineConfig } from "../kyc-config.js";
import { maskKycFields } from "../mask.js";
import { KYC_ASSET_ID_DOC_PHOTO, KYC_ASSET_ID_SELFIE } from "../types.js";
import type { KycQrPayload, KycRecord, KycSigner } from "../types.js";

export interface BuildKycQrPayloadResult {
  payload: KycQrPayload;
  signature?: string;
  warnings: string[];
}

function buildPayloadObject(record: KycRecord, photoThumbnail: string | null): KycQrPayload {
  const masked = maskKycFields(record.fields, record.documentType);
  return {
    v: 1,
    status: record.confidence.status,
    firstName: masked.firstName,
    lastName: masked.lastName,
    dob: masked.dob,
    idType: record.documentType,
    idNumberMasked: masked.idNumberMasked,
    photoThumbnail,
    issuedAt: new Date().toISOString(),
  };
}

function payloadByteLength(payload: KycQrPayload): number {
  return utf8Encode(JSON.stringify(payload)).length;
}

export async function buildKycQrPayload(
  record: KycRecord,
  config: KycPipelineConfig,
  options: { sign?: KycSigner } = {},
): Promise<BuildKycQrPayloadResult> {
  const warnings: string[] = [];
  const photoAsset =
    record.assets.find((a) => a.id === KYC_ASSET_ID_SELFIE) ??
    record.assets.find((a) => a.id === KYC_ASSET_ID_DOC_PHOTO) ??
    null;

  let photoThumbnail: string | null = null;
  if (photoAsset) {
    try {
      const decoded = decodeImageRgb(photoAsset.data);
      for (const edge of config.qrThumbnailEdgeAttempts) {
        const resized = cropAndResizeRgb(decoded, null, edge);
        const jpeg = encodeRgbToJpeg(resized, config.qrThumbnailQuality);
        const candidate = `data:image/jpeg;base64,${toBase64(jpeg)}`;
        if (payloadByteLength(buildPayloadObject(record, candidate)) <= config.qrMaxPayloadBytes) {
          photoThumbnail = candidate;
          break;
        }
      }
      if (!photoThumbnail) {
        warnings.push(
          "Photo thumbnail dropped from QR payload — even the smallest downscale exceeded the QR capacity budget.",
        );
      }
    } catch (err) {
      warnings.push(`Failed to build QR photo thumbnail: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const payload = buildPayloadObject(record, photoThumbnail);
  if (payloadByteLength(payload) > config.qrMaxPayloadBytes) {
    warnings.push("QR payload exceeds the configured capacity budget even without a photo — scanners may fail to read it.");
  }

  let signature: string | undefined;
  if (options.sign) {
    signature = await options.sign.sign(JSON.stringify(payload));
  }

  return { payload, signature, warnings };
}

/** Wire format for the QR text itself: payload JSON, optionally followed by `\n<signature>`. */
export function serializeKycQrPayload(payload: KycQrPayload, signature?: string): string {
  const json = JSON.stringify(payload);
  return signature ? `${json}\n${signature}` : json;
}

export function parseKycQrText(text: string): { payload: KycQrPayload; json: string; signature: string | null } {
  const newlineIndex = text.lastIndexOf("\n");
  const json = newlineIndex === -1 ? text : text.slice(0, newlineIndex);
  const signature = newlineIndex === -1 ? null : text.slice(newlineIndex + 1).trim() || null;
  const payload = JSON.parse(json) as KycQrPayload;
  return { payload, json, signature };
}
