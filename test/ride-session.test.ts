import { describe, expect, it } from "vitest";
import {
  STUDY_RIDE_BRIDGE_PERMISSIONS,
  buildHostLocationMessage,
  buildHostPresenceMessage,
  buildRideLocationPayload,
  createRideStudyDocument,
  createRideStudyPkc,
  estimateArrivalEta,
  filterNearbyUsers,
  formatEta,
  handleRideCartMessage,
  haversineMeters,
  buildRideRequestPayload,
  parseRideSessionPayload,
  resolvePlayableGameHtml,
  ridePhaseTarget,
  RideLockRegistry,
  unpackStudyPkc,
} from "../src/index.js";
import { PKC_GAME_BRIDGE_SOURCE } from "../src/pkc/bridge.js";

describe("ride session + pack", () => {
  it("computes haversine, nearby list, and arrival ETA", () => {
    const a = { lat: 37.7749, lng: -122.4194 };
    const b = { lat: 37.7755, lng: -122.4188 };
    expect(haversineMeters(a, b)).toBeGreaterThan(50);
    expect(haversineMeters(a, b)).toBeLessThan(120);

    const nearby = filterNearbyUsers(
      [
        { id: "near", lat: b.lat, lng: b.lng, role: "driver" },
        { id: "far", lat: 37.9, lng: -122.4 },
        { id: "nocoords" },
      ],
      a,
      500,
    );
    expect(nearby.map((u) => u.id)).toEqual(["near"]);
    expect(nearby[0]?.distanceM).toBeTypeOf("number");

    const eta = estimateArrivalEta(a, b, { speedMps: 10 });
    expect(eta.distanceM).toBeGreaterThan(50);
    expect(eta.etaSec).toBeGreaterThan(0);
    expect(formatEta(30)).toBe("Arriving");
    expect(formatEta(120)).toBe("2 min");
    expect(ridePhaseTarget("to-pickup", a, b)).toEqual(a);
    expect(ridePhaseTarget("to-dest", a, b)).toEqual(b);

    const loc = buildRideLocationPayload({
      phase: "to-pickup",
      lat: b.lat,
      lng: b.lng,
      target: a,
      fromUserId: "driver-1",
    });
    expect(loc.etaSec).toBeTypeOf("number");
    expect(loc.distanceM).toBeTypeOf("number");
    expect(parseRideSessionPayload(loc)?.kind).toBe("location");
  });

  it("parses ride payloads and enforces first-wins lock", () => {
    const request = buildRideRequestPayload({
      riderId: "rider-1",
      origin: { lat: 1, lng: 2, label: "A" },
      destination: { lat: 3, lng: 4, label: "B" },
    });
    expect(parseRideSessionPayload(request)?.kind).toBe("ride-request");

    const registry = new RideLockRegistry();
    const first = registry.tryAccept({ request, driverId: "driver-1" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = registry.tryAccept({ request, driverId: "driver-2" });
    expect(second).toEqual({ ok: false, reason: "taken" });

    expect(registry.markPickedUp(request.requestId)?.phase).toBe("to-dest");
    expect(registry.complete(request.requestId)?.status).toBe("completed");
  });

  it("handleRideCartMessage broadcasts, locks, and rejects second accept", () => {
    const registry = new RideLockRegistry();
    const request = buildRideRequestPayload({
      riderId: "rider-1",
      origin: { lat: 10, lng: 20 },
      destination: { lat: 11, lng: 21 },
    });

    const broadcast = handleRideCartMessage(
      {
        source: PKC_GAME_BRIDGE_SOURCE,
        type: "ride-broadcast",
        payload: request,
        radiusM: 3000,
      },
      { fromUserId: "rider-1", registry },
    );
    expect(broadcast?.outbound[0]?.target).toBe("broadcast-nearby");
    if (broadcast?.outbound[0]?.target === "broadcast-nearby") {
      expect(broadcast.outbound[0].message.type).toBe("ride-offer");
      expect(broadcast.outbound[0].radiusM).toBe(3000);
    }

    const accept1 = handleRideCartMessage(
      {
        source: PKC_GAME_BRIDGE_SOURCE,
        type: "ride-accept",
        requestId: request.requestId,
        request,
      },
      { fromUserId: "driver-1", registry },
    );
    expect(accept1?.lock?.driverId).toBe("driver-1");
    expect(accept1?.outbound[0]?.target).toBe("users");

    const accept2 = handleRideCartMessage(
      {
        source: PKC_GAME_BRIDGE_SOURCE,
        type: "ride-accept",
        requestId: request.requestId,
        request,
      },
      { fromUserId: "driver-2", registry },
    );
    expect(accept2?.outbound[0]).toMatchObject({
      target: "users",
      message: { type: "ride-rejected", reason: "taken" },
    });
  });

  it("builds host location/presence envelopes", () => {
    expect(buildHostLocationMessage({ lat: 1, lng: 2 }).type).toBe("location");
    expect(buildHostPresenceMessage([{ id: "u1", lat: 1, lng: 2 }])).toMatchObject({
      source: PKC_GAME_BRIDGE_SOURCE,
      type: "presence",
    });
  });

  it("packs a playable ride PKC with ride bridge permissions", () => {
    const { document, pkc } = createRideStudyPkc({
      title: "City Ride",
      userId: "u1",
      role: "driver",
    });
    expect(document.games[0]?.kind).toBe("ride");
    expect(document.games[0]?.bridge?.permissions).toEqual(STUDY_RIDE_BRIDGE_PERMISSIONS);

    const html = resolvePlayableGameHtml(document.games[0]!);
    expect(html).toContain("Broadcast ride request");
    expect(html).toContain("ride-broadcast");
    expect(html).toContain("location-subscribe");
    expect(html).toContain("eta-pill");
    expect(html).toContain("Available riders");
    expect(html).toContain("Mark arrived / picked up");

    const loaded = unpackStudyPkc(pkc);
    expect(loaded.games[0]?.kind).toBe("ride");
    expect(createRideStudyDocument({ title: "X" }).stats.gameCount).toBe(1);
  });
});
