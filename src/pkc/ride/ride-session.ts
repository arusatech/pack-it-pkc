/**
 * Ride-hailing session protocol + host-side first-wins lock helpers.
 * Networking/GPS remain host-owned; this module is the stable contract
 * end apps use with the ride PKC cartridge.
 */

export type GeoPoint = {
  lat: number;
  lng: number;
  label?: string;
};

export type RidePresenceUser = {
  id: string;
  displayName?: string;
  lat?: number;
  lng?: number;
  /** Distance from the viewing user in meters (host-computed). */
  distanceM?: number;
  role?: "rider" | "driver" | "any";
};

export type RidePhase = "to-pickup" | "to-dest";

export type RideRequestPayloadV1 = {
  v: 1;
  kind: "ride-request";
  requestId: string;
  riderId: string;
  riderName?: string;
  origin: GeoPoint;
  destination: GeoPoint;
  /** Unix ms when the request was created. */
  createdAt: number;
  /** Optional soft expiry (unix ms). */
  expiresAt?: number;
};

export type RideAcceptPayloadV1 = {
  v: 1;
  kind: "ride-accept";
  requestId: string;
  driverId: string;
  driverName?: string;
};

export type RideLockedPayloadV1 = {
  v: 1;
  kind: "ride-locked";
  requestId: string;
  roomId: string;
  riderId: string;
  driverId: string;
  origin: GeoPoint;
  destination: GeoPoint;
};

export type RideLocationPayloadV1 = {
  v: 1;
  kind: "location";
  phase: RidePhase;
  lat: number;
  lng: number;
  accuracy?: number;
  heading?: number;
  /** Ground speed m/s when known (from host GPS). */
  speed?: number;
  /** Remaining straight-line distance to the phase target (meters). */
  distanceM?: number;
  /** Estimated seconds until arrival at the phase target. */
  etaSec?: number;
  t: number;
  fromUserId?: string;
};

/** Default urban road speed (~30 km/h) when GPS speed is unavailable. */
export const RIDE_DEFAULT_SPEED_MPS = 30_000 / 3_600;

export type RidePickedUpPayloadV1 = {
  v: 1;
  kind: "picked-up";
  roomId: string;
  t: number;
};

export type RideCompletedPayloadV1 = {
  v: 1;
  kind: "completed";
  roomId: string;
  t: number;
};

export type RideCancelPayloadV1 = {
  v: 1;
  kind: "cancel";
  requestId?: string;
  roomId?: string;
  reason?: string;
  t: number;
};

export type RideSessionPayloadV1 =
  | RideRequestPayloadV1
  | RideAcceptPayloadV1
  | RideLockedPayloadV1
  | RideLocationPayloadV1
  | RidePickedUpPayloadV1
  | RideCompletedPayloadV1
  | RideCancelPayloadV1;

export type RideLockRecord = {
  requestId: string;
  roomId: string;
  riderId: string;
  driverId: string;
  origin: GeoPoint;
  destination: GeoPoint;
  phase: RidePhase;
  lockedAt: number;
  status: "locked" | "completed" | "cancelled";
};

function isFiniteNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

function parseGeoPoint(value: unknown): GeoPoint | null {
  if (!value || typeof value !== "object") return null;
  const p = value as Record<string, unknown>;
  if (!isFiniteNumber(p.lat) || !isFiniteNumber(p.lng)) return null;
  if (p.lat < -90 || p.lat > 90 || p.lng < -180 || p.lng > 180) return null;
  return {
    lat: p.lat,
    lng: p.lng,
    ...(typeof p.label === "string" && p.label.trim() ? { label: p.label.trim() } : {}),
  };
}

/** Haversine distance in meters. */
export function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Attach / filter nearby users by radius (host helper). */
export function filterNearbyUsers(
  users: RidePresenceUser[],
  origin: GeoPoint,
  radiusM: number,
): RidePresenceUser[] {
  const out: RidePresenceUser[] = [];
  for (const u of users) {
    if (!isFiniteNumber(u.lat) || !isFiniteNumber(u.lng)) continue;
    const distanceM = haversineMeters(origin, { lat: u.lat, lng: u.lng });
    if (distanceM <= radiusM) {
      out.push({ ...u, distanceM });
    }
  }
  out.sort((a, b) => (a.distanceM ?? 0) - (b.distanceM ?? 0));
  return out;
}

/**
 * Straight-line ETA to a target (pickup or destination).
 * Prefer live GPS `speedMps` when &gt; 1 m/s; otherwise use urban default.
 */
export function estimateArrivalEta(
  from: GeoPoint,
  to: GeoPoint,
  options?: { speedMps?: number; minSpeedMps?: number },
): { distanceM: number; etaSec: number; speedMps: number } {
  const distanceM = haversineMeters(from, to);
  const minSpeed = options?.minSpeedMps ?? 1;
  const raw = options?.speedMps;
  const speedMps =
    typeof raw === "number" && Number.isFinite(raw) && raw >= minSpeed
      ? raw
      : RIDE_DEFAULT_SPEED_MPS;
  const etaSec = distanceM <= 0 ? 0 : Math.max(0, Math.ceil(distanceM / speedMps));
  return { distanceM, etaSec, speedMps };
}

/** Human-readable ETA for the cartridge UI. */
export function formatEta(etaSec: number): string {
  if (!Number.isFinite(etaSec) || etaSec < 0) return "—";
  if (etaSec < 45) return "Arriving";
  if (etaSec < 90) return "1 min";
  const mins = Math.round(etaSec / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** Phase target: pickup while approaching passenger; destination after pickup. */
export function ridePhaseTarget(
  phase: RidePhase,
  origin: GeoPoint,
  destination: GeoPoint,
): GeoPoint {
  return phase === "to-pickup" ? origin : destination;
}

export function createRideRequestId(prefix = "ride"): string {
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function createRideRoomId(requestId: string): string {
  return `room_${requestId}`;
}

export function buildRideRequestPayload(args: {
  requestId?: string;
  riderId: string;
  riderName?: string;
  origin: GeoPoint;
  destination: GeoPoint;
  createdAt?: number;
  expiresAt?: number;
}): RideRequestPayloadV1 {
  const createdAt = args.createdAt ?? Date.now();
  return {
    v: 1,
    kind: "ride-request",
    requestId: args.requestId ?? createRideRequestId(),
    riderId: args.riderId,
    ...(args.riderName ? { riderName: args.riderName } : {}),
    origin: args.origin,
    destination: args.destination,
    createdAt,
    ...(args.expiresAt != null ? { expiresAt: args.expiresAt } : {}),
  };
}

export function buildRideAcceptPayload(args: {
  requestId: string;
  driverId: string;
  driverName?: string;
}): RideAcceptPayloadV1 {
  return {
    v: 1,
    kind: "ride-accept",
    requestId: args.requestId,
    driverId: args.driverId,
    ...(args.driverName ? { driverName: args.driverName } : {}),
  };
}

export function buildRideLockedPayload(
  lock: Pick<
    RideLockRecord,
    "requestId" | "roomId" | "riderId" | "driverId" | "origin" | "destination"
  >,
): RideLockedPayloadV1 {
  return {
    v: 1,
    kind: "ride-locked",
    requestId: lock.requestId,
    roomId: lock.roomId,
    riderId: lock.riderId,
    driverId: lock.driverId,
    origin: lock.origin,
    destination: lock.destination,
  };
}

export function buildRideLocationPayload(args: {
  phase: RidePhase;
  lat: number;
  lng: number;
  accuracy?: number;
  heading?: number;
  speed?: number;
  distanceM?: number;
  etaSec?: number;
  t?: number;
  fromUserId?: string;
  /** When set with phase targets, fills distanceM/etaSec if omitted. */
  target?: GeoPoint;
}): RideLocationPayloadV1 {
  let distanceM = args.distanceM;
  let etaSec = args.etaSec;
  if (args.target && (distanceM == null || etaSec == null)) {
    const est = estimateArrivalEta(
      { lat: args.lat, lng: args.lng },
      args.target,
      { speedMps: args.speed },
    );
    distanceM = distanceM ?? est.distanceM;
    etaSec = etaSec ?? est.etaSec;
  }
  return {
    v: 1,
    kind: "location",
    phase: args.phase,
    lat: args.lat,
    lng: args.lng,
    t: args.t ?? Date.now(),
    ...(args.accuracy != null ? { accuracy: args.accuracy } : {}),
    ...(args.heading != null ? { heading: args.heading } : {}),
    ...(args.speed != null ? { speed: args.speed } : {}),
    ...(distanceM != null ? { distanceM } : {}),
    ...(etaSec != null ? { etaSec } : {}),
    ...(args.fromUserId ? { fromUserId: args.fromUserId } : {}),
  };
}

export function buildRidePickedUpPayload(roomId: string, t = Date.now()): RidePickedUpPayloadV1 {
  return { v: 1, kind: "picked-up", roomId, t };
}

export function buildRideCompletedPayload(
  roomId: string,
  t = Date.now(),
): RideCompletedPayloadV1 {
  return { v: 1, kind: "completed", roomId, t };
}

export function buildRideCancelPayload(args: {
  requestId?: string;
  roomId?: string;
  reason?: string;
  t?: number;
}): RideCancelPayloadV1 {
  return {
    v: 1,
    kind: "cancel",
    t: args.t ?? Date.now(),
    ...(args.requestId ? { requestId: args.requestId } : {}),
    ...(args.roomId ? { roomId: args.roomId } : {}),
    ...(args.reason ? { reason: args.reason } : {}),
  };
}

export function parseRideSessionPayload(payload: unknown): RideSessionPayloadV1 | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (p.v !== 1 || typeof p.kind !== "string") return null;

  switch (p.kind) {
    case "ride-request": {
      const origin = parseGeoPoint(p.origin);
      const destination = parseGeoPoint(p.destination);
      if (
        typeof p.requestId !== "string" ||
        typeof p.riderId !== "string" ||
        !origin ||
        !destination ||
        !isFiniteNumber(p.createdAt)
      ) {
        return null;
      }
      return {
        v: 1,
        kind: "ride-request",
        requestId: p.requestId,
        riderId: p.riderId,
        ...(typeof p.riderName === "string" ? { riderName: p.riderName } : {}),
        origin,
        destination,
        createdAt: p.createdAt,
        ...(isFiniteNumber(p.expiresAt) ? { expiresAt: p.expiresAt } : {}),
      };
    }
    case "ride-accept": {
      if (typeof p.requestId !== "string" || typeof p.driverId !== "string") return null;
      return {
        v: 1,
        kind: "ride-accept",
        requestId: p.requestId,
        driverId: p.driverId,
        ...(typeof p.driverName === "string" ? { driverName: p.driverName } : {}),
      };
    }
    case "ride-locked": {
      const origin = parseGeoPoint(p.origin);
      const destination = parseGeoPoint(p.destination);
      if (
        typeof p.requestId !== "string" ||
        typeof p.roomId !== "string" ||
        typeof p.riderId !== "string" ||
        typeof p.driverId !== "string" ||
        !origin ||
        !destination
      ) {
        return null;
      }
      return {
        v: 1,
        kind: "ride-locked",
        requestId: p.requestId,
        roomId: p.roomId,
        riderId: p.riderId,
        driverId: p.driverId,
        origin,
        destination,
      };
    }
    case "location": {
      if (
        (p.phase !== "to-pickup" && p.phase !== "to-dest") ||
        !isFiniteNumber(p.lat) ||
        !isFiniteNumber(p.lng) ||
        !isFiniteNumber(p.t)
      ) {
        return null;
      }
      return {
        v: 1,
        kind: "location",
        phase: p.phase,
        lat: p.lat,
        lng: p.lng,
        t: p.t,
        ...(isFiniteNumber(p.accuracy) ? { accuracy: p.accuracy } : {}),
        ...(isFiniteNumber(p.heading) ? { heading: p.heading } : {}),
        ...(isFiniteNumber(p.speed) ? { speed: p.speed } : {}),
        ...(isFiniteNumber(p.distanceM) ? { distanceM: p.distanceM } : {}),
        ...(isFiniteNumber(p.etaSec) ? { etaSec: p.etaSec } : {}),
        ...(typeof p.fromUserId === "string" ? { fromUserId: p.fromUserId } : {}),
      };
    }
    case "picked-up": {
      if (typeof p.roomId !== "string" || !isFiniteNumber(p.t)) return null;
      return { v: 1, kind: "picked-up", roomId: p.roomId, t: p.t };
    }
    case "completed": {
      if (typeof p.roomId !== "string" || !isFiniteNumber(p.t)) return null;
      return { v: 1, kind: "completed", roomId: p.roomId, t: p.t };
    }
    case "cancel": {
      if (!isFiniteNumber(p.t)) return null;
      return {
        v: 1,
        kind: "cancel",
        t: p.t,
        ...(typeof p.requestId === "string" ? { requestId: p.requestId } : {}),
        ...(typeof p.roomId === "string" ? { roomId: p.roomId } : {}),
        ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
      };
    }
    default:
      return null;
  }
}

/**
 * In-memory first-wins lock registry for hosts (or tests).
 * Production hosts should mirror the same semantics on their realtime backend.
 */
export class RideLockRegistry {
  private locks = new Map<string, RideLockRecord>();

  get(requestId: string): RideLockRecord | undefined {
    return this.locks.get(requestId);
  }

  listActive(): RideLockRecord[] {
    return [...this.locks.values()].filter((l) => l.status === "locked");
  }

  /**
   * Lock a ride to the first accepting driver.
   * Returns the lock on success, or a reason if already taken / invalid.
   */
  tryAccept(args: {
    request: RideRequestPayloadV1;
    driverId: string;
    roomId?: string;
    now?: number;
  }):
    | { ok: true; lock: RideLockRecord; payload: RideLockedPayloadV1 }
    | { ok: false; reason: "taken" | "cancelled" | "completed" | "expired" | "self" } {
    const now = args.now ?? Date.now();
    if (args.request.expiresAt != null && now > args.request.expiresAt) {
      return { ok: false, reason: "expired" };
    }
    if (args.driverId === args.request.riderId) {
      return { ok: false, reason: "self" };
    }

    const existing = this.locks.get(args.request.requestId);
    if (existing) {
      if (existing.status === "cancelled") return { ok: false, reason: "cancelled" };
      if (existing.status === "completed") return { ok: false, reason: "completed" };
      return { ok: false, reason: "taken" };
    }

    const lock: RideLockRecord = {
      requestId: args.request.requestId,
      roomId: args.roomId ?? createRideRoomId(args.request.requestId),
      riderId: args.request.riderId,
      driverId: args.driverId,
      origin: args.request.origin,
      destination: args.request.destination,
      phase: "to-pickup",
      lockedAt: now,
      status: "locked",
    };
    this.locks.set(lock.requestId, lock);
    return { ok: true, lock, payload: buildRideLockedPayload(lock) };
  }

  markPickedUp(requestId: string): RideLockRecord | null {
    const lock = this.locks.get(requestId);
    if (!lock || lock.status !== "locked") return null;
    lock.phase = "to-dest";
    return lock;
  }

  complete(requestId: string): RideLockRecord | null {
    const lock = this.locks.get(requestId);
    if (!lock || lock.status !== "locked") return null;
    lock.status = "completed";
    return lock;
  }

  cancel(requestId: string): RideLockRecord | null {
    const lock = this.locks.get(requestId);
    if (!lock) {
      const cancelled: RideLockRecord = {
        requestId,
        roomId: createRideRoomId(requestId),
        riderId: "",
        driverId: "",
        origin: { lat: 0, lng: 0 },
        destination: { lat: 0, lng: 0 },
        phase: "to-pickup",
        lockedAt: Date.now(),
        status: "cancelled",
      };
      this.locks.set(requestId, cancelled);
      return cancelled;
    }
    if (lock.status === "completed") return null;
    lock.status = "cancelled";
    return lock;
  }
}
