/**
 * Host ↔ cartridge `postMessage` contract (games, ride, custom modules).
 * Transport (WebSocket / WebRTC / …) is host-owned; this module only
 * documents message shapes and small parse helpers.
 */

import type { StudyGameBridgePermission } from "./study-types.js";
import type { RidePresenceUser, RideSessionPayloadV1 } from "./ride/ride-session.js";

export const PKC_GAME_BRIDGE_SOURCE = "pkc-game" as const;

/** Permissions chess (and similar) packs request for remote mirror play. */
export const STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS: StudyGameBridgePermission[] = [
  "close",
  "presence",
  "invite",
  "session-sync",
];

/** Permissions the ride cartridge requests (geo presence + lock + live location). */
export const STUDY_RIDE_BRIDGE_PERMISSIONS: StudyGameBridgePermission[] = [
  "close",
  "presence",
  "invite",
  "session-sync",
  "location",
];

/** Cartridge → host message types. */
export type PkcGameCartToHostType =
  | "ready"
  | "close"
  | "invite"
  | "session-send"
  | "presence-subscribe"
  | "presence-unsubscribe"
  | "share-score"
  | "location-subscribe"
  | "location-unsubscribe"
  | "location-get"
  | "ride-broadcast"
  | "ride-accept"
  | "ride-cancel";

/** Host → cartridge message types. */
export type PkcGameHostToCartType =
  | "close"
  | "invite-received"
  | "invite-accepted"
  | "session-message"
  | "peer-joined"
  | "peer-left"
  | "presence"
  | "location"
  | "ride-offer"
  | "ride-locked"
  | "ride-rejected";

export type ChessSessionPayloadV1 = {
  v: 1;
  kind: "move" | "fen" | "resign";
  move?: { from: string; to: string; promotion?: string };
  fen?: string;
  fromColor?: "w" | "b";
};

export type PkcGameBridgeEnvelope = {
  source: typeof PKC_GAME_BRIDGE_SOURCE;
  type: string;
  [key: string]: unknown;
};

export type PkcPresenceMessage = {
  source: typeof PKC_GAME_BRIDGE_SOURCE;
  type: "presence";
  users: RidePresenceUser[];
};

export type PkcLocationMessage = {
  source: typeof PKC_GAME_BRIDGE_SOURCE;
  type: "location";
  lat: number;
  lng: number;
  accuracy?: number;
  heading?: number;
  speed?: number;
  t?: number;
};

export function isPkcGameBridgeMessage(
  data: unknown,
): data is PkcGameBridgeEnvelope {
  if (!data || typeof data !== "object") return false;
  const msg = data as Record<string, unknown>;
  return msg.source === PKC_GAME_BRIDGE_SOURCE && typeof msg.type === "string";
}

/** Normalize / validate a chess session payload; returns null if unusable. */
export function parseChessSessionPayload(
  payload: unknown,
): ChessSessionPayloadV1 | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (p.v !== 1) return null;
  if (p.kind !== "move" && p.kind !== "fen" && p.kind !== "resign") return null;

  const out: ChessSessionPayloadV1 = { v: 1, kind: p.kind };

  if (p.kind === "move") {
    const move = p.move;
    if (!move || typeof move !== "object") return null;
    const m = move as Record<string, unknown>;
    if (typeof m.from !== "string" || typeof m.to !== "string") return null;
    out.move = {
      from: m.from,
      to: m.to,
      ...(typeof m.promotion === "string" ? { promotion: m.promotion } : {}),
    };
  }

  if (typeof p.fen === "string") out.fen = p.fen;
  if (p.fromColor === "w" || p.fromColor === "b") out.fromColor = p.fromColor;

  if (p.kind === "fen" && typeof out.fen !== "string") return null;

  return out;
}

export function buildChessMovePayload(args: {
  from: string;
  to: string;
  promotion?: string;
  fen: string;
  fromColor: "w" | "b";
}): ChessSessionPayloadV1 {
  return {
    v: 1,
    kind: "move",
    move: {
      from: args.from,
      to: args.to,
      ...(args.promotion ? { promotion: args.promotion } : {}),
    },
    fen: args.fen,
    fromColor: args.fromColor,
  };
}

export function buildChessFenPayload(
  fen: string,
  fromColor?: "w" | "b",
): ChessSessionPayloadV1 {
  return {
    v: 1,
    kind: "fen",
    fen,
    ...(fromColor ? { fromColor } : {}),
  };
}

export function parsePresenceUsers(data: unknown): RidePresenceUser[] {
  if (!data || typeof data !== "object") return [];
  const users = (data as { users?: unknown }).users;
  if (!Array.isArray(users)) return [];
  const out: RidePresenceUser[] = [];
  for (const raw of users) {
    if (!raw || typeof raw !== "object") continue;
    const u = raw as Record<string, unknown>;
    if (typeof u.id !== "string" || !u.id) continue;
    out.push({
      id: u.id,
      ...(typeof u.displayName === "string" ? { displayName: u.displayName } : {}),
      ...(typeof u.lat === "number" ? { lat: u.lat } : {}),
      ...(typeof u.lng === "number" ? { lng: u.lng } : {}),
      ...(typeof u.distanceM === "number" ? { distanceM: u.distanceM } : {}),
      ...(u.role === "rider" || u.role === "driver" || u.role === "any"
        ? { role: u.role }
        : {}),
    });
  }
  return out;
}

/** Re-export ride payload type for hosts that only import the bridge module. */
export type { RideSessionPayloadV1 };
