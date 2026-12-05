import { P2pError } from "./errors.js";

export const P2P_MAX_MESSAGE_BYTES = 64 * 1024;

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
  | "reject-join";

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
  if (typeof o.seq !== "number" || !Number.isFinite(o.seq)) {
    throw new P2pError("protocol", "Missing seq");
  }
  if (typeof o.fromPeerId !== "string") {
    throw new P2pError("protocol", "Missing fromPeerId");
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
}

export class SeqIssuer {
  private next = 1;

  issue(): number {
    const n = this.next;
    this.next += 1;
    return n;
  }
}
