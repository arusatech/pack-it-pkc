/**
 * QR image generation via @zxing/library (platform-neutral — operates on a `BitMatrix`, not
 * DOM-bound). Module-to-pixel rasterization and PNG encoding are done via mupdf (already a
 * dependency), the same codec path used elsewhere in this module — no canvas dependency.
 */

import { toBase64 } from "../../utils/binary.js";
import { encodeRgbToPng } from "../face/preprocess.js";

export interface GenerateKycQrCodeOptions {
  /** Output pixels per QR module (default 6). */
  moduleSize?: number;
  /** Quiet-zone width in modules (default 2). */
  margin?: number;
}

export interface GeneratedKycQrCode {
  data: Uint8Array;
  mimeType: "image/png";
  width: number;
  height: number;
  dataUrl: string;
}

export async function generateKycQrCode(
  text: string,
  options: GenerateKycQrCodeOptions = {},
): Promise<GeneratedKycQrCode> {
  const { MultiFormatWriter, BarcodeFormat, EncodeHintType } = await import("@zxing/library");
  const moduleSize = Math.max(1, options.moduleSize ?? 6);
  const margin = Math.max(0, options.margin ?? 2);

  const writer = new MultiFormatWriter();
  const hints = new Map<number, unknown>([[EncodeHintType.MARGIN, margin]]);
  const matrix = writer.encode(text, BarcodeFormat.QR_CODE, 0, 0, hints as never);

  const gridW = matrix.getWidth();
  const gridH = matrix.getHeight();
  const pxW = gridW * moduleSize;
  const pxH = gridH * moduleSize;
  const rgb = new Uint8Array(pxW * pxH * 3).fill(255);

  for (let gy = 0; gy < gridH; gy++) {
    for (let gx = 0; gx < gridW; gx++) {
      if (!matrix.get(gx, gy)) continue;
      for (let dy = 0; dy < moduleSize; dy++) {
        const py = gy * moduleSize + dy;
        const rowStart = py * pxW;
        for (let dx = 0; dx < moduleSize; dx++) {
          const idx = (rowStart + gx * moduleSize + dx) * 3;
          rgb[idx] = 0;
          rgb[idx + 1] = 0;
          rgb[idx + 2] = 0;
        }
      }
    }
  }

  const png = encodeRgbToPng({ width: pxW, height: pxH, data: rgb });
  return {
    data: png,
    mimeType: "image/png",
    width: pxW,
    height: pxH,
    dataUrl: `data:image/png;base64,${toBase64(png)}`,
  };
}
