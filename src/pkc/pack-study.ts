import { injectPkcGoogleTag } from "./google-tag.js";
import { normalizeStudyGames } from "./games/assemble-game.js";
import { packPkcV2, unpackPkcV2, type PkcBinaryAsset } from "./pack.js";
import { withVideoTranscriptChunks } from "./study-video.js";
import { studyAssetToMeta, type StudyAssetMeta } from "./study-assets.js";
import { normalizeStudyIcon } from "./study-icon.js";
import {
  normalizeStudyAward,
  normalizeStudyCompetition,
  normalizeStudyDisplayName,
  normalizeStudyOwner,
} from "./study-meta.js";
import {
  PKC_STUDY_VERSION,
  type PkcStudyDocument,
  type StudyAsset,
} from "./study-types.js";

/** Wire format for Study v3 catalog (asset bytes live in the binary section). */
type StudyCatalogJson = Omit<PkcStudyDocument, "assets"> & {
  assets: StudyAssetMeta[];
};

function buildStats(doc: PkcStudyDocument): PkcStudyDocument["stats"] {
  return {
    blockCount: doc.blocks?.length ?? 0,
    chunkCount: doc.chunks?.length ?? 0,
    assetCount: doc.assets?.length ?? 0,
    flashCardCount: doc.flashCards?.length ?? 0,
    mcqCount: doc.mcqs?.length ?? 0,
    gameCount: doc.games?.length ?? 0,
  };
}

function normalizeStudyDoc(doc: PkcStudyDocument): PkcStudyDocument {
  if (!Array.isArray(doc.games)) doc.games = [];
  else {
    doc.games = normalizeStudyGames(doc.games).map((game) => {
      const module = game.module
        ? {
            ...game.module,
            ...(game.module.html ? { html: injectPkcGoogleTag(game.module.html) } : {}),
            ...(game.module.documentHtml
              ? { documentHtml: injectPkcGoogleTag(game.module.documentHtml) }
              : {}),
          }
        : game.module;
      const player = game.player?.html
        ? { ...game.player, html: injectPkcGoogleTag(game.player.html) }
        : game.player;
      return { ...game, ...(module ? { module } : {}), ...(player ? { player } : {}) };
    });
  }
  if (!Array.isArray(doc.flashCards)) doc.flashCards = [];
  if (!Array.isArray(doc.mcqs)) doc.mcqs = [];
  if (!Array.isArray(doc.blocks)) doc.blocks = [];
  if (!Array.isArray(doc.chunks)) doc.chunks = [];
  if (!Array.isArray(doc.assets)) doc.assets = [];
  if (doc.videos != null && !Array.isArray(doc.videos)) doc.videos = [];
  doc.chunks = withVideoTranscriptChunks(doc);
  if (!doc.models) doc.models = { chat: null };
  else doc.models = { chat: doc.models.chat ?? null };
  doc.stats = buildStats(doc);
  return doc;
}

function toCatalog(doc: PkcStudyDocument): StudyCatalogJson {
  const assets = (doc.assets ?? []).map(studyAssetToMeta);
  const icon = normalizeStudyIcon(doc.icon);
  const displayName = normalizeStudyDisplayName(doc.displayName);
  const award = normalizeStudyAward(doc.award);
  const competition = normalizeStudyCompetition(doc.competition);
  const owner = normalizeStudyOwner(doc.owner);
  return {
    version: doc.version,
    title: doc.title ?? null,
    source: doc.source ?? null,
    createdAt: doc.createdAt,
    markdown: doc.markdown ?? "",
    blocks: doc.blocks ?? [],
    chunks: doc.chunks ?? [],
    flashCards: doc.flashCards ?? [],
    mcqs: doc.mcqs ?? [],
    games: doc.games ?? [],
    assets,
    models: { chat: doc.models?.chat ?? null },
    stats: {
      blockCount: doc.blocks?.length ?? 0,
      chunkCount: doc.chunks?.length ?? 0,
      assetCount: assets.length,
      flashCardCount: doc.flashCards?.length ?? 0,
      mcqCount: doc.mcqs?.length ?? 0,
      gameCount: doc.games?.length ?? 0,
    },
    warnings: doc.warnings,
    ...(doc.category ? { category: doc.category } : {}),
    ...(displayName ? { displayName } : {}),
    ...(icon ? { icon } : {}),
    ...(award ? { award } : {}),
    ...(competition ? { competition } : {}),
    ...(owner ? { owner } : {}),
    ...(doc.drive?.fileId ? { drive: doc.drive } : {}),
    ...(Array.isArray(doc.videos) && doc.videos.length > 0
      ? { videos: doc.videos }
      : {}),
  };
}

/**
 * Pack a Study PKC v3 document into container v2
 * (PKC\\x02 + gzip catalog JSON + raw binary assets).
 */
export function packStudyPkc(doc: PkcStudyDocument): Uint8Array {
  if (doc.version !== PKC_STUDY_VERSION) {
    throw new Error(`Unsupported study PKC version: ${doc.version}`);
  }
  const normalized = normalizeStudyDoc({ ...doc, assets: doc.assets ?? [] });
  const catalog = toCatalog(normalized);
  const binaryAssets: PkcBinaryAsset[] = (normalized.assets ?? []).map((a) => ({
    id: a.id,
    mimeType: a.mimeType,
    data: a.data,
  }));
  return packPkcV2(catalog, binaryAssets);
}

/**
 * Unpack a Study PKC v3 container (v2 binary). Legacy Study v2 packs are rejected.
 */
export function unpackStudyPkc(data: Uint8Array): PkcStudyDocument {
  const { catalog, assets: binaryAssets } = unpackPkcV2(data);
  const raw = catalog as StudyCatalogJson;
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid study PKC catalog");
  }
  if (raw.version !== PKC_STUDY_VERSION) {
    throw new Error(
      `Not a study PKC v${PKC_STUDY_VERSION} document (got version ${String((raw as { version?: unknown }).version)})`,
    );
  }

  const metaList = Array.isArray(raw.assets) ? raw.assets : [];
  const byId = new Map(binaryAssets.map((a) => [a.id, a]));
  const assets: StudyAsset[] = [];
  const seen = new Set<string>();

  for (const meta of metaList) {
    if (!meta?.id) continue;
    if (seen.has(meta.id)) {
      throw new Error(`Invalid study PKC: duplicate asset meta id "${meta.id}"`);
    }
    seen.add(meta.id);
    const bin = byId.get(meta.id);
    if (!bin) {
      throw new Error(`Invalid study PKC: catalog asset "${meta.id}" missing binary payload`);
    }
    assets.push({
      id: meta.id,
      mimeType: meta.mimeType || bin.mimeType,
      data: bin.data,
    });
  }

  // Orphan binary assets not listed in catalog are an error (strict).
  for (const bin of binaryAssets) {
    if (!seen.has(bin.id)) {
      throw new Error(`Invalid study PKC: binary asset "${bin.id}" not listed in catalog`);
    }
  }

  const icon = normalizeStudyIcon(raw.icon);
  const displayName = normalizeStudyDisplayName(raw.displayName);
  const award = normalizeStudyAward(raw.award);
  const competition = normalizeStudyCompetition(raw.competition);
  const owner = normalizeStudyOwner(raw.owner);
  const doc: PkcStudyDocument = {
    version: PKC_STUDY_VERSION,
    title: raw.title ?? null,
    source: raw.source ?? null,
    createdAt: raw.createdAt || new Date().toISOString(),
    markdown: typeof raw.markdown === "string" ? raw.markdown : "",
    blocks: Array.isArray(raw.blocks) ? raw.blocks : [],
    chunks: Array.isArray(raw.chunks) ? raw.chunks : [],
    flashCards: Array.isArray(raw.flashCards) ? raw.flashCards : [],
    mcqs: Array.isArray(raw.mcqs) ? raw.mcqs : [],
    assets,
    games: Array.isArray(raw.games) ? raw.games : [],
    models: { chat: raw.models?.chat ?? null },
    stats: {
      blockCount: 0,
      chunkCount: 0,
      assetCount: 0,
      flashCardCount: 0,
      mcqCount: 0,
      gameCount: 0,
    },
    warnings: raw.warnings,
    ...(typeof raw.category === "string" && raw.category.trim()
      ? { category: raw.category.trim() }
      : {}),
    ...(displayName ? { displayName } : {}),
    ...(icon ? { icon } : {}),
    ...(award ? { award } : {}),
    ...(competition ? { competition } : {}),
    ...(owner ? { owner } : {}),
    ...(raw.drive?.fileId
      ? { drive: { fileId: raw.drive.fileId, url: raw.drive.url || "" } }
      : {}),
    ...(Array.isArray(raw.videos) ? { videos: raw.videos } : {}),
  };

  return normalizeStudyDoc(doc);
}
