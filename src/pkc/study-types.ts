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

/** First-party chess cartridge (same module path as custom games). */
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

/** Icon shown in the model list. Emoji, or a small image already in `assets`. */
export interface PkcStudyIcon {
  emoji?: string;
  assetId?: string;
}

/** Where this pack lives in the owner's Google Drive. */
export interface PkcStudyDrive {
  fileId: string;
  url: string;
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

/** Optional tutorial video (URL or packed asset) with topic cues. */
export interface PkcStudyVideo {
  id: string;
  title: string;
  /** https link the author pastes. Mutually exclusive with `assetId`. */
  url?: string;
  /** video/mp4 (etc.) in `assets`. Mutually exclusive with `url`. */
  assetId?: string;
  cues: PkcStudyVideoCue[];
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
  /** Knowledge category id, e.g. `science`. Optional so version 3 packs stay valid. */
  category?: string;
  /** List icon. Missing on packs built before this field. */
  icon?: PkcStudyIcon;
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
