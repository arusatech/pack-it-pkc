import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  asTestSession,
  resetMemoryTransports,
  type P2pEnvelope,
  type P2pSession,
  type P2pTransport,
} from "../../src/p2p/index.js";
import { RawGuest, ids, makeGuest, makeHost, rid, seatRaw, settle } from "./helpers.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  resetMemoryTransports();
});

type SendRaw = (t: P2pTransport, env: P2pEnvelope) => void;
type Internals = {
  sendRaw: SendRaw;
  reservations: Map<number, unknown>;
  links: Map<string, unknown>;
  activeRequestIds: Set<string>;
  linkedRequestIds: Set<string>;
};

/** Make the host's sendRaw throw for matching envelopes, with no transport state change. */
function breakSends(
  host: P2pSession,
  when: (env: P2pEnvelope) => boolean,
  times = Infinity,
): { transports: P2pTransport[]; stop: () => void; calls: () => number } {
  const impl = asTestSession(host) as unknown as Internals;
  const original = impl.sendRaw.bind(impl);
  const transports: P2pTransport[] = [];
  let calls = 0;
  let active = true;
  impl.sendRaw = (t, env) => {
    if (active && calls < times && when(env)) {
      calls++;
      transports.push(t);
      throw new P2pError("not-connected", "Data channel not open");
    }
    return original(t, env);
  };
  return {
    transports,
    stop: () => {
      active = false;
    },
    calls: () => calls,
  };
}

describe("6c-1: a welcome that cannot be sent undoes the join completely", () => {
  it("frees the seat, rejects the guest, and fires no join or leave event", async () => {
    const hub = new MemorySignallingHub();
    const statuses: string[] = [];
    const joined: string[] = [];
    const left: string[] = [];
    const host = makeHost(hub, "u1", {
      events: {
        onStatus: (s) => statuses.push(s),
        onPlayerJoined: (id) => joined.push(id),
        onPlayerLeft: (id) => left.push(id),
      },
    });
    const invite = host.createInvite();
    const broken = breakSends(host, (e) => e.type === "welcome", 1);

    const a = new RawGuest(hub, "a");
    a.arm(invite, "u1", rid(1));
    await a.join(invite, { requestId: rid(1) });
    await settle(300);
    a.hello(invite);
    await settle(300);

    expect(broken.calls()).toBe(1);
    const impl = asTestSession(host) as unknown as Internals;
    expect(a.of("join-reject").at(-1)!.body).toMatchObject({
      reason: "direct-connect-failed",
      requestId: rid(1),
    });
    expect(a.welcome()).toBeUndefined();
    expect(ids(host)).toEqual(["host-1"]);
    expect(host.status).toBe("waiting");
    expect(statuses).toEqual(["waiting", "connecting", "waiting"]);
    expect(joined).toEqual([]);
    expect(left).toEqual([]);
    expect(impl.reservations.size).toBe(0);
    expect(impl.links.size).toBe(0);
    expect(impl.activeRequestIds.has(rid(1))).toBe(false);
    expect(impl.linkedRequestIds.has(rid(1))).toBe(false);
    expect(broken.transports[0]!.state).toBe("closed");
    host.close();
  });

  it("the next guest then connects with the same ticket", async () => {
    const hub = new MemorySignallingHub();
    const joined: string[] = [];
    const left: string[] = [];
    const host = makeHost(hub, "u1b", {
      events: { onPlayerJoined: (id) => joined.push(id), onPlayerLeft: (id) => left.push(id) },
    });
    const invite = host.createInvite();
    const broken = breakSends(host, (e) => e.type === "welcome", 1);
    const a = new RawGuest(hub, "a");
    a.arm(invite, "u1b", rid(1));
    await a.join(invite, { requestId: rid(1) });
    await settle(300);
    a.hello(invite);
    await settle(300);
    broken.stop();

    const b = makeGuest(hub, "u1b", invite, "b");
    await settle(800);
    expect(b.status).toBe("connected");
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "b"]);
    expect(joined).toEqual(["b"]);
    expect(left).toEqual([]);
    host.close();
    b.close();
  });

  it("the queue is kept: the next queued guest gets the freed seat, not session-full", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "u1c");
    const invite = host.createInvite();
    const broken = breakSends(host, (e) => e.type === "welcome", 1);
    const a = new RawGuest(hub, "a");
    a.arm(invite, "u1c", rid(1));
    await a.join(invite, { requestId: rid(1) });
    const errors: string[] = [];
    const b = makeGuest(hub, "u1c", invite, "b", {
      onError: (e) => errors.push((e as P2pError).kind),
    }); // queued behind a
    await settle(300);
    a.hello(invite);
    await settle(800);

    expect(broken.calls()).toBe(1);
    expect(a.of("join-reject").at(-1)!.body).toMatchObject({ reason: "direct-connect-failed" });
    expect(errors).toEqual([]);
    expect(b.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "b"]);
    host.close();
    b.close();
  });

  it("the guest that was refused can ask again with the same request id", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "u1d");
    const invite = host.createInvite();
    const broken = breakSends(host, (e) => e.type === "welcome", 1);
    const a = new RawGuest(hub, "a");
    a.arm(invite, "u1d", rid(1));
    await a.join(invite, { requestId: rid(1) });
    await settle(300);
    a.hello(invite);
    await settle(300);
    broken.stop();
    expect(a.of("join-ok")).toHaveLength(1);

    // The request id is not blocked: the same request starts a new reservation.
    await a.join(invite, { requestId: rid(1) });
    await settle(10);
    expect(a.of("join-ok")).toHaveLength(2);
    expect(host.status).toBe("connecting");
    host.close();
  });

  it("a welcome that works is unchanged: seated once, one join event, request id remembered", async () => {
    const hub = new MemorySignallingHub();
    const joined: string[] = [];
    const host = makeHost(hub, "u1e", { events: { onPlayerJoined: (id) => joined.push(id) } });
    const invite = host.createInvite();
    const g = await seatRaw(hub, "u1e", invite, "g", 5);
    expect(joined).toEqual(["g"]);
    expect(ids(host)).toEqual(["host-1", "g"]);
    const impl = asTestSession(host) as unknown as Internals;
    expect(impl.linkedRequestIds.has(rid(5))).toBe(true);
    expect(g.welcome()).toBeDefined();
    host.close();
  });
});

describe("6c-2: a link whose sends keep failing is dropped at the ping limit", () => {
  async function seated(hubId: string) {
    const hub = new MemorySignallingHub();
    const left: string[] = [];
    const peerLeft: number[] = [];
    const statuses: string[] = [];
    const host = makeHost(hub, hubId, {
      events: {
        onPlayerLeft: (id) => left.push(id),
        onPeerLeft: () => peerLeft.push(1),
        onStatus: (s) => statuses.push(s),
      },
    });
    // A raw guest: it does not ping, so the host has no message to answer.
    const guest = await seatRaw(hub, hubId, host.createInvite(), "g", 1);
    expect(ids(host)).toEqual(["host-1", "g"]);
    return { host, guest, left, peerLeft, statuses };
  }

  it("every send throws, no state change: dropped once the limit is passed", async () => {
    const { host, left, peerLeft, statuses } = await seated("u2");
    const broken = breakSends(host, () => true);
    await settle(44_900); // pings at 15, 30, 45 s: 3 misses, the limit is "more than 3"
    expect(ids(host)).toEqual(["host-1", "g"]);
    expect(left).toEqual([]);
    await settle(15_100); // the 4th ping, at 60 s: the link is lost
    expect(broken.calls()).toBeGreaterThanOrEqual(4);
    // The seat is held for the guest for 120 s before it is released.
    expect(host.status).toBe("reconnecting");
    expect(ids(host)).toEqual(["host-1", "g"]);
    expect(left).toEqual([]);
    await settle(120_100);
    expect(ids(host)).toEqual(["host-1"]);
    expect(left).toEqual(["g"]);
    expect(peerLeft).toHaveLength(1);
    expect(host.status).toBe("paused");
    expect(statuses.at(-1)).toBe("paused");
    host.close();
  });

  it("the limit follows the missLimit and pingMs settings", async () => {
    const hub = new MemorySignallingHub();
    const left: string[] = [];
    const host = makeHost(hub, "u2b", {
      limits: { pingMs: 1_000, missLimit: 1 },
      events: { onPlayerLeft: (id) => left.push(id) },
    });
    const guest = await seatRaw(hub, "u2b", host.createInvite(), "g", 1);
    breakSends(host, () => true);
    await settle(1_000);
    expect(left).toEqual([]);
    await settle(1_000);
    expect(host.status).toBe("reconnecting"); // lost at the second ping, now held
    expect(left).toEqual([]);
    await settle(120_100);
    expect(left).toEqual(["g"]);
    void guest;
    host.close();
  });

  it("a guest that stays silent while sends succeed is still dropped (unchanged)", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "u2c");
    const invite = host.createInvite();
    const ghost = await seatRaw(hub, "u2c", invite, "ghost", 1); // never answers pings
    expect(ids(host)).toEqual(["host-1", "ghost"]);
    await settle(60_100);
    expect(host.status).toBe("reconnecting"); // held for 120 s
    expect(ids(host)).toEqual(["host-1", "ghost"]);
    await settle(120_100);
    expect(ids(host)).toEqual(["host-1"]);
    void ghost;
    host.close();
  });

  it("a send that fails once and then works does not drop the guest", async () => {
    const hub = new MemorySignallingHub();
    const left: string[] = [];
    const host = makeHost(hub, "u2d", { events: { onPlayerLeft: (id) => left.push(id) } });
    const guest = makeGuest(hub, "u2d", host.createInvite(), "g");
    await settle(500);
    const broken = breakSends(host, (e) => e.type === "ping");
    await settle(15_100); // first ping throws
    broken.stop();
    await settle(120_000); // later pings work and the guest answers them
    expect(ids(host)).toEqual(["host-1", "g"]);
    expect(left).toEqual([]);
    host.close();
    guest.close();
  });
});
