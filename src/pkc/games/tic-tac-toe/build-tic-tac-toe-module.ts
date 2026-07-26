import { STUDY_GAME_MODULE_VERSION } from "../assemble-game.js";
import type { StudyGameModule } from "../../study-types.js";

export const TIC_TAC_TOE_VERSION = 1 as const;

export type TicTacToeMode = "pvp" | "ai";
export type TicTacToeMark = "X" | "O";
export type TicTacToeDifficulty = "easy" | "hard";

export type TicTacToeConfig = {
  /** Player vs player, or vs built-in AI. Default ai. */
  mode?: TicTacToeMode;
  /** Who moves first. Default X. */
  first?: TicTacToeMark;
  /** Human mark when mode is ai. Default X. */
  playerMark?: TicTacToeMark;
  /** AI strength when mode is ai. Default hard. */
  difficulty?: TicTacToeDifficulty;
};

const TTT_CSS = `
:root {
  color-scheme: light dark;
  --bg: #12141a;
  --panel: #1a1d26;
  --text: #e8eaef;
  --muted: #9aa3b5;
  --border: #2c3344;
  --accent: #5b8def;
  --x: #7eb6ff;
  --o: #f0a35e;
  --win: #46c46e;
  --cell: clamp(64px, 22vw, 96px);
  font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  height: 100%;
}
body { display: flex; flex-direction: column; min-height: 100%; }
.toolbar {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 7px 8px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
  flex-shrink: 0;
  overflow: hidden;
}
.title { flex: 0 0 auto; font-weight: 650; font-size: 0.9rem; }
.status {
  flex: 1 1 auto;
  min-width: 60px;
  overflow: hidden;
  color: var(--muted);
  font-size: 0.76rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.actions {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px;
}
.btn {
  font: inherit;
  font-size: 0.78rem;
  color: var(--text);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 7px;
  cursor: pointer;
}
.btn:disabled { opacity: 0.45; cursor: default; }
.btn:hover:not(:disabled) { border-color: var(--accent); }
.btn.active { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 22%, var(--bg)); }
.btn.icon {
  display: inline-grid;
  place-items: center;
  width: 30px;
  height: 30px;
  padding: 5px;
}
.btn.icon svg {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.8;
  pointer-events: none;
}
.play-area {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 18px;
  padding: 16px;
}
.board {
  display: grid;
  grid-template-columns: repeat(3, var(--cell));
  grid-template-rows: repeat(3, var(--cell));
  gap: 0;
  border: 2px solid var(--text);
  background: var(--border);
  user-select: none;
  touch-action: manipulation;
  border-radius: 4px;
  overflow: hidden;
}
.cell {
  width: var(--cell);
  height: var(--cell);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: calc(var(--cell) * 0.48);
  font-weight: 700;
  background: var(--panel);
  border: 1px solid color-mix(in srgb, var(--border) 80%, transparent);
  cursor: pointer;
  color: var(--muted);
  transition: background 120ms ease;
}
.cell:nth-child(3n) { border-right: none; }
.cell:nth-child(n+7) { border-bottom: none; }
.cell:hover:not(:disabled):not(.filled) {
  background: color-mix(in srgb, var(--accent) 14%, var(--panel));
}
.cell.filled { cursor: default; }
.cell.x { color: var(--x); }
.cell.o { color: var(--o); }
.cell.win {
  background: color-mix(in srgb, var(--win) 28%, var(--panel));
  color: #eafff1;
}
.cell:disabled { cursor: default; }
.mode-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
}
.mode-row .btn { padding: 7px 12px; min-width: 72px; font-weight: 600; }
.hint {
  color: var(--muted);
  font-size: 0.8rem;
  text-align: center;
  max-width: 28rem;
  line-height: 1.35;
}
`.trim();

const TTT_HTML = `
<header class="toolbar">
  <span class="title" id="title">Tic Tac Toe</span>
  <span class="status" id="status"></span>
  <div class="actions">
    <button type="button" class="btn icon" id="restart" aria-label="Restart" title="Restart">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.3-5.7" /><path d="M4 4v4h4" /></svg>
    </button>
    <button type="button" class="btn icon" id="close" aria-label="Close" title="Close">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
    </button>
  </div>
</header>
<div class="play-area">
  <div id="board" class="board" role="grid" aria-label="Tic Tac Toe board"></div>
  <div class="mode-row" role="group" aria-label="Game mode">
    <button type="button" class="btn" id="mode-pvp">2 Players</button>
    <button type="button" class="btn" id="mode-ai">vs AI</button>
  </div>
  <p class="hint" id="hint"></p>
</div>
`.trim();

const TTT_JS = `
(function () {
  var boot = window.__PKC_GAME__ || {};
  var cfg = boot.config || {};

  var mode = cfg.mode === "pvp" ? "pvp" : "ai";
  var first = cfg.first === "O" ? "O" : "X";
  var playerMark = cfg.playerMark === "O" ? "O" : "X";
  var difficulty = cfg.difficulty === "easy" ? "easy" : "hard";
  var aiMark = playerMark === "X" ? "O" : "X";

  var titleEl = document.getElementById("title");
  var statusEl = document.getElementById("status");
  var boardEl = document.getElementById("board");
  var restartBtn = document.getElementById("restart");
  var closeBtn = document.getElementById("close");
  var modePvpBtn = document.getElementById("mode-pvp");
  var modeAiBtn = document.getElementById("mode-ai");
  var hintEl = document.getElementById("hint");

  titleEl.textContent = boot.title || "Tic Tac Toe";

  var board = ["", "", "", "", "", "", "", "", ""];
  var turn = first;
  var over = false;
  var winLine = null;
  var cells = [];
  var aiPending = false;

  var WINS = [
    [0,1,2],[3,4,5],[6,7,8],
    [0,3,6],[1,4,7],[2,5,8],
    [0,4,8],[2,4,6]
  ];

  function post(type, payload) {
    try {
      if (window.parent && window.parent !== window) {
        var msg = { source: "pkc-game", type: type };
        if (payload) for (var k in payload) msg[k] = payload[k];
        window.parent.postMessage(msg, "*");
      }
    } catch (_) {}
  }

  function emptyIndexes(b) {
    var out = [];
    for (var i = 0; i < 9; i++) if (!b[i]) out.push(i);
    return out;
  }

  function findWinner(b) {
    for (var i = 0; i < WINS.length; i++) {
      var a = WINS[i][0], c = WINS[i][1], d = WINS[i][2];
      if (b[a] && b[a] === b[c] && b[a] === b[d]) {
        return { mark: b[a], line: WINS[i] };
      }
    }
    return null;
  }

  function scoreBoard(b, depth) {
    var w = findWinner(b);
    if (w) {
      if (w.mark === aiMark) return 10 - depth;
      if (w.mark === playerMark) return depth - 10;
    }
    if (emptyIndexes(b).length === 0) return 0;
    return null;
  }

  function minimax(b, isMax, depth) {
    var scored = scoreBoard(b, depth);
    if (scored !== null) return { score: scored, move: -1 };
    var best = isMax ? { score: -Infinity, move: -1 } : { score: Infinity, move: -1 };
    var moves = emptyIndexes(b);
    for (var i = 0; i < moves.length; i++) {
      var idx = moves[i];
      b[idx] = isMax ? aiMark : playerMark;
      var result = minimax(b, !isMax, depth + 1);
      b[idx] = "";
      if (isMax) {
        if (result.score > best.score) best = { score: result.score, move: idx };
      } else {
        if (result.score < best.score) best = { score: result.score, move: idx };
      }
    }
    return best;
  }

  function pickAiMove() {
    var empties = emptyIndexes(board);
    if (!empties.length) return -1;
    if (difficulty === "easy") {
      // Prefer random; occasionally take a winning/blocking move so easy is not pure noise.
      if (Math.random() < 0.35) {
        for (var i = 0; i < empties.length; i++) {
          board[empties[i]] = aiMark;
          var win = findWinner(board);
          board[empties[i]] = "";
          if (win) return empties[i];
        }
      }
      return empties[(Math.random() * empties.length) | 0];
    }
    return minimax(board.slice(), true, 0).move;
  }

  function setStatus(text) {
    statusEl.textContent = text || "";
  }

  function updateHint() {
    if (mode === "pvp") {
      hintEl.textContent = "Two players share the board. X and O take turns.";
    } else {
      hintEl.textContent =
        "You are " + playerMark + ". AI is " + aiMark +
        " (" + difficulty + "). First move: " + first + ".";
    }
  }

  function updateModeButtons() {
    modePvpBtn.className = "btn" + (mode === "pvp" ? " active" : "");
    modeAiBtn.className = "btn" + (mode === "ai" ? " active" : "");
  }

  function render() {
    for (var i = 0; i < 9; i++) {
      var el = cells[i];
      var mark = board[i];
      el.textContent = mark || "";
      el.className = "cell" +
        (mark ? " filled " + mark.toLowerCase() : "") +
        (winLine && winLine.indexOf(i) >= 0 ? " win" : "");
      el.disabled = over || !!mark || aiPending || (mode === "ai" && turn !== playerMark);
      el.setAttribute("aria-label", mark ? ("Cell " + (i + 1) + " " + mark) : ("Empty cell " + (i + 1)));
    }

    if (over) {
      var w = findWinner(board);
      if (w) setStatus(w.mark + " wins");
      else setStatus("Draw");
    } else if (mode === "ai" && turn !== playerMark) {
      setStatus("AI thinking…");
    } else {
      setStatus(turn + " to move");
    }
  }

  function finishIfDone() {
    var w = findWinner(board);
    if (w) {
      over = true;
      winLine = w.line;
      post("score", { result: "win", winner: w.mark, mode: mode });
      return true;
    }
    if (emptyIndexes(board).length === 0) {
      over = true;
      winLine = null;
      post("score", { result: "draw", mode: mode });
      return true;
    }
    return false;
  }

  function afterHumanMove() {
    if (finishIfDone()) {
      render();
      return;
    }
    turn = turn === "X" ? "O" : "X";
    render();
    if (mode === "ai" && !over && turn === aiMark) {
      scheduleAi();
    }
  }

  function place(idx, mark) {
    if (over || board[idx] || aiPending) return false;
    board[idx] = mark;
    return true;
  }

  function onCellClick(idx) {
    if (over || aiPending) return;
    if (mode === "ai" && turn !== playerMark) return;
    if (!place(idx, turn)) return;
    afterHumanMove();
  }

  function scheduleAi() {
    aiPending = true;
    render();
    setTimeout(function () {
      aiPending = false;
      if (over) return;
      var move = pickAiMove();
      if (move < 0 || !place(move, aiMark)) {
        render();
        return;
      }
      if (finishIfDone()) {
        render();
        return;
      }
      turn = turn === "X" ? "O" : "X";
      render();
    }, difficulty === "hard" ? 280 : 180);
  }

  function reset() {
    board = ["", "", "", "", "", "", "", "", ""];
    turn = first;
    over = false;
    winLine = null;
    aiPending = false;
    updateHint();
    updateModeButtons();
    render();
    if (mode === "ai" && turn === aiMark) scheduleAi();
  }

  function buildBoard() {
    boardEl.innerHTML = "";
    cells = [];
    for (var i = 0; i < 9; i++) {
      (function (idx) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "cell";
        btn.addEventListener("click", function () { onCellClick(idx); });
        boardEl.appendChild(btn);
        cells.push(btn);
      })(i);
    }
  }

  restartBtn.addEventListener("click", reset);
  closeBtn.addEventListener("click", function () {
    post("close");
  });
  modePvpBtn.addEventListener("click", function () {
    if (mode === "pvp") return;
    mode = "pvp";
    reset();
  });
  modeAiBtn.addEventListener("click", function () {
    if (mode === "ai") return;
    mode = "ai";
    reset();
  });

  buildBoard();
  reset();
  post("ready", { title: boot.title || "Tic Tac Toe" });
})();
`.trim();

/** Build the Tic Tac Toe Study game module (html / css / js parts). */
export function buildTicTacToeModule(): StudyGameModule {
  return {
    version: STUDY_GAME_MODULE_VERSION,
    html: TTT_HTML,
    css: TTT_CSS,
    js: TTT_JS,
  };
}
