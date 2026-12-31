/**
 * Chess rules plug-in: the only session-side module that uses chess.js
 * (through ChessSyncEngine).
 */

import { ChessSyncEngine } from "./chess-sync.js";
import { P2pError } from "./errors.js";
import { parseMovePayload } from "./messages.js";
import type { P2pRules } from "./rules.js";
import type { P2pMoveSquares } from "./types.js";

export function createChessRules(): P2pRules {
  const engine = new ChessSyncEngine();
  return {
    kind: "chess",
    wireType: "move",
    fixedPlayers: 2,
    requiresV2: true,

    parse(payload) {
      const move = parseMovePayload(payload);
      return move ? { action: move } : null;
    },

    toWire: (action) => action,

    apply(action, seat) {
      // Seat 0 (the host) plays white, seat 1 plays black.
      if (engine.whiteToMove() !== (seat === 0)) {
        return { ok: false, kind: "illegal-move", reason: "Move out of turn" };
      }
      try {
        const a = action as { san: string } | P2pMoveSquares;
        const m = engine.applyMove("san" in a ? a.san : a);
        return {
          ok: true,
          echo: { san: m.san },
          event: {
            type: "move",
            san: m.san,
            detail: {
              from: m.from,
              to: m.to,
              ...(m.promotion ? { promotion: m.promotion } : {}),
              ply: m.ply,
            },
          },
        };
      } catch (err) {
        return {
          ok: false,
          kind: "illegal-move",
          reason: err instanceof Error ? err.message : "illegal move",
        };
      }
    },

    applyEcho(echo) {
      const san = (echo as { san?: unknown } | null)?.san;
      if (typeof san !== "string") return { kind: "ignored" };
      const applied = engine.applySan(san);
      return { kind: "applied", event: { type: "move", san: applied } };
    },

    snapshot: () => engine.snapshot(),
    load: (state) => engine.loadState(state),
    position: () => engine.getFen(),
    history: () => engine.getMoves(),

    fromMoveInput(move) {
      if (typeof move === "string") return { san: move };
      const parsed = parseMovePayload(move);
      if (!parsed) throw new P2pError("illegal-move", "Invalid move");
      return parsed;
    },
  };
}
