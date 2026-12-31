/**
 * Chess rules plug-in: the only session-side module that uses chess.js
 * (through ChessSyncEngine).
 */

import { ChessSyncEngine } from "./chess-sync.js";
import { P2pError } from "./errors.js";
import { parseMoveEcho, parseMovePayload } from "./messages.js";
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
          echo: {
            san: m.san,
            from: m.from,
            to: m.to,
            ...(m.promotion ? { promotion: m.promotion } : {}),
            ply: m.ply,
          },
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
      const e = parseMoveEcho(echo);
      if (!e) return { kind: "ignored" };
      const have = engine.getMoves().length;
      if (e.ply <= have) return { kind: "ignored" }; // already applied
      if (e.ply > have + 1) return { kind: "gap" }; // we missed one: ask for a sync
      // The SAN decides. The squares are for the app: the event reports the
      // ones the engine worked out, never the ones the message claimed.
      const m = engine.applyMove(e.san);
      return {
        kind: "applied",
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
    },
    snapshot: () => engine.snapshot(),
    load: (state) => engine.loadState(state),
    position: () => engine.getFen(),
    history: () => engine.getMoves(),

    fromMoveInput(move) {
      const parsed = parseMovePayload(typeof move === "string" ? { san: move } : move);
      if (!parsed) throw new P2pError("illegal-move", "Invalid move");
      return parsed;
    },
  };
}
