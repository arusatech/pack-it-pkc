import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  createP2pHost,
  resetMemoryTransports,
} from "../../src/p2p/index.js";
import { makeGuest, settle } from "./helpers.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  resetMemoryTransports();
});

describe("R23.1: nothing runs until asked", () => {
  it("importing the module creates no timer and no signalling", async () => {
    vi.resetModules(); // load the module again, under fake timers
    expect(vi.getTimerCount()).toBe(0);
    await import("../../src/p2p/index.js");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("R23.2: a generic session is the default", () => {
  it("a host with no game makes a generic session, and the invite says cards", () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost({
      packId: "Games/Generic.pkc",
      maxPlayers: 4,
      displayName: "Host",
      signalling: hub.createAdapter("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: "gen-1",
    });
    const invite = host.createInvite();
    expect(invite.game).toBe("cards");
    expect(invite.mode).toBe("group");
    host.close();
  });

  it("a generic group plays: guests join and actions reach every device", async () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost({
      packId: "Games/Generic.pkc",
      maxPlayers: 3,
      displayName: "Host",
      signalling: hub.createAdapter("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: "gen-2",
    });
    const invite = host.createInvite();
    const got: unknown[] = [];
    const g1 = makeGuest(hub, "gen-2", invite, "g1", {
      onPeerAction: (a) => got.push(a),
    });
    const g2 = makeGuest(hub, "gen-2", invite, "g2");
    await settle(1_000);
    expect(g1.status).toBe("connected");
    expect(g2.status).toBe("connected");
    host.sendAction({ tick: 1 });
    await settle(50);
    expect(got).toEqual([{ tick: 1 }]);
    host.close();
    g1.close();
    g2.close();
  });
});
