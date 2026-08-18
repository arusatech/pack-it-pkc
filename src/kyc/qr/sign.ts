/**
 * HMAC-SHA256 sign/verify via Web Crypto (`crypto.subtle` — a global in browsers, Node 18+,
 * and Capacitor webviews; no new dependency).
 *
 * This is tamper-evidence, not non-repudiation: HMAC is symmetric, so the same key both signs
 * and verifies — there is no "public key". A self-service app's own operator can still forge
 * payloads, since any secret embedded in a distributed client bundle is extractable. It only
 * protects against a third party editing a scanned/decoded payload before re-presenting it.
 * Deployments that need third-party-verifiable authenticity without trusting the issuing app
 * binary need asymmetric signing (e.g. ECDSA P-256 via WebCrypto) instead — not implemented
 * here. The key/signer is always host-injected; no default key is ever baked in.
 */

import { fromBase64, toBase64, utf8Encode } from "../../utils/binary.js";
import type { KycSigner, KycVerifier } from "../types.js";

function getSubtle(): SubtleCrypto {
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (!subtle) throw new Error("Web Crypto (crypto.subtle) is not available in this runtime.");
  return subtle;
}

/** Copy into a plain-ArrayBuffer-backed view — WebCrypto's BufferSource type rejects a Uint8Array typed over a generic ArrayBufferLike (e.g. from Buffer.from). */
function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

async function importHmacKey(keyMaterial: string | Uint8Array): Promise<CryptoKey> {
  const raw = typeof keyMaterial === "string" ? utf8Encode(keyMaterial) : keyMaterial;
  return getSubtle().importKey("raw", toBufferSource(raw), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export function createHmacSigner(keyMaterial: string | Uint8Array): KycSigner & KycVerifier {
  const keyPromise = importHmacKey(keyMaterial);
  return {
    async sign(payload: string): Promise<string> {
      const key = await keyPromise;
      const sig = await getSubtle().sign("HMAC", key, toBufferSource(utf8Encode(payload)));
      return toBase64(new Uint8Array(sig));
    },
    async verify(payload: string, signature: string): Promise<boolean> {
      try {
        const key = await keyPromise;
        return await getSubtle().verify(
          "HMAC",
          key,
          toBufferSource(fromBase64(signature)),
          toBufferSource(utf8Encode(payload)),
        );
      } catch {
        return false;
      }
    },
  };
}
