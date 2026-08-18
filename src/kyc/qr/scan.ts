/** QR decode via @zxing/library, plus optional signature verification against qr/payload.ts's wire format. */

import { decodeImageRgb } from "../face/preprocess.js";
import type { KycQrPayload, KycVerifier } from "../types.js";
import { parseKycQrText } from "./payload.js";

export type ScanKycQrCodeResult =
  | { status: "valid"; payload: KycQrPayload }
  | { status: "unsigned"; payload: KycQrPayload }
  | { status: "tampered"; payload: KycQrPayload }
  | { status: "unparseable"; error: string };

export interface ScanKycQrCodeOptions {
  verify?: KycVerifier;
}

export async function scanKycQrCode(
  imageBytes: Uint8Array,
  options: ScanKycQrCodeOptions = {},
): Promise<ScanKycQrCodeResult> {
  const { MultiFormatReader, RGBLuminanceSource, BinaryBitmap, HybridBinarizer, BarcodeFormat, DecodeHintType } =
    await import("@zxing/library");

  let text: string;
  try {
    const img = decodeImageRgb(imageBytes);
    // RGBLuminanceSource treats a Uint8ClampedArray input as ALREADY being one-byte-per-pixel
    // luminance (it only does RGB->luma conversion for Int32Array packed-ARGB input) — compute
    // luminance ourselves using the same green-weighted average ZXing uses internally.
    const luminances = new Uint8ClampedArray(img.width * img.height);
    for (let i = 0; i < luminances.length; i++) {
      const r = img.data[i * 3]!;
      const g = img.data[i * 3 + 1]!;
      const b = img.data[i * 3 + 2]!;
      luminances[i] = (r + 2 * g + b) / 4;
    }
    const luminanceSource = new RGBLuminanceSource(luminances, img.width, img.height);
    const bitmap = new BinaryBitmap(new HybridBinarizer(luminanceSource));
    const reader = new MultiFormatReader();
    const hints = new Map<number, unknown>([[DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE]]]);
    reader.setHints(hints as never);
    const result = reader.decode(bitmap);
    text = result.getText();
  } catch (err) {
    return { status: "unparseable", error: err instanceof Error ? err.message : String(err) };
  }

  let payload: KycQrPayload;
  let json: string;
  let signature: string | null;
  try {
    ({ payload, json, signature } = parseKycQrText(text));
  } catch (err) {
    return { status: "unparseable", error: `QR payload is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (!signature || !options.verify) {
    return { status: "unsigned", payload };
  }
  const ok = await options.verify.verify(json, signature);
  return ok ? { status: "valid", payload } : { status: "tampered", payload };
}
