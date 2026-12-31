/**
 * Internal rules plug-in. The session core (seats, queue, signalling,
 * reconnect, delivery) never reads a move or a position: it asks the plug-in.
 * Not exported from `index.ts`.
 */

import type { P2pErrorKind } from "./errors.js";
import type { P2pChessSyncState, P2pMoveDetail } from "./types.js";

/** What the session shows its app after the host accepted an action. */
export type P2pRulesEvent =
  | { type: "move"; san: string; detail?: P2pMoveDetail }
  | { type: "action"; action: unknown };

export type P2pRulesApplyResult =
  | {
      ok: true;
      /** Payload the host relays to every guest. */
      echo: unknown;
      event: P2pRulesEvent;
    }
  | {
      ok: false;
      reason: string;
      /** Defaults to "illegal-move". */
      kind?: Extract<P2pErrorKind, "illegal-move" | "illegal-action">;
    };

export type P2pRulesEchoResult =
  | { kind: "applied"; event: P2pRulesEvent }
  /** Not usable (bad shape) or already applied: nothing to do. */
  | { kind: "ignored" }
  /** The echo skips ahead: ask the host for a sync. */
  | { kind: "gap" };

export interface P2pRules {
  readonly kind: string;
  /** Wire message type that carries this game's actions. */
  readonly wireType: "move" | "action";
  /** Fixed number of players (chess: 2). Unset: taken from the options. */
  readonly fixedPlayers?: number;
  /**
   * Guests must send protocol version 2 or newer. Old guests send unchecked
   * actions, so a game whose rules matter (chess) refuses them.
   */
  readonly requiresV2?: boolean;
  /** Check an untrusted wire payload. null = reject. */
  parse(payload: unknown): { action: unknown } | null;
  /** Wire payload for an action a guest sends to the host. */
  toWire(action: unknown): unknown;
  /** Host: validate and apply an action from `seat` (0 = host). */
  apply(action: unknown, seat: number): P2pRulesApplyResult;
  /** Guest: apply a payload that the host echoed. May throw P2pError. */
  applyEcho(echo: unknown): P2pRulesEchoResult;
  snapshot(): P2pChessSyncState;
  /** Replace the state. Throws P2pError on bad data. */
  load(state: P2pChessSyncState): void;
  /** Public `getFen()`. */
  position(): string;
  /** Public `getMoves()`. */
  history(): string[];
  /** `sendMove()`: turn the public argument into an action. */
  fromMoveInput?(move: unknown): unknown;
}
