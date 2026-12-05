import type { P2pSignalling } from "./signalling.js";

export type P2pRole = "host" | "guest";

/** duel: chess, 2 players. group: cards (etc.), host + up to 5 guests. */
export type P2pMode = "duel" | "group";

export type P2pStatus =
  | "idle"
  | "waiting"
  | "connecting"
  | "connected"
  | "paused"
  | "closed"
  | "error";

export type P2pGameKind = "chess" | "cards";

export interface P2pPlayer {
  peerId: string;
  displayName: string;
}

export interface P2pInvite {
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
}

export interface P2pChessSyncState {
  fen: string;
  moves: string[];
}

export interface P2pSessionEvents {
  onStatus?(status: P2pStatus): void;
  /** SAN move already validated by the host (or local apply after host OK). */
  onPeerMove?(move: string, fromPeerId: string): void;
  /** Group / game-agnostic action after host validation. */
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
  game: P2pGameKind;
  /** 2 = duel, up to 6 = group. */
  maxPlayers: number;
  displayName: string;
  signalling: P2pSignalling;
  onEvent?: P2pSessionEvents;
  /** Host-app STUN urls; empty / omit = ICE host candidates only. */
  iceServers?: RTCIceServer[];
  /** Invite TTL ms. Default 120_000. */
  inviteTtlMs?: number;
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
  sendMove(san: string): void;
  sendAction(action: unknown): void;
  resign(): void;
  offerDraw(): void;
  replyDraw(accept: boolean): void;
  requestSync(): void;
  close(): void;
}

/** Minimal RTCIceServer shape (DOM may be absent in Node). */
export type RTCIceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};
