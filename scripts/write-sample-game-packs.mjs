#!/usr/bin/env node
/**
 * Regenerate sample Study PKC game packs under the sibling pkc/packs/ folder.
 * Run from pack-it-pkc after build: npm run write:sample-games
 *
 * Writes Study PKC v3 / container PKC\\x02 packs (pack-it-pkc ≥ 1.2.4).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBallSortStudyPkc,
  createChessStudyPkc,
  createCustomStudyPkc,
  createSudokuStudyPkc,
  createTicTacToeStudyPkc,
  isPkcMagicV2,
} from "../dist/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// pack-it-pkc/scripts → sibling pkc/packs
const outDir = join(__dirname, "../../pkc/packs");

mkdirSync(outDir, { recursive: true });

function writePack(name, pkc) {
  if (!isPkcMagicV2(pkc)) {
    throw new Error(`${name}: expected PKC\\x02 Study v3 container`);
  }
  const path = join(outDir, name);
  writeFileSync(path, pkc);
  console.log("wrote", path, pkc.byteLength, "bytes");
}

const chess = createChessStudyPkc({
  title: "Chess",
  source: "packs/game_chess.pkc",
  difficulty: 3,
  playerColor: "w",
});
writePack("chess.study.pkc", chess.pkc);
writePack("game_chess.pkc", chess.pkc);

const hello = createCustomStudyPkc({
  title: "Hello Game",
  source: "packs/hello-game.study.pkc",
  kind: "hello",
  id: "hello-1",
  config: { greeting: "Hello from the cartridge" },
  css: `
:root {
  color-scheme: light dark;
  --bg: #0f1419;
  --text: #e7ecf3;
  --accent: #3d9cf0;
  font-family: ui-sans-serif, system-ui, sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); }
main {
  min-height: 100%;
  display: grid;
  place-content: center;
  gap: 16px;
  padding: 24px;
  text-align: center;
}
h1 { margin: 0; font-size: 1.6rem; font-weight: 650; }
p { margin: 0; opacity: 0.8; }
button {
  font: inherit;
  padding: 10px 16px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 55%, #fff);
  background: color-mix(in srgb, var(--accent) 22%, transparent);
  color: var(--text);
  cursor: pointer;
}
button:hover { border-color: var(--accent); }
`,
  html: `
<main>
  <h1 id="title">Hello Game</h1>
  <p id="msg"></p>
  <button type="button" id="close">Close</button>
</main>
`,
  js: `
(function () {
  var boot = window.__PKC_GAME__ || {};
  var cfg = boot.config || {};
  document.getElementById("title").textContent = boot.title || "Hello Game";
  document.getElementById("msg").textContent = cfg.greeting || "Ready.";
  document.getElementById("close").onclick = function () {
    parent.postMessage({ source: "pkc-game", type: "close" }, "*");
  };
  parent.postMessage({ source: "pkc-game", type: "ready", title: boot.title || "Hello Game" }, "*");
})();
`,
});
writePack("hello-game.study.pkc", hello.pkc);

const ballSort = createBallSortStudyPkc({
  title: "Ball Sort",
  source: "packs/game_ball_sort.pkc",
  level: 1,
  colors: 4,
});
writePack("ball-sort.study.pkc", ballSort.pkc);
writePack("game_ball_sort.pkc", ballSort.pkc);

const sudoku = createSudokuStudyPkc({
  title: "Sudoku",
  source: "packs/game_sudoku.pkc",
  level: 1,
  difficulty: "easy",
});
writePack("sudoku.study.pkc", sudoku.pkc);
writePack("game_sudoku.pkc", sudoku.pkc);

const ticTacToe = createTicTacToeStudyPkc({
  title: "Tic Tac Toe",
  source: "packs/game_tic_tac_toe.pkc",
  mode: "ai",
  difficulty: "hard",
  first: "X",
  playerMark: "X",
});
writePack("tic-tac-toe.study.pkc", ticTacToe.pkc);
writePack("game_tic_tac_toe.pkc", ticTacToe.pkc);

console.log("All sample game packs are Study PKC v3 (PKC\\x02).");
