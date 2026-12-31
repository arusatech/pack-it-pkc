/**
 * Host-side chess validation + FEN / move-list sync using chess.js.
 */
import { Chess } from "chess.js";
import { P2pError } from "./errors.js";
import type { P2pChessSyncState, P2pMoveSquares } from "./types.js";

const SQUARE = /^[a-h][1-8]$/;
const PROMOTION = /^[qrbn]$/;

/** What `applyMove` reports: SAN, squares and the place in the move list. */
export type AppliedMove = {
  san: string;
  from: string;
  to: string;
  promotion?: string;
  /** 1-based position in the move list. */
  ply: number;
};

function squaresOf(m: { from: string; to: string; promotion?: string }): P2pMoveSquares {
  return m.promotion
    ? { from: m.from, to: m.to, promotion: m.promotion }
    : { from: m.from, to: m.to };
}

export class ChessSyncEngine {
  private chess: Chess;
  private moves: string[] = [];
  private squares: P2pMoveSquares[] = [];

  constructor(fen?: string) {
    this.chess = fen ? new Chess(fen) : new Chess();
  }

  getFen(): string {
    return this.chess.fen();
  }

  getMoves(): string[] {
    return [...this.moves];
  }

  /** The same moves as `getMoves()`, as squares, in order. */
  getSquares(): P2pMoveSquares[] {
    return this.squares.map((s) => ({ ...s }));
  }

  snapshot(): P2pChessSyncState {
    return { fen: this.getFen(), moves: this.getMoves(), squares: this.getSquares() };
  }

  /**
   * Replace the position by replaying SAN moves. Squares are rebuilt from the
   * replay, never taken from `state.squares`, so the two lists cannot disagree.
   */
  loadState(state: P2pChessSyncState): void {
    const chess = new Chess();
    const moves: string[] = [];
    const squares: P2pMoveSquares[] = [];
    if (state.moves.length > 0) {
      for (const san of state.moves) {
        let result: ReturnType<Chess["move"]> | null = null;
        try {
          result = chess.move(san);
        } catch {
          result = null;
        }
        if (!result) {
          throw new P2pError("illegal-move", `Cannot load move: ${san}`);
        }
        moves.push(result.san);
        squares.push(squaresOf(result));
      }
      this.chess = chess;
      this.moves = moves;
      this.squares = squares;
      return;
    }
    let next = chess;
    if (state.fen) {
      try {
        next = new Chess(state.fen);
      } catch {
        // Nothing has been replaced yet: the current position stays.
        throw new P2pError("protocol", "Cannot load position: invalid FEN");
      }
    }
    this.chess = next;
    this.moves = [];
    this.squares = [];
  }

  /**
   * Apply a SAN move if legal. Throws P2pError illegal-move otherwise.
   * Does not check "whose turn by peer" — session layer does that.
   */
  applySan(san: string): string {
    return this.applyMove(san).san;
  }

  /**
   * Apply a move given as SAN or as squares. Throws P2pError illegal-move for
   * bad squares, a bad or needless promotion piece, or an illegal move. The
   * position and move lists are unchanged on failure.
   */
  applyMove(input: string | P2pMoveSquares): AppliedMove {
    if (typeof input !== "string") {
      if (
        typeof input?.from !== "string" ||
        typeof input.to !== "string" ||
        !SQUARE.test(input.from) ||
        !SQUARE.test(input.to)
      ) {
        throw new P2pError("illegal-move", "Illegal move: bad squares");
      }
      if (
        input.promotion !== undefined &&
        (typeof input.promotion !== "string" || !PROMOTION.test(input.promotion))
      ) {
        throw new P2pError("illegal-move", "Illegal move: bad promotion piece");
      }
    }
    let result: ReturnType<Chess["move"]>;
    try {
      result =
        typeof input === "string"
          ? this.chess.move(input)
          : this.chess.move({
              from: input.from,
              to: input.to,
              ...(input.promotion ? { promotion: input.promotion } : {}),
            });
    } catch (err) {
      throw new P2pError(
        "illegal-move",
        err instanceof Error ? err.message : `Illegal move: ${String(input)}`,
      );
    }
    if (!result) {
      throw new P2pError("illegal-move", `Illegal move: ${String(input)}`);
    }
    if (typeof input !== "string" && input.promotion && !result.promotion) {
      // chess.js ignores a promotion piece on a move that is not a promotion.
      this.chess.undo();
      throw new P2pError("illegal-move", "Illegal move: no promotion here");
    }
    this.moves.push(result.san);
    this.squares.push(squaresOf(result));
    return {
      san: result.san,
      ...squaresOf(result),
      ply: this.moves.length,
    };
  }

  /** True when the side to move is white. */
  whiteToMove(): boolean {
    return this.chess.turn() === "w";
  }

  isGameOver(): boolean {
    return this.chess.isGameOver();
  }
}

/** Guest/host: map seat index 0 = white, 1 = black for duel. */
export function expectedColorForSeat(seat: 0 | 1): "w" | "b" {
  return seat === 0 ? "w" : "b";
}
