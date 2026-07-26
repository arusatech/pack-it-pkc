import { packStudyPkc } from "./pack-study.js";
import { createCustomStudyDocument } from "./create-custom-pkc.js";
import {
  TIC_TAC_TOE_VERSION,
  buildTicTacToeModule,
  type TicTacToeConfig,
} from "./games/tic-tac-toe/build-tic-tac-toe-module.js";
import type { PkcStudyDocument } from "./study-types.js";

export type CreateTicTacToeStudyPkcOptions = TicTacToeConfig & {
  title?: string | null;
  source?: string | null;
  id?: string;
  markdown?: string;
};

/**
 * Build a Study PKC containing the Tic Tac Toe cartridge.
 */
export function createTicTacToeStudyDocument(
  options: CreateTicTacToeStudyPkcOptions = {},
): PkcStudyDocument {
  const title = options.title ?? "Tic Tac Toe";
  const module = buildTicTacToeModule();
  const mode = options.mode === "pvp" ? "pvp" : "ai";
  const first = options.first === "O" ? "O" : "X";
  const playerMark = options.playerMark === "O" ? "O" : "X";
  const difficulty = options.difficulty === "easy" ? "easy" : "hard";

  return createCustomStudyDocument({
    title,
    source: options.source,
    kind: "tic-tac-toe",
    id: options.id ?? "tic-tac-toe-1",
    config: {
      version: TIC_TAC_TOE_VERSION,
      mode,
      first,
      playerMark,
      difficulty,
    },
    html: module.html,
    css: module.css,
    js: module.js,
    markdown:
      options.markdown ??
      `# ${title}\n\nGet three in a row — horizontally, vertically, or diagonally. ` +
        `Play against a friend or the built-in AI. Open **Play** to start.\n`,
  });
}

export function createTicTacToeStudyPkc(options?: CreateTicTacToeStudyPkcOptions): {
  document: PkcStudyDocument;
  pkc: Uint8Array;
} {
  const document = createTicTacToeStudyDocument(options);
  return { document, pkc: packStudyPkc(document) };
}
