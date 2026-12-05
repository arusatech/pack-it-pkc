/**
 * Host-side chess validation + FEN / move-list sync using chess.js.
 */

import { Chess } from "chess.js";
import { P2pError } from "./errors.js";
import type { P2pChessSyncState } from "./types.js";

export class ChessSyncEngine {
  private chess: Chess;
  private moves: string[] = [];

  constructor(fen?: string) {
    this.chess = fen ? new Chess(fen) : new Chess();
  }

  getFen(): string {
    return this.chess.fen();
  }

  getMoves(): string[] {
    return [...this.moves];
  }

  snapshot(): P2pChessSyncState {
    return { fen: this.getFen(), moves: this.getMoves() };
  }

  loadState(state: P2pChessSyncState): void {
    this.chess = new Chess();
    this.moves = [];
    if (state.moves.length > 0) {
      for (const san of state.moves) {
        const result = this.chess.move(san);
        if (!result) {
          throw new P2pError("illegal-move", `Cannot load move: ${san}`);
        }
        this.moves.push(result.san);
      }
      return;
    }
    if (state.fen) {
      this.chess = new Chess(state.fen);
    }
  }

  /**
   * Apply a SAN move if legal. Throws P2pError illegal-move otherwise.
   * Does not check "whose turn by peer" — session layer does that.
   */
  applySan(san: string): string {
    let result: ReturnType<Chess["move"]>;
    try {
      result = this.chess.move(san);
    } catch (err) {
      throw new P2pError(
        "illegal-move",
        err instanceof Error ? err.message : `Illegal move: ${san}`,
      );
    }
    if (!result) {
      throw new P2pError("illegal-move", `Illegal move: ${san}`);
    }
    this.moves.push(result.san);
    return result.san;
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
