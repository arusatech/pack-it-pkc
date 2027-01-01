import type { P2pSignalling } from "./signalling.js";

export type P2pRole = "host" | "guest";

/** duel: chess, 2 players. group: cards (etc.), host + up to 5 guests. */
export type P2pMode = "duel" | "group";

export type P2pStatus =
  | "idle"
  | "waiting"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "paused"
  | "closed"
  | "error";

export type P2pGameKind = "chess" | "cards";

export interface P2pPlayer {
  peerId: string;
  displayName: string;
}

export interface P2pInvite {
  /** What the host can do: `"history"` means it numbers its echoes (generic sessions). */
  features?: string[];
  packId: string;
  game: P2pGameKind;
  mode: P2pMode;
  maxPlayers: number;
  hostPeerId: string;
  sessionId: string;
  /** One-time, short-lived ticket checked by the host. */
  ticket: string;
  /** Hash / fingerprint shown to the guest (host-supplied or derived). */
  fingerprint: string;
  /** Unix ms; host rejects after this. */
  expiresAt: number;
  /**
   * Protocol version. This release sends `2`. A missing value means an old
   * version. Hosts refuse old chess guests and new guests refuse old chess
   * hosts with `version-mismatch`.
   */
  v?: number;
}

/** A chess move as squares (from / to, optional promotion piece). */
export type P2pMoveSquares = {
  from: string;
  to: string;
  promotion?: string;
};

/** Details of a validated move: the squares plus its place in the move list. */
export type P2pMoveDetail = P2pMoveSquares & {
  /** 1-based position in the move list. */
  ply: number;
};

export interface P2pChessSyncState {
  fen: string;
  moves: string[];
  /** The same moves as `moves`, in order, as squares. */
  squares?: P2pMoveSquares[];
}

/**
 * Host state that survives an app restart (see `exportHostState` and
 * `CreateP2pHostOptions.resume`).
 *
 * SECURITY: this holds the invite ticket and rejoin tokens. Store it like a
 * credential. For generic games, `resume` restores the seats and the action list. Old
 * card guests have no rejoin token and are not saved.
 */
export interface P2pHostState {
  v: 1;
  sessionId: string;
  peerId: string;
  packId: string;
  game: P2pGameKind;
  /** Effective value (chess is always 2). */
  maxPlayers: number;
  gameStarted: boolean;
  invite: P2pInvite | null;
  /**
   * Generic sessions: the numbered action list, with each entry's seat and action
   * ID (so a resumed host still ignores a resend). Absent in states saved before
   * this existed.
   */
  actions?: { n: number; fromPeerId: string; seat: number; aid: string | null; action: unknown }[];
  /** Generic sessions: false once any action was not stored. */
  actionsComplete?: boolean;
  /** Generic sessions: the last action number given. */
  lastActionNo?: number;
  /** SAN moves, in order. */
  moves: string[];
  seats: {
    seat: number;
    peerId: string;
    displayName: string;
    rejoinToken: string;
  }[];
}

/** One entry of a generic session's action list (R23). */
export type P2pAction = { n: number; fromPeerId: string; action: unknown };

export interface P2pSessionEvents {
  /**
   * The match has started, once on every device: after `startMatch()`, on the
   * first action that is not transient, on a welcome that says it has started,
   * and on a resume from a started state.
   */
  onMatchStarted?(): void;
  /**
   * Generic sessions: the whole action list, after a reload (a guest) or a resume
   * (a host), or when the host replaces the guest's list. Not fired for an empty
   * list. `complete` is false if any action was not stored.
   */
  onActionHistory?(info: { actions: P2pAction[]; complete: boolean }): void;
  onStatus?(status: P2pStatus): void;
  /**
   * SAN move already validated by the host. Not fired for a player's own
   * move. `detail` has the squares and the ply.
   */
  onPeerMove?(move: string, fromPeerId: string, detail?: P2pMoveDetail): void;
  /**
   * The host refused your move (illegal or out of turn). Restore the host's
   * position from `state`.
   */
  onMoveRejected?(reason: string, state: P2pChessSyncState): void;
  /** Guest only: fired once seated, with the token to keep for rejoining. */
  onRejoinToken?(token: string): void;
  /**
   * True while the app must keep listening for signals (a seat is open or
   * being reconnected). Fired once at the start, then only on change.
   */
  onSignallingNeeded?(needed: boolean): void;
  /**
   * An action relayed by the host, after host validation. Fired once for every
   * action, and a guest also receives its own actions. Compare `fromPeerId`
   * with your own peer ID to skip them.
   */
  onPeerAction?(action: unknown, fromPeerId: string): void;
  onPlayerJoined?(peerId: string, displayName: string): void;
  onPlayerLeft?(peerId: string): void;
  onSync?(state: P2pChessSyncState): void;
  onPeerLeft?(): void;
  onError?(error: Error): void;
  /** Host-only: invite object to carry via the app (QR / lobby). */
  onInvite?(invite: P2pInvite): void;
}

export interface CreateP2pHostOptions {
  packId: string;
  /**
   * "chess" adds move checking on top of the relay. Unset, or "cards", gives a
   * generic session. "cards" means any game without built-in rules. The wire and
   * invite value stays "cards".
   */
  game?: P2pGameKind;
  /** 2 = duel, up to 6 = group. */
  maxPlayers: number;
  displayName: string;
  signalling: P2pSignalling;
  onEvent?: P2pSessionEvents;
  /** Host-app STUN urls; empty / omit = ICE host candidates only. */
  iceServers?: RTCIceServer[];
  /** Invite TTL ms. Default 120_000. */
  inviteTtlMs?: number;
  /**
   * Called for each new connection; falls back to `iceServers` when it
   * throws or returns nothing.
   */
  getIceServers?: () => Promise<RTCIceServer[]>;
  iceTransportPolicy?: "all" | "relay";
  /** Session ID issued by the server. Without it a random ID is used. */
  sessionId?: string;
  /** Rebuild a host after the app restarts (see `exportHostState`). */
  resume?: P2pHostState;
  /** Optional fingerprint string shown to guests. */
  fingerprint?: string;
  /**
   * Test / non-WebRTC transport. When set, sessions use in-process data
   * pipes instead of RTCPeerConnection (Vitest loopback).
   */
  transportKind?: "webrtc" | "memory";
  /** Shared memory hub id when transportKind is "memory". */
  memoryHubId?: string;
  peerId?: string;
}

export interface JoinP2pSessionOptions {
  invite: P2pInvite;
  displayName: string;
  signalling: P2pSignalling;
  onEvent?: P2pSessionEvents;
  iceServers?: RTCIceServer[];
  /**
   * Called for each new connection; falls back to `iceServers` when it
   * throws or returns nothing.
   */
  getIceServers?: () => Promise<RTCIceServer[]>;
  iceTransportPolicy?: "all" | "relay";
  /** Token from `onRejoinToken`, for a guest whose app reloaded. */
  rejoinToken?: string;
  transportKind?: "webrtc" | "memory";
  memoryHubId?: string;
  peerId?: string;
}

export interface P2pSession {
  readonly role: P2pRole;
  readonly mode: P2pMode;
  readonly status: P2pStatus;
  readonly sessionId: string;
  readonly players: P2pPlayer[];
  /** Current chess FEN when game is chess; empty otherwise. */
  getFen(): string;
  getMoves(): string[];
  /** Host publishes / refreshes an invite (duel or until group is full). */
  createInvite(): P2pInvite;
  /**
   * A chess move as SAN, or as squares (`{ from, to, promotion? }`).
   * The host checks it. Host: an illegal or out-of-turn move calls
   * `onMoveRejected` and throws. Guest: a malformed move throws; a move the
   * host refuses comes back as `onMoveRejected`.
   */
  sendMove(move: string | P2pMoveSquares): void;
  /**
   * Send a game action. Generic sessions only for `transient`. A transient action
   * is relayed to the others, but is not numbered, stored or resent.
   */
  sendAction(action: unknown, opts?: { transient?: boolean }): void;
  /**
   * Generic sessions: the ordered action list, as copies. The host has the full
   * list. Empty for chess, which keeps its moves in `getMoves()`.
   */
  getActions(): P2pAction[];
  resign(): void;
  offerDraw(): void;
  replyDraw(accept: boolean): void;
  requestSync(): void;
  /**
   * Host only: start the match. No new player can join after this, and seated
   * players can still return. A second call does nothing. A guest gets `protocol`.
   */
  startMatch(): void;
  /**
   * Host: the state to save so the host can start again after an app restart
   * (pass it back as `CreateP2pHostOptions.resume`). Guest: `null`.
   *
   * SECURITY: the result holds the invite ticket and rejoin tokens. Store it
   * like a credential and never log it.
   */
  exportHostState(): P2pHostState | null;
  /**
   * Check that the link still works, for example when the app returns to the
   * foreground. Sends a ping now. If nothing at all arrives within 5 s, the
   * link counts as lost and reconnecting starts (a guest) or the seat is held
   * (the host). Does nothing while already reconnecting, after the match
   * ended, or after `close()`.
   */
  checkConnection(): void;
  close(): void;
}

/** Minimal RTCIceServer shape (DOM may be absent in Node). */
export type RTCIceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};
