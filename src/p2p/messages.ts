import { P2pError } from "./errors.js";
import type {
  P2pChessSyncState,
  P2pHostState,
  P2pInvite,
  P2pMoveSquares,
} from "./types.js";

export const P2P_MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_ID_LENGTH = 256;

export type P2pMessageType =
  | "hello"
  | "welcome"
  | "move"
  | "action"
  | "sync-request"
  | "sync-state"
  | "resign"
  | "draw-offer"
  | "draw-reply"
  | "ping"
  | "pong"
  | "ack"
  | "bye"
  | "error"
  | "reject-join"
  | "move-reject"
  | "history-request"
  | "history"
  | "match-started";

export type P2pEnvelope = {
  type: P2pMessageType;
  sessionId: string;
  seq: number;
  gameId: string;
  fromPeerId: string;
  payload?: unknown;
};

const KNOWN = new Set<string>([
  "hello",
  "welcome",
  "move",
  "action",
  "sync-request",
  "sync-state",
  "resign",
  "draw-offer",
  "draw-reply",
  "ping",
  "pong",
  "ack",
  "bye",
  "error",
  "reject-join",
  "move-reject",
  "history-request",
  "history",
  "match-started",
]);

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function encodeEnvelope(env: P2pEnvelope): string {
  const json = JSON.stringify(env);
  if (utf8ByteLength(json) > P2P_MAX_MESSAGE_BYTES) {
    throw new P2pError("oversized-message", "P2P message exceeds 64 KB cap");
  }
  return json;
}

export function decodeEnvelope(raw: string): P2pEnvelope {
  if (utf8ByteLength(raw) > P2P_MAX_MESSAGE_BYTES) {
    throw new P2pError("oversized-message", "P2P message exceeds 64 KB cap");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new P2pError("protocol", "Invalid P2P JSON");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new P2pError("protocol", "Invalid P2P envelope");
  }
  const o = parsed as Record<string, unknown>;
  if (typeof o.type !== "string" || !KNOWN.has(o.type)) {
    throw new P2pError("protocol", `Unknown P2P message type: ${String(o.type)}`);
  }
  if (typeof o.sessionId !== "string" || typeof o.gameId !== "string") {
    throw new P2pError("protocol", "Missing sessionId/gameId");
  }
  if (typeof o.seq !== "number" || !Number.isSafeInteger(o.seq) || o.seq < 1) {
    throw new P2pError("protocol", "Missing seq");
  }
  if (typeof o.fromPeerId !== "string") {
    throw new P2pError("protocol", "Missing fromPeerId");
  }
  if (
    o.sessionId.length > MAX_ID_LENGTH ||
    o.gameId.length > MAX_ID_LENGTH ||
    o.fromPeerId.length > MAX_ID_LENGTH
  ) {
    throw new P2pError("protocol", "P2P id too long");
  }
  return {
    type: o.type as P2pMessageType,
    sessionId: o.sessionId,
    seq: o.seq,
    gameId: o.gameId,
    fromPeerId: o.fromPeerId,
    payload: o.payload,
  };
}

/** Drop duplicates / stale messages using last-seen seq per peer. */
export class SeqTracker {
  private last = new Map<string, number>();

  /** Returns true if this seq should be processed (strictly increasing). */
  accept(peerId: string, seq: number): boolean {
    const prev = this.last.get(peerId) ?? 0;
    if (seq <= prev) return false;
    this.last.set(peerId, seq);
    return true;
  }

  peek(peerId: string): number {
    return this.last.get(peerId) ?? 0;
  }

  /** Forget one peer, so its numbering may restart at 1 (reconnect). */
  reset(peerId: string): void {
    this.last.delete(peerId);
  }

  /** Forget every peer (guest: a new host link opened). */
  clear(): void {
    this.last.clear();
  }
}

export class SeqIssuer {
  private next = 1;

  issue(): number {
    const n = this.next;
    this.next += 1;
    return n;
  }
}

// --- Untrusted body parsers ----------------------------------------------------
//
// Everything a peer or the signalling channel hands us is untrusted. Each
// parser returns a typed copy, or null when the type, shape or size is wrong.
// None of them throw.

const HEX_ID = /^[0-9a-f]{16,64}$/;
const HEX_TOKEN = /^[0-9a-f]{32}$/;
const SQUARE = /^[a-h][1-8]$/;
const PROMOTION = /^[qrbn]$/;
const MAX_SDP_CHARS = 32 * 1024;
const MAX_ICE_JSON_CHARS = 4 * 1024;
const MAX_NAME = 64;
const MAX_TICKET = 128;
const MAX_FEN = 100;
const MAX_MOVES = 1000;
const MAX_SAN = 16;
const MAX_REASON = 200;
const MAX_PLAYERS = 6;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isInt(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
}

function isStr(v: unknown, min: number, max: number): v is string {
  return typeof v === "string" && v.length >= min && v.length <= max;
}

/** Optional string field: undefined when absent, null when present but invalid. */
function optStr(v: unknown, re: RegExp): string | undefined | null {
  if (v === undefined) return undefined;
  return typeof v === "string" && re.test(v) ? v : null;
}

/** Optional positive safe integer: undefined when absent, null when invalid. */
function optId(v: unknown): number | undefined | null {
  if (v === undefined) return undefined;
  return isInt(v, 1) ? v : null;
}

function cleanName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  return v.trim().slice(0, MAX_NAME);
}

/**
 * Random hex string from crypto.getRandomValues (2 characters per byte).
 * Throws if secure randomness is not available: tokens must never fall back
 * to Math.random.
 */
export function randomHex(bytes: number): string {
  const c = (globalThis as { crypto?: { getRandomValues?(a: Uint8Array): Uint8Array } })
    .crypto;
  if (!c || typeof c.getRandomValues !== "function") {
    throw new P2pError("protocol", "crypto.getRandomValues is not available");
  }
  const a = new Uint8Array(bytes);
  c.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A player's own display name: trimmed and cut to 64 characters, so it always
 * passes the checks other peers apply to it. A non-string becomes "".
 */
export function sanitizeDisplayName(v: unknown): string {
  return cleanName(v) ?? "";
}

export type P2pJoinRequestBody = {
  /** True for a transport probe with no ticket. */
  ready?: true;
  ticket?: string;
  displayName?: string;
  fingerprint?: string;
  v?: number;
  requestId?: string;
};

export function parseJoinRequestBody(body: unknown): P2pJoinRequestBody | null {
  if (!isObj(body)) return null;
  if (body.ready === true && !body.ticket) return { ready: true };
  if (!isStr(body.ticket, 1, MAX_TICKET)) return null;
  const out: P2pJoinRequestBody = { ticket: body.ticket };
  if (body.displayName !== undefined) {
    const name = cleanName(body.displayName);
    if (name === null) return null;
    out.displayName = name;
  }
  if (body.fingerprint !== undefined) {
    if (!isStr(body.fingerprint, 0, MAX_TICKET)) return null;
    out.fingerprint = body.fingerprint;
  }
  if (body.v !== undefined) {
    if (!isInt(body.v, 0)) return null;
    out.v = body.v;
  }
  const requestId = optStr(body.requestId, HEX_ID);
  if (requestId === null) return null;
  if (requestId !== undefined) out.requestId = requestId;
  return out;
}

export function parseReconnectBody(
  body: unknown,
): { token: string; requestId: string } | null {
  if (!isObj(body)) return null;
  if (typeof body.token !== "string" || !HEX_TOKEN.test(body.token)) return null;
  if (typeof body.requestId !== "string" || !HEX_ID.test(body.requestId)) return null;
  return { token: body.token, requestId: body.requestId };
}

/** A guest's hello. Generic guests also say they want history, and which entries they have. */
export type P2pHelloPayload = {
  displayName: string;
  history?: boolean;
  lastN?: number;
  /** The guest's checksum of its list at lastN (R23.13). */
  sum?: string;
};

export function parseHelloPayload(payload: unknown): P2pHelloPayload | null {
  if (!isObj(payload)) return null;
  const displayName = cleanName(payload.displayName);
  if (displayName === null) return null;
  const out: P2pHelloPayload = { displayName };
  if (payload.history === true) out.history = true;
  // A malformed lastN is dropped, not refused: the guest then gets the whole list.
  if (Number.isSafeInteger(payload.lastN) && (payload.lastN as number) >= 0) {
    out.lastN = payload.lastN as number;
  }
  // A malformed checksum is dropped: the host then sends the whole list (R23.13).
  if (typeof payload.sum === "string" && /^[0-9a-f]{16}$/.test(payload.sum)) {
    out.sum = payload.sum;
  }
  return out;
}

export type P2pSdpBody = {
  attemptId?: number;
  requestId?: string;
  type?: string;
  sdp: string;
};

/** Body of an `offer` or an `answer`. */
export function parseSdpBody(body: unknown): P2pSdpBody | null {
  if (!isObj(body)) return null;
  if (!isStr(body.sdp, 0, MAX_SDP_CHARS) || body.sdp === "") return null;
  const attemptId = optId(body.attemptId);
  if (attemptId === null) return null;
  const requestId = optStr(body.requestId, HEX_ID);
  if (requestId === null) return null;
  const out: P2pSdpBody = { sdp: body.sdp };
  if (attemptId !== undefined) out.attemptId = attemptId;
  if (requestId !== undefined) out.requestId = requestId;
  if (body.type !== undefined) {
    if (!isStr(body.type, 1, 16)) return null;
    out.type = body.type;
  }
  return out;
}

export function parseIceBody(
  body: unknown,
): { attemptId?: number; candidate: Obj } | null {
  if (!isObj(body)) return null;
  const attemptId = optId(body.attemptId);
  if (attemptId === null) return null;
  if (!isObj(body.candidate)) return null;
  let json: string;
  try {
    json = JSON.stringify(body.candidate);
  } catch {
    return null;
  }
  if (json.length > MAX_ICE_JSON_CHARS) return null;
  return attemptId === undefined
    ? { candidate: body.candidate }
    : { attemptId, candidate: body.candidate };
}

function parseSquares(v: unknown): P2pMoveSquares | null {
  if (!isObj(v)) return null;
  if (typeof v.from !== "string" || !SQUARE.test(v.from)) return null;
  if (typeof v.to !== "string" || !SQUARE.test(v.to)) return null;
  if (v.promotion === undefined) return { from: v.from, to: v.to };
  if (typeof v.promotion !== "string" || !PROMOTION.test(v.promotion)) return null;
  return { from: v.from, to: v.to, promotion: v.promotion };
}

/** A move sent by a guest: SAN, or squares. Exactly one form. */
export function parseMovePayload(
  payload: unknown,
): { san: string } | P2pMoveSquares | null {
  if (!isObj(payload)) return null;
  if (payload.san !== undefined) {
    if (payload.from !== undefined || payload.to !== undefined) return null;
    return isStr(payload.san, 1, MAX_SAN) ? { san: payload.san } : null;
  }
  return parseSquares(payload);
}

/** A move echoed by the host: SAN, squares and ply. */
export function parseMoveEcho(
  payload: unknown,
): (P2pMoveSquares & { san: string; ply: number }) | null {
  if (!isObj(payload)) return null;
  if (!isStr(payload.san, 1, MAX_SAN)) return null;
  if (!isInt(payload.ply, 1)) return null;
  const sq = parseSquares(payload);
  if (!sq) return null;
  return { san: payload.san, ...sq, ply: payload.ply };
}

export function parseSyncState(state: unknown): P2pChessSyncState | null {
  if (!isObj(state)) return null;
  if (!isStr(state.fen, 0, MAX_FEN)) return null;
  if (!Array.isArray(state.moves) || state.moves.length > MAX_MOVES) return null;
  const moves: string[] = [];
  for (const m of state.moves) {
    if (!isStr(m, 1, MAX_SAN)) return null;
    moves.push(m);
  }
  const out: P2pChessSyncState = { fen: state.fen, moves };
  if (state.squares !== undefined) {
    if (!Array.isArray(state.squares) || state.squares.length !== moves.length) {
      return null;
    }
    const squares: P2pMoveSquares[] = [];
    for (const s of state.squares) {
      const sq = parseSquares(s);
      if (!sq) return null;
      squares.push(sq);
    }
    out.squares = squares;
  }
  return out;
}

function parsePlayers(v: unknown): { peerId: string; displayName: string }[] | null {
  if (!Array.isArray(v) || v.length > MAX_PLAYERS) return null;
  const out: { peerId: string; displayName: string }[] = [];
  for (const p of v) {
    if (!isObj(p)) return null;
    if (!isStr(p.peerId, 1, MAX_ID_LENGTH)) return null;
    if (!isStr(p.displayName, 0, MAX_NAME)) return null;
    out.push({ peerId: p.peerId, displayName: p.displayName });
  }
  return out;
}

export type P2pWelcomePayload = {
  players: { peerId: string; displayName: string }[];
  seat: number;
  state: P2pChessSyncState;
  rejoinToken?: string;
  v?: number;
  gameStarted?: boolean;
};

export function parseWelcomePayload(payload: unknown): P2pWelcomePayload | null {
  if (!isObj(payload)) return null;
  const players = parsePlayers(payload.players);
  if (!players) return null;
  if (!isInt(payload.seat, 0, MAX_PLAYERS - 1)) return null;
  const state = parseSyncState(payload.state);
  if (!state) return null;
  const out: P2pWelcomePayload = { players, seat: payload.seat, state };
  const token = optStr(payload.rejoinToken, HEX_TOKEN);
  if (token === null) return null;
  if (token !== undefined) out.rejoinToken = token;
  if (payload.v !== undefined) {
    if (!isInt(payload.v, 0)) return null;
    out.v = payload.v;
  }
  if (payload.gameStarted !== undefined) {
    if (typeof payload.gameStarted !== "boolean") return null;
    out.gameStarted = payload.gameStarted;
  }
  return out;
}

export function parseMoveReject(
  payload: unknown,
): { reason: string; state: P2pChessSyncState } | null {
  if (!isObj(payload)) return null;
  if (!isStr(payload.reason, 0, MAX_REASON)) return null;
  const state = parseSyncState(payload.state);
  return state ? { reason: payload.reason, state } : null;
}

function parseInvite(v: unknown): P2pInvite | null {
  if (!isObj(v)) return null;
  if (v.game !== "chess" && v.game !== "cards") return null;
  if (v.mode !== "duel" && v.mode !== "group") return null;
  if (!isInt(v.maxPlayers, 2, MAX_PLAYERS)) return null;
  if (typeof v.expiresAt !== "number" || !Number.isFinite(v.expiresAt)) return null;
  if (
    !isStr(v.packId, 1, MAX_ID_LENGTH) ||
    !isStr(v.hostPeerId, 1, MAX_ID_LENGTH) ||
    !isStr(v.sessionId, 1, MAX_ID_LENGTH) ||
    !isStr(v.ticket, 1, MAX_TICKET) ||
    !isStr(v.fingerprint, 0, MAX_TICKET)
  ) {
    return null;
  }
  const out: P2pInvite = {
    packId: v.packId,
    game: v.game,
    mode: v.mode,
    maxPlayers: v.maxPlayers,
    hostPeerId: v.hostPeerId,
    sessionId: v.sessionId,
    ticket: v.ticket,
    fingerprint: v.fingerprint,
    expiresAt: v.expiresAt,
  };
  if (v.v !== undefined) {
    if (!isInt(v.v, 0)) return null;
    out.v = v.v;
  }
  if (Array.isArray(v.features)) {
    out.features = v.features
      .filter((f): f is string => typeof f === "string" && f.length <= 32)
      .slice(0, 8);
  }
  return out;
}

/** Saved host state (untrusted: it comes back from app storage). */
export function parseHostState(state: unknown): P2pHostState | null {
  if (!isObj(state) || state.v !== 1) return null;
  if (
    !isStr(state.sessionId, 1, 128) ||
    !isStr(state.peerId, 1, MAX_ID_LENGTH) ||
    !isStr(state.packId, 1, MAX_ID_LENGTH)
  ) {
    return null;
  }
  if (state.game !== "chess" && state.game !== "cards") return null;
  if (!isInt(state.maxPlayers, 2, MAX_PLAYERS)) return null;
  if (typeof state.gameStarted !== "boolean") return null;
  let invite: P2pInvite | null = null;
  if (state.invite !== null && state.invite !== undefined) {
    invite = parseInvite(state.invite);
    if (!invite) return null;
  }
  if (!Array.isArray(state.moves) || state.moves.length > MAX_MOVES) return null;
  const moves: string[] = [];
  for (const m of state.moves) {
    if (!isStr(m, 1, MAX_SAN)) return null;
    moves.push(m);
  }
  if (!Array.isArray(state.seats) || state.seats.length > state.maxPlayers - 1) {
    return null;
  }
  // The action list is checked by the session when it resumes (it needs the seat
  // count and the store limits). Here only the shapes are checked.
  if (state.actions !== undefined && !Array.isArray(state.actions)) return null;
  if (state.actionsComplete !== undefined && typeof state.actionsComplete !== "boolean") {
    return null;
  }
  if (
    state.lastActionNo !== undefined &&
    !(Number.isSafeInteger(state.lastActionNo) && (state.lastActionNo as number) >= 0)
  ) {
    return null;
  }
  const seats: P2pHostState["seats"] = [];
  const seenSeats = new Set<number>();
  const seenPeers = new Set<string>();
  const seenTokens = new Set<string>();
  for (const s of state.seats) {
    if (!isObj(s)) return null;
    if (!isInt(s.seat, 1, state.maxPlayers - 1)) return null;
    if (!isStr(s.peerId, 1, MAX_ID_LENGTH)) return null;
    if (!isStr(s.displayName, 0, MAX_NAME)) return null;
    if (typeof s.rejoinToken !== "string" || !HEX_TOKEN.test(s.rejoinToken)) return null;
    if (seenSeats.has(s.seat) || seenPeers.has(s.peerId) || seenTokens.has(s.rejoinToken)) {
      return null;
    }
    seenSeats.add(s.seat);
    seenPeers.add(s.peerId);
    seenTokens.add(s.rejoinToken);
    seats.push({
      seat: s.seat,
      peerId: s.peerId,
      displayName: s.displayName,
      rejoinToken: s.rejoinToken,
    });
  }
  return {
    v: 1,
    sessionId: state.sessionId,
    peerId: state.peerId,
    packId: state.packId,
    game: state.game,
    maxPlayers: state.maxPlayers,
    gameStarted: state.gameStarted,
    invite,
    moves,
    seats,
    ...(state.actions !== undefined
      ? { actions: state.actions as P2pHostState["actions"] }
      : {}),
    ...(state.actionsComplete !== undefined
      ? { actionsComplete: state.actionsComplete as boolean }
      : {}),
    ...(state.lastActionNo !== undefined
      ? { lastActionNo: state.lastActionNo as number }
      : {}),
  };
}