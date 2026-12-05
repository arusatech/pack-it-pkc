/**
 * Host-side helpers for the ride cartridge.
 * Wire these into your realtime/presence layer; the library does not open sockets.
 */

import { PKC_GAME_BRIDGE_SOURCE, isPkcGameBridgeMessage } from "../bridge.js";
import {
  RideLockRegistry,
  buildRideCancelPayload,
  parseRideSessionPayload,
  type RideLockRecord,
  type RideRequestPayloadV1,
  type RideSessionPayloadV1,
} from "./ride-session.js";

export type RideHostOutbound =
  | {
      target: "broadcast-nearby";
      radiusM?: number;
      fromUserId: string;
      message: {
        source: typeof PKC_GAME_BRIDGE_SOURCE;
        type: "ride-offer";
        payload: RideRequestPayloadV1;
      };
    }
  | {
      target: "users";
      userIds: string[];
      message: Record<string, unknown>;
    }
  | {
      target: "room";
      roomId: string;
      message: Record<string, unknown>;
    };

export type RideHostHandleResult = {
  /** Messages the host should deliver over its transport. */
  outbound: RideHostOutbound[];
  /** Updated lock, when acceptance succeeded. */
  lock?: RideLockRecord;
  /** Parsed ride session payload when the cart sent one. */
  payload?: RideSessionPayloadV1 | null;
};

export type HandleRideCartMessageOptions = {
  /** Authenticated user id of the cartridge sender. */
  fromUserId: string;
  registry: RideLockRegistry;
  /** Default broadcast radius when the cart omits radiusM. */
  defaultRadiusM?: number;
};

function envelope(
  type: string,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  return { source: PKC_GAME_BRIDGE_SOURCE, type, ...fields };
}

/**
 * Process a cartridge → host ride-related `postMessage`.
 * Returns outbound deliveries the host should perform.
 */
export function handleRideCartMessage(
  data: unknown,
  options: HandleRideCartMessageOptions,
): RideHostHandleResult | null {
  if (!isPkcGameBridgeMessage(data)) return null;
  const { fromUserId, registry, defaultRadiusM = 5000 } = options;
  const outbound: RideHostOutbound[] = [];

  if (data.type === "ride-broadcast") {
    const payload = parseRideSessionPayload(data.payload);
    if (!payload || payload.kind !== "ride-request") {
      return { outbound, payload: null };
    }
    // Ensure rider id matches authenticated sender.
    const request: RideRequestPayloadV1 = {
      ...payload,
      riderId: fromUserId,
    };
    const radiusM =
      typeof data.radiusM === "number" && data.radiusM > 0
        ? data.radiusM
        : defaultRadiusM;
    outbound.push({
      target: "broadcast-nearby",
      radiusM,
      fromUserId,
      message: {
        source: PKC_GAME_BRIDGE_SOURCE,
        type: "ride-offer",
        payload: request,
      },
    });
    return { outbound, payload: request };
  }

  if (data.type === "ride-accept") {
    const parsedRequest = parseRideSessionPayload(data.request);
    const reqPayload =
      parsedRequest && parsedRequest.kind === "ride-request" ? parsedRequest : null;
    if (!reqPayload) {
      outbound.push({
        target: "users",
        userIds: [fromUserId],
        message: envelope("ride-rejected", {
          requestId: typeof data.requestId === "string" ? data.requestId : "",
          reason: "expired",
        }),
      });
      return { outbound, payload: null };
    }

    const result = registry.tryAccept({
      request: reqPayload,
      driverId: fromUserId,
    });

    if (!result.ok) {
      outbound.push({
        target: "users",
        userIds: [fromUserId],
        message: envelope("ride-rejected", {
          requestId: reqPayload.requestId,
          reason: result.reason,
        }),
      });
      return { outbound, payload: parseRideSessionPayload(data.payload) };
    }

    const lockedMsg = envelope("ride-locked", {
      ...result.payload,
      payload: result.payload,
    });
    outbound.push({
      target: "users",
      userIds: [result.lock.riderId, result.lock.driverId],
      message: lockedMsg,
    });
    return { outbound, lock: result.lock, payload: result.payload };
  }

  if (data.type === "ride-cancel") {
    const requestId =
      typeof data.requestId === "string"
        ? data.requestId
        : typeof (data.payload as { requestId?: string } | undefined)?.requestId ===
            "string"
          ? (data.payload as { requestId: string }).requestId
          : "";
    if (requestId) registry.cancel(requestId);
    const cancelPayload =
      parseRideSessionPayload(data.payload) ??
      buildRideCancelPayload({
        requestId: requestId || undefined,
        roomId: typeof data.roomId === "string" ? data.roomId : undefined,
        reason: "user-cancel",
      });
    const roomId =
      typeof data.roomId === "string"
        ? data.roomId
        : cancelPayload.kind === "cancel"
          ? cancelPayload.roomId
          : undefined;
    if (roomId) {
      outbound.push({
        target: "room",
        roomId,
        message: envelope("session-message", { payload: cancelPayload }),
      });
    } else if (requestId) {
      // Notify requester at least.
      outbound.push({
        target: "users",
        userIds: [fromUserId],
        message: envelope("session-message", { payload: cancelPayload }),
      });
    }
    return { outbound, payload: cancelPayload };
  }

  if (data.type === "session-send") {
    const payload = parseRideSessionPayload(data.payload);
    if (!payload) return { outbound, payload: null };

    if (payload.kind === "picked-up" && typeof data.roomId === "string") {
      // Best-effort: find lock by room and flip phase.
      for (const lock of registry.listActive()) {
        if (lock.roomId === data.roomId) {
          registry.markPickedUp(lock.requestId);
          break;
        }
      }
    }
    if (payload.kind === "completed" && typeof data.roomId === "string") {
      for (const lock of registry.listActive()) {
        if (lock.roomId === data.roomId) {
          registry.complete(lock.requestId);
          break;
        }
      }
    }

    if (typeof data.roomId === "string" && data.roomId) {
      outbound.push({
        target: "room",
        roomId: data.roomId,
        message: envelope("session-message", {
          roomId: data.roomId,
          fromUserId,
          payload,
        }),
      });
    } else if (payload.kind === "ride-request") {
      // Untargeted session-send of a request → treat like broadcast.
      outbound.push({
        target: "broadcast-nearby",
        radiusM: defaultRadiusM,
        fromUserId,
        message: {
          source: PKC_GAME_BRIDGE_SOURCE,
          type: "ride-offer",
          payload: { ...payload, riderId: fromUserId },
        },
      });
    }
    return { outbound, payload };
  }

  return null;
}

/** Build a host→cart location tick. */
export function buildHostLocationMessage(args: {
  lat: number;
  lng: number;
  accuracy?: number;
  heading?: number;
  speed?: number;
  t?: number;
}): Record<string, unknown> {
  return envelope("location", {
    lat: args.lat,
    lng: args.lng,
    t: args.t ?? Date.now(),
    ...(args.accuracy != null ? { accuracy: args.accuracy } : {}),
    ...(args.heading != null ? { heading: args.heading } : {}),
    ...(args.speed != null ? { speed: args.speed } : {}),
  });
}

/** Build a host→cart geo presence snapshot. */
export function buildHostPresenceMessage(
  users: Array<{
    id: string;
    displayName?: string;
    lat?: number;
    lng?: number;
    distanceM?: number;
    role?: "rider" | "driver" | "any";
  }>,
): Record<string, unknown> {
  return envelope("presence", { users });
}
