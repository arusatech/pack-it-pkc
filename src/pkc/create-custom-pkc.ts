import { packStudyPkc } from "./pack-study.js";
import {
  STUDY_GAME_MODULE_VERSION,
  assembleGameDocument,
} from "./games/assemble-game.js";
import { defaultPkcStudyIcon } from "./default-pkc-icon.js";
import { normalizeStudyIcon } from "./study-icon.js";
import {
  PKC_STUDY_VERSION,
  type PkcStudyAward,
  type PkcStudyCompetition,
  type PkcStudyDocument,
  type PkcStudyIcon,
  type StudyGameAsset,
  type StudyGameBridge,
  type StudyGameKind,
  type StudyGameSpec,
} from "./study-types.js";
import {
  normalizeStudyAward,
  normalizeStudyCompetition,
  normalizeStudyDisplayName,
} from "./study-meta.js";

export type CreateCustomStudyPkcOptions = {
  title?: string | null;
  /** Name shown in lists. Defaults to `title` when omitted. */
  displayName?: string | null;
  source?: string | null;
  kind?: StudyGameKind;
  id?: string;
  markdown?: string;
  /**
   * List icon for host file pickers. Prefer `{ svg: "<svg…>" }` (clamped to ≤32×32).
   * When omitted, the canonical PKC cartridge SVG (`DEFAULT_PKC_ICON_SVG`) is used.
   * Pass `null` to omit the icon entirely.
   */
  icon?: PkcStudyIcon | null;
  award?: PkcStudyAward | string | null;
  competition?: PkcStudyCompetition | string | null;
  /** Free-form config → window.__PKC_GAME__.config */
  config?: Record<string, unknown>;
  html?: string;
  css?: string;
  js?: string;
  /** Optional library script, injected before `js` when the cartridge is assembled. */
  mjs?: string;
  /** Prebuilt full document (skips stitching). */
  documentHtml?: string;
  assets?: StudyGameAsset[];
  bridge?: StudyGameBridge;
  /** Validate assemble succeeds at pack time. Default true. */
  validateAssemble?: boolean;
};

/**
 * Pack any HTML/CSS/JS (or documentHtml) cartridge into a Study PKC.
 *
 * This is the generic game packer for **any** host app. Game UIs live in the
 * app; this library provides schema, `createCustomStudyPkc`, assemble/play
 * helpers, bridge, p2p, and the default PKC list icon.
 */
export function createCustomStudyDocument(
  options: CreateCustomStudyPkcOptions = {},
): PkcStudyDocument {
  const title = options.title ?? "Custom game";
  const kind = options.kind ?? "custom";
  const id = options.id ?? "game-1";

  const hasParts =
    !!(options.documentHtml?.trim() ||
      options.html?.trim() ||
      options.css?.trim() ||
      options.js?.trim() ||
      options.mjs?.trim());

  if (!hasParts) {
    throw new Error("createCustomStudyPkc requires html, css, js, mjs, and/or documentHtml");
  }

  const module = {
    version: STUDY_GAME_MODULE_VERSION,
    html: options.html,
    css: options.css,
    js: options.js,
    mjs: options.mjs,
    documentHtml: options.documentHtml,
    assets: options.assets,
  };

  if (options.validateAssemble !== false) {
    assembleGameDocument(module, {
      title,
      config: options.config,
      kind,
      id,
    });
  }

  const game: StudyGameSpec = {
    kind,
    id,
    title,
    config: options.config ?? {},
    module,
    bridge: options.bridge ?? { permissions: ["close"] },
  };

  const markdown =
    options.markdown ??
    `# ${title}\n\nInteractive game cartridge (\`${kind}\`). Open **Play** to run the embedded HTML/CSS/JS module.\n`;

  const icon =
    options.icon === null
      ? undefined
      : normalizeStudyIcon(options.icon) ??
        normalizeStudyIcon(defaultPkcStudyIcon());
  const displayName =
    normalizeStudyDisplayName(options.displayName) ??
    normalizeStudyDisplayName(title);
  const award = options.award === null ? undefined : normalizeStudyAward(options.award);
  const competition =
    options.competition === null
      ? undefined
      : normalizeStudyCompetition(options.competition);

  return {
    version: PKC_STUDY_VERSION,
    title,
    source: options.source ?? null,
    ...(displayName ? { displayName } : {}),
    ...(award ? { award } : {}),
    ...(competition ? { competition } : {}),
    createdAt: new Date().toISOString(),
    markdown,
    blocks: [],
    chunks: [],
    flashCards: [],
    mcqs: [],
    assets: [],
    games: [game],
    models: { chat: null },
    stats: {
      blockCount: 0,
      chunkCount: 0,
      assetCount: 0,
      flashCardCount: 0,
      mcqCount: 0,
      gameCount: 1,
    },
    ...(icon ? { icon } : {}),
  };
}

export function createCustomStudyPkc(options?: CreateCustomStudyPkcOptions): {
  document: PkcStudyDocument;
  pkc: Uint8Array;
} {
  const document = createCustomStudyDocument(options);
  return { document, pkc: packStudyPkc(document) };
}
