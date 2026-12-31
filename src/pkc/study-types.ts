/** Study PKC schema (version 3) — text + binary assets; embeddings computed at runtime. */

export const PKC_STUDY_VERSION = 3 as const;

export type StudyBlockKind =
  | "text"
  | "heading"
  | "list"
  | "table"
  | "image"
  | "qa"
  | "formula"
  | "math";

export interface StudyBBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Binary asset stored outside the JSON catalog (PNG/JPEG/WebP, etc.). */
export interface StudyAsset {
  id: string;
  mimeType: string;
  /** Raw bytes. Present in memory after unpack / before pack. */
  data: Uint8Array;
}

export interface StudyBlock {
  id: string;
  page: number;
  kind: StudyBlockKind;
  title?: string;
  content: string;
  bbox: StudyBBox;
  contentFormat?: "plain" | "mhchem" | "mixed" | "latex";
  question?: string;
  answer?: string;
  /** Reference into `PkcStudyDocument.assets` (replaces inline data URLs). */
  assetId?: string;
  /** PDF text-layer / OCR for image regions (also merged into `content` for RAG). */
  ocrText?: string;
}

export interface RagChunk {
  chunkId: string;
  blockId: string;
  page: number;
  kind: StudyBlockKind;
  text: string;
  /** Set when the text is spoken in a video: its id in `videos`. Rebuilt from the transcript when packing. */
  videoId?: string;
  /** Where that text starts in the video (seconds). Missing when the transcript has no times. */
  startSec?: number;
}

export interface FlashCard {
  id: string;
  blockId: string;
  page: number;
  info: string;
  solution: {
    text: string;
    imageIds?: string[];
  };
}

export interface Mcq {
  id: string;
  blockId: string;
  page: number;
  question: string;
  options: [string, string, string, string];
  answerIndex: 0 | 1 | 2 | 3;
  explanation?: string;
  /** Optional figures for the question stem (asset ids in `assets`). */
  imageIds?: string[];
}

/** Interactive game kinds embeddable in Study PKC (`chess`, `custom`, or any string). */
export type StudyGameKind = string;

/** AI strength 1 (easy) … 5 (hard). Host UI / chess config may override at play time. */
export type StudyGameDifficulty = 1 | 2 | 3 | 4 | 5;

/** Host bridge capabilities a cartridge may request. */
export type StudyGameBridgePermission =
  | "close"
  | "storage"
  | "tts"
  | "clipboard"
  | "share-score"
  /** Host-sourced online peer list / subscribe. */
  | "presence"
  /** Start or accept a peer session (host creates the room). */
  | "invite"
  /** Send/receive opaque room messages (moves, FEN, resign, …). */
  | "session-sync"
  /** Host GPS / location stream for the cartridge (ride, maps, …). */
  | "location";

/**
 * @deprecated Prefer `StudyGameModule.documentHtml`. Kept for packs created before
 * the generic module schema.
 */
export interface StudyGamePlayer {
  mimeType: "text/html";
  html: string;
  version: number;
}

export interface StudyGameAsset {
  id: string;
  mimeType: string;
  /** Raw base64 (no data: prefix) or a full data URL. */
  data: string;
}

/**
 * Cartridge-hosted UI: separate html/css/js for authoring, or a prebuilt documentHtml.
 * Hosts assemble into one sandboxed iframe document.
 */
export interface StudyGameModule {
  /** Module contract version (bump when assemble/bridge contract changes). */
  version: number;
  /** Body markup (used when `documentHtml` is absent). */
  html?: string;
  css?: string;
  js?: string;
  /** Optional library script (`.mjs` / ES module or classic library). Injected before `js`. */
  mjs?: string;
  /** Complete HTML document; skips stitching when present. */
  documentHtml?: string;
  assets?: StudyGameAsset[];
}

export interface StudyGameBridge {
  permissions?: StudyGameBridgePermission[];
}

/**
 * Generic interactive game / mini-app shipped inside Study PKC.
 * Third parties author `module` + `config`; hosts mount via sandboxed iframe.
 */
export interface StudyGameSpec {
  kind: StudyGameKind;
  id: string;
  title?: string;
  /** Free-form config exposed to the cartridge as `window.__PKC_GAME__.config`. */
  config?: Record<string, unknown>;
  /** Executable UI (html/css/js or documentHtml). */
  module?: StudyGameModule;
  bridge?: StudyGameBridge;
  /**
   * @deprecated Use `module.documentHtml`. Normalized on unpack.
   */
  player?: StudyGamePlayer;
}

/**
 * Legacy chess-shaped game fields on older Study packs.
 * New cartridges should use plain `StudyGameSpec` + `config` and app-owned HTML.
 * Kept so unpack/normalize can migrate top-level fen/pgn into `config`.
 *
 * @deprecated Prefer `StudyGameSpec` with `config: { fen, pgn, … }`.
 */
export interface ChessGameSpec extends StudyGameSpec {
  kind: "chess";
  /** @deprecated Prefer config.fen — kept for older packs / helpers. */
  fen?: string;
  /** @deprecated Prefer config.pgn */
  pgn?: string;
  /** @deprecated Prefer config.playerColor */
  playerColor?: "w" | "b";
  /** @deprecated Prefer config.difficulty */
  difficulty?: StudyGameDifficulty;
  /** @deprecated Prefer config.mode */
  mode?: "play" | "puzzle";
}

export type StudyGame = StudyGameSpec;

/**
 * Icon shown when a host lists PKC files (file picker / model list).
 * Prefer inline `svg` so listing does not need to load binary assets.
 * Raster / SVG bytes can still use `assetId` into `assets`.
 *
 * Display contract: never larger than 32×32 CSS pixels (may scale down on
 * dense / small rows). Pack-time + `resolveStudyListIcon` clamp SVG markup.
 */
export interface PkcStudyIcon {
  /**
   * Compact SVG markup (`<svg …>…</svg>`). Preferred for list UIs.
   * Intrinsic size is clamped to ≤32×32; hosts may shrink further with CSS.
   */
  svg?: string;
  /** Fallback when there is no svg/asset (e.g. "🧪"). */
  emoji?: string;
  /** Small image in `assets` (`image/svg+xml` | `image/png` | `image/webp` | `image/jpeg`). */
  assetId?: string;
}

/** Where this pack lives in the owner's Google Drive. */
export interface PkcStudyDrive {
  fileId: string;
  url: string;
}

/** Prize shown on pack lists, e.g. `$10000`. */
export interface PkcStudyAward {
  /** Prize text shown on the list, e.g. `$10000`. */
  prize: string;
  /** Optional list label. Omitted labels leave the prize text unchanged. */
  label?: string;
  /** List motion for the prize line, e.g. `zoom` or `bounce`. */
  motion?: string;
}

/** Competition notes packed with a game or study cartridge. */
export interface PkcStudyCompetition {
  /** Human-readable rules: AI policy, local rounds, finals city, prize play. */
  rules: string;
}

/** Public owner of a sponsored game pack. Email is not packed. */
export interface PkcStudyOwner {
  /** 7-character public UserID of the sponsor / author. */
  publicId: string;
  /** Optional display name shown to the owner report. */
  name?: string;
}

/** Cue linking a video timeline to a block, flashcard, or MCQ. */
export interface PkcStudyVideoCue {
  id: string;
  label: string;
  target: { kind: "block" | "flash" | "mcq"; id: string };
  /** Topic start as `mm:ss` or `hh:mm:ss`. */
  start: string;
  /** How long this topic runs (seconds). */
  offsetSec: number;
}

/** One spoken line or paragraph. Times are missing when only the text is known. */
export interface PkcStudyTranscriptSegment {
  startSec?: number;
  endSec?: number;
  text: string;
}

export interface PkcStudyVideoTranscript {
  /** BCP 47 tag such as `en` or `hi`. */
  language?: string;
  segments: PkcStudyTranscriptSegment[];
}

/** Optional tutorial video (URL or packed asset) with topic cues. */
export interface PkcStudyVideo {
  id: string;
  title: string;
  /** https link the author pastes. Mutually exclusive with `assetId`. */
  url?: string;
  /** video/mp4 (etc.) in `assets`. Mutually exclusive with `url`. */
  assetId?: string;
  cues: PkcStudyVideoCue[];
  /** Length of the whole video, when known. */
  durationSec?: number;
  /** What is said in the video. Missing on packs built before this field. */
  transcript?: PkcStudyVideoTranscript;
}

export interface PkcStudyStats {
  blockCount: number;
  chunkCount: number;
  assetCount: number;
  flashCardCount: number;
  mcqCount: number;
  gameCount: number;
}

export interface PkcStudyDocument {
  version: typeof PKC_STUDY_VERSION;
  title?: string | null;
  source?: string | null;
  /** Name shown in lists. Falls back to `title` when absent. */
  displayName?: string;
  /** Knowledge category id, e.g. `science`. Optional so version 3 packs stay valid. */
  category?: string;
  /** List icon. Missing on packs built before this field. */
  icon?: PkcStudyIcon;
  /** Optional prize advertised on Games / pack lists. */
  award?: PkcStudyAward;
  /** Optional competition rules for events that use this pack. */
  competition?: PkcStudyCompetition;
  /** Sponsor / author who should receive player scores for this pack. */
  owner?: PkcStudyOwner;
  /** Owner's Drive copy. Missing until the pack is uploaded. */
  drive?: PkcStudyDrive;
  /** Tutorial videos + cues. Missing on packs built before this field. */
  videos?: PkcStudyVideo[];
  createdAt: string;
  markdown: string;
  blocks: StudyBlock[];
  chunks: RagChunk[];
  flashCards: FlashCard[];
  mcqs: Mcq[];
  /** Binary assets referenced by blocks / markdown (`pkc-asset:`). */
  assets: StudyAsset[];
  /** Interactive games (chess, …). Empty when none. */
  games: StudyGame[];
  models: {
    /** Chat model used when flash/MCQ were generated (optional). */
    chat?: string | null;
  };
  stats: PkcStudyStats;
  warnings?: string[];
}
