import { describe, expect, it } from "vitest";
import { buildKycQrPayload, parseKycQrText, serializeKycQrPayload } from "../src/kyc/qr/payload.js";
import { createHmacSigner } from "../src/kyc/qr/sign.js";
import { encodeRgbToPng } from "../src/kyc/face/preprocess.js";
import { DEFAULT_KYC_PIPELINE_CONFIG } from "../src/kyc/kyc-config.js";
import { KYC_ASSET_ID_SELFIE, PKC_KYC_VERSION, type KycRecord } from "../src/kyc/types.js";

function tinyPng(size = 64): Uint8Array {
  const data = new Uint8Array(size * size * 3).fill(128);
  return encodeRgbToPng({ width: size, height: size, data });
}

function baseRecord(overrides: Partial<KycRecord> = {}): KycRecord {
  return {
    version: PKC_KYC_VERSION,
    documentType: "pan",
    fields: [
      { key: "firstName", value: "Jane", confidence: 1, source: "ocr" },
      { key: "lastName", value: "Doe", confidence: 1, source: "ocr" },
      { key: "dob", value: "1990-01-01", confidence: 1, source: "ocr" },
      { key: "idNumber", value: "AAAPL1234C", confidence: 1, source: "ocr" },
    ],
    validations: [{ key: "idNumber", valid: true }],
    match: null,
    confidence: {
      documentFormatScore: 1,
      fieldCompletenessScore: 1,
      faceMatchScore: null,
      overall: 0.9,
      status: "verified",
    },
    assets: [],
    createdAt: new Date(0).toISOString(),
    warnings: [],
    ...overrides,
  };
}

describe("buildKycQrPayload", () => {
  it("masks fields and includes a downscaled photo thumbnail within the capacity budget", async () => {
    const record = baseRecord({ assets: [{ id: KYC_ASSET_ID_SELFIE, mimeType: "image/png", data: tinyPng() }] });
    const { payload, warnings } = await buildKycQrPayload(record, DEFAULT_KYC_PIPELINE_CONFIG);

    expect(payload.firstName).toBe("Jane");
    expect(payload.idNumberMasked).toBe("XXXXXX234C");
    expect(payload.status).toBe("verified");
    expect(payload.photoThumbnail).toMatch(/^data:image\/jpeg;base64,/);
    expect(new TextEncoder().encode(JSON.stringify(payload)).length).toBeLessThanOrEqual(
      DEFAULT_KYC_PIPELINE_CONFIG.qrMaxPayloadBytes,
    );
    expect(warnings).toEqual([]);
  });

  it("drops the thumbnail and warns when even the smallest downscale exceeds the budget", async () => {
    const record = baseRecord({ assets: [{ id: KYC_ASSET_ID_SELFIE, mimeType: "image/png", data: tinyPng() }] });
    const tinyConfig = { ...DEFAULT_KYC_PIPELINE_CONFIG, qrMaxPayloadBytes: 50 };
    const { payload, warnings } = await buildKycQrPayload(record, tinyConfig);

    expect(payload.photoThumbnail).toBeNull();
    expect(warnings.some((w) => /dropped from QR payload/.test(w))).toBe(true);
  });

  it("has no photo when the record carries no photo asset", async () => {
    const { payload } = await buildKycQrPayload(baseRecord(), DEFAULT_KYC_PIPELINE_CONFIG);
    expect(payload.photoThumbnail).toBeNull();
  });
});

describe("QR payload signing", () => {
  it("signs and verifies a round trip", async () => {
    const signer = createHmacSigner("test-shared-secret");
    const { payload, signature, warnings } = await buildKycQrPayload(baseRecord(), DEFAULT_KYC_PIPELINE_CONFIG, {
      sign: signer,
    });
    expect(warnings).toEqual([]);
    expect(signature).toBeTruthy();

    const text = serializeKycQrPayload(payload, signature);
    const { payload: parsedPayload, json, signature: parsedSignature } = parseKycQrText(text);
    expect(parsedPayload).toEqual(payload);
    expect(parsedSignature).toBe(signature);
    expect(await signer.verify(json, parsedSignature!)).toBe(true);
  });

  it("detects a tampered payload", async () => {
    const signer = createHmacSigner("test-shared-secret");
    const { payload, signature } = await buildKycQrPayload(baseRecord(), DEFAULT_KYC_PIPELINE_CONFIG, { sign: signer });
    const text = serializeKycQrPayload(payload, signature);
    const tampered = text.replace('"Jane"', '"Mallory"');
    const { json, signature: sig } = parseKycQrText(tampered);
    expect(await signer.verify(json, sig!)).toBe(false);
  });

  it("rejects verification with the wrong key", async () => {
    const signer = createHmacSigner("key-a");
    const otherSigner = createHmacSigner("key-b");
    const { payload, signature } = await buildKycQrPayload(baseRecord(), DEFAULT_KYC_PIPELINE_CONFIG, { sign: signer });
    const text = serializeKycQrPayload(payload, signature);
    const { json, signature: sig } = parseKycQrText(text);
    expect(await otherSigner.verify(json, sig!)).toBe(false);
  });
});
