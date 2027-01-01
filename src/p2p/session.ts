import type { P2pLimits } from "./defaults.js";
import type { P2pRules } from "./rules.js";
import { createCardsRules } from "./rules-cards.js";
import { createChessRules } from "./rules-chess.js";
import { P2pSessionImpl } from "./session-core.js";
import type {
  CreateP2pHostOptions,
  JoinP2pSessionOptions,
  P2pGameKind,
  P2pSession,
} from "./types.js";

function rulesFor(game: P2pGameKind | undefined): P2pRules {
  return game === "chess" ? createChessRules() : createCardsRules();
}

export function createP2pHost(opts: CreateP2pHostOptions): P2pSession {
  return new P2pSessionImpl("host", opts, undefined, rulesFor(opts.game));
}

export function joinP2pSession(opts: JoinP2pSessionOptions): P2pSession {
  return new P2pSessionImpl(
    "guest",
    opts,
    opts.invite,
    rulesFor(opts.invite.game),
  );
}

/**
 * Internal: a host with a given rules plug-in and limits (tests, and any
 * future game). Not exported from `index.ts`.
 * @internal
 */
export function createHostWithRules(
  opts: CreateP2pHostOptions,
  rules: P2pRules,
  limits?: Partial<P2pLimits>,
): P2pSession {
  return new P2pSessionImpl("host", opts, undefined, rules, limits);
}

/**
 * Internal: a guest with a given rules plug-in and limits.
 * @internal
 */
export function joinWithRules(
  opts: JoinP2pSessionOptions,
  rules: P2pRules,
  limits?: Partial<P2pLimits>,
): P2pSession {
  return new P2pSessionImpl("guest", opts, opts.invite, rules, limits);
}

/** @internal test aid */
export function asTestSession(session: P2pSession): P2pSessionImpl {
  return session as P2pSessionImpl;
}
