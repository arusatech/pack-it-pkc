import { packPkcV2, unpackPkcV2, type PkcBinaryAsset } from "../pkc/pack.js";
import { PKC_KYC_VERSION, type KycAsset, type KycRecord } from "./types.js";

/** Wire format for KYC catalog (asset bytes live in the binary section, not inline). */
type KycAssetMeta = { id: string; mimeType: string };
type KycCatalogJson = Omit<KycRecord, "assets"> & { assets: KycAssetMeta[] };

function toCatalog(record: KycRecord): KycCatalogJson {
  const assets = (record.assets ?? []).map((a) => ({ id: a.id, mimeType: a.mimeType }));
  return {
    version: record.version,
    documentType: record.documentType,
    fields: record.fields ?? [],
    validations: record.validations ?? [],
    match: record.match ?? null,
    confidence: record.confidence,
    assets,
    createdAt: record.createdAt,
    warnings: record.warnings ?? [],
  };
}

/**
 * Pack a full (unmasked) {@link KycRecord} into container v2 (PKC\\x02 + gzip catalog + raw assets).
 * This is the local archival record — never the QR-facing artifact, see qr/payload.ts for that.
 */
export function packKycPkc(record: KycRecord): Uint8Array {
  if (record.version !== PKC_KYC_VERSION) {
    throw new Error(`Unsupported KYC PKC version: ${record.version}`);
  }
  const catalog = toCatalog(record);
  const binaryAssets: PkcBinaryAsset[] = (record.assets ?? []).map((a) => ({
    id: a.id,
    mimeType: a.mimeType,
    data: a.data,
  }));
  return packPkcV2(catalog, binaryAssets);
}

/** Unpack a KYC PKC v2 container back into a full {@link KycRecord}. */
export function unpackKycPkc(data: Uint8Array): KycRecord {
  const { catalog, assets: binaryAssets } = unpackPkcV2(data);
  const raw = catalog as KycCatalogJson;
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid KYC PKC catalog");
  }
  if (raw.version !== PKC_KYC_VERSION) {
    throw new Error(
      `Not a KYC PKC v${PKC_KYC_VERSION} record (got version ${String((raw as { version?: unknown }).version)})`,
    );
  }

  const metaList = Array.isArray(raw.assets) ? raw.assets : [];
  const byId = new Map(binaryAssets.map((a) => [a.id, a]));
  const assets: KycAsset[] = [];
  const seen = new Set<string>();

  for (const meta of metaList) {
    if (!meta?.id) continue;
    if (seen.has(meta.id)) {
      throw new Error(`Invalid KYC PKC: duplicate asset meta id "${meta.id}"`);
    }
    seen.add(meta.id);
    const bin = byId.get(meta.id);
    if (!bin) {
      throw new Error(`Invalid KYC PKC: catalog asset "${meta.id}" missing binary payload`);
    }
    assets.push({ id: meta.id, mimeType: meta.mimeType || bin.mimeType, data: bin.data });
  }

  for (const bin of binaryAssets) {
    if (!seen.has(bin.id)) {
      throw new Error(`Invalid KYC PKC: binary asset "${bin.id}" not listed in catalog`);
    }
  }

  return {
    version: PKC_KYC_VERSION,
    documentType: raw.documentType,
    fields: Array.isArray(raw.fields) ? raw.fields : [],
    validations: Array.isArray(raw.validations) ? raw.validations : [],
    match: raw.match ?? null,
    confidence: raw.confidence,
    assets,
    createdAt: raw.createdAt || new Date().toISOString(),
    warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
  };
}
