import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  asTestSession,
  resetMemoryTransports,
  type P2pSession,
  type P2pSessionEvents,
  type P2pSignalMessage,
  type P2pTransport,
  type P2pTransportState,
} from "../../src/p2p/index.js";
import { createChessRules } from "../../src/p2p/rules-chess.js";
import { joinWithRules } from "../../src/p2p/session.js";
import { RAW_HOST_TOKEN, RawHost, makeGuest, makeHost, makeInvite, settle } from "./helpers.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  resetMemoryTransports();
});

// --- helpers ---------------------------------------------------------------------------

/** Everything a guest's app is told, in order. */
function guestLog() {
  const log: string[] = [];
  const events: P2pSessionEvents = {
    onStatus: (s) => log.push(`status:${s}`),
    onSignallingNeeded: (n) => log.push(`hint:${n}`),
    onPeerLeft: () => log.push("peerLeft"),
    onError: (e) => log.push(`error:${(e as P2pError).kind}`),
    onSync: () => log.push("sync"),
  };
  return { log, events };
}

type GuestInternals = {
  pingTimer: unknown;
  token: string | null;
  guestTransport: P2pTransport | null;
  episode: unknown;
  requestId: string;
  onGuestTransportState(t: P2pTransport, s: P2pTransportState): void;
};
const inner = (g: P2pSession) => asTestSession(g) as unknown as GuestInternals;

/**
 * The tail of the log from the host's goodbye on. The hint was already false
 * (the guest was connected), so it does not fire again.
 */
const AFTER_BYE = ["status:paused", "peerLeft", "error:host-left"];

async function endedGuest(hubId: string) {
  const hub = new MemorySignallingHub();
  const host = makeHost(hub, hubId);
  const sent: P2pSignalMessage[] = [];
  const g = guestLog();
  const guest = makeGuest(hub, hubId, host.createInvite(), "g1", g.events, (m) => sent.push(m));
  await settle(500);
  expect(guest.status).toBe("connected");
  return { hub, host, guest, g, sent };
}

// --- 8c-1: the match is over after a bye -------------------------------------------------------

describe("8c: after the host's bye the guest does not try to reconnect", () => {
  it("duel: paused, the last event is host-left, and 130 s later nothing has changed", async () => {
    const { host, guest, g, sent } = await endedGuest("b1");
    const transport = inner(guest).guestTransport!;
    const signalsBefore = sent.length;
    host.close();
    await settle(100);

    expect(guest.status).toBe("paused");
    expect(g.log.slice(-3)).toEqual(AFTER_BYE);
    expect(g.log.at(-1)).toBe("error:host-left");
    expect(g.log.filter((l) => l.startsWith("hint:")).at(-1)).toBe("hint:false");
    const logLength = g.log.length;

    await settle(130_000);
    expect(sent.length).toBe(signalsBefore); // no reconnect, no ping, nothing
    expect(sent.filter((m) => m.kind === "reconnect")).toEqual([]);
    expect(g.log.length).toBe(logLength);
    expect(guest.status).toBe("paused");
    expect(transport.state).toBe("closed");
  });

  it("everything is cleared: ping timer, token, transport, episode", async () => {
    const { host, guest } = await endedGuest("b2");
    expect(inner(guest).pingTimer).not.toBeNull();
    expect(inner(guest).token).toMatch(/^[0-9a-f]{32}$/);
    host.close();
    await settle(100);
    expect(inner(guest).pingTimer).toBeNull();
    expect(inner(guest).token).toBeNull();
    expect(inner(guest).guestTransport).toBeNull();
    expect(inner(guest).episode).toBeNull();
  });

  it("a transport event, a ping miss or a signal after the bye changes nothing", async () => {
    const { hub, host, guest, g, sent } = await endedGuest("b3");
    const transport = inner(guest).guestTransport!;
    const requestId = inner(guest).requestId;
    host.close();
    await settle(100);
    const logLength = g.log.length;
    const signals = sent.length;

    for (const st of ["disconnected", "closed", "failed", "connected"] as const) {
      inner(guest).onGuestTransportState(transport, st);
    }
    const hostSide = hub.createAdapter("host-1");
    const invite = host.createInvite.bind(host);
    void invite;
    for (const kind of ["join-ok", "join-queued", "join-reject", "offer"] as const) {
      await hostSide.sendSignal({
        kind,
        sessionId: host.sessionId,
        fromPeerId: "host-1",
        toPeerId: "g1",
        body: { requestId, reason: "session-full", attemptId: 9, sdp: "x" },
      });
    }
    await settle(130_000);
    expect(g.log.length).toBe(logLength);
    expect(guest.status).toBe("paused");
    expect(sent.length).toBe(signals);
  });

  it("close() still works afterwards", async () => {
    const { host, guest, g } = await endedGuest("b4");
    host.close();
    await settle(100);
    expect(() => guest.close()).not.toThrow();
    expect(guest.status).toBe("closed");
    expect(g.log.at(-1)).toBe("status:closed");
    await settle(130_000);
    expect(guest.status).toBe("closed");
  });

  it("a guest that was waiting out a disconnected link also ends cleanly", async () => {
    const { host, guest, g } = await endedGuest("b5");
    inner(guest).onGuestTransportState(inner(guest).guestTransport!, "disconnected");
    expect(guest.status).toBe("reconnecting");
    host.close();
    await settle(100);
    expect(guest.status).toBe("paused");
    expect(g.log.at(-1)).toBe("error:host-left");
    await settle(130_000);
    expect(guest.status).toBe("paused");
  });

  it("a second bye does not repeat the events", async () => {
    const { host, guest, g } = await endedGuest("b6");
    host.close();
    await settle(100);
    const length = g.log.length;
    // A replayed goodbye on a closed channel cannot arrive; ask the handler directly.
    (guest as unknown as { onGuestChannelMessage(raw: string): void }).onGuestChannelMessage(
      JSON.stringify({
        type: "bye",
        sessionId: host.sessionId,
        seq: 999,
        gameId: "Games/Chess.pkc",
        fromPeerId: "host-1",
      }),
    );
    expect(g.log.length).toBe(length);
  });
});

describe("8c: the same in a group game", () => {
  it("every guest ends, with nothing changing for 130 s", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "grp", { game: "cards", maxPlayers: 4 });
    const invite = host.createInvite();
    const guests: { guest: P2pSession; g: ReturnType<typeof guestLog>; sent: P2pSignalMessage[] }[] = [];
    for (const id of ["g1", "g2", "g3"]) {
      const g = guestLog();
      const sent: P2pSignalMessage[] = [];
      guests.push({ guest: makeGuest(hub, "grp", invite, id, g.events, (m) => sent.push(m)), g, sent });
    }
    await settle(1_000);
    for (const { guest } of guests) expect(guest.status).toBe("connected");
    const before = guests.map((x) => x.sent.length);

    host.close();
    await settle(100);
    const lengths = guests.map((x) => x.g.log.length);
    for (const { guest, g } of guests) {
      expect(guest.status).toBe("paused");
      expect(g.log.slice(-3)).toEqual(AFTER_BYE);
    }
    await settle(130_000);
    guests.forEach(({ guest, g, sent }, i) => {
      expect(g.log.length).toBe(lengths[i]);
      expect(guest.status).toBe("paused");
      expect(sent.length).toBe(before[i]);
      expect(sent.filter((m) => m.kind === "reconnect")).toEqual([]);
    });
    guests.forEach(({ guest }) => guest.close());
  });
});

// --- the same with a fake RTCPeerConnection ------------------------------------------------------------

class FakeChannel {
  readyState = "connecting";
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = "closed";
    this.onclose?.();
  }
  open(): void {
    this.readyState = "open";
    this.onopen?.();
  }
}

class FakePc {
  static instances: FakePc[] = [];
  connectionState = "new";
  closed = false;
  onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: { channel: FakeChannel }) => void) | null = null;
  constructor() {
    FakePc.instances.push(this);
  }
  createDataChannel(): FakeChannel {
    return new FakeChannel();
  }
  async createOffer() {
    return { type: "offer", sdp: "o" };
  }
  async createAnswer() {
    return { type: "answer", sdp: "a" };
  }
  async setLocalDescription(): Promise<void> {}
  async setRemoteDescription(): Promise<void> {}
  async addIceCandidate(): Promise<void> {}
  close(): void {
    this.closed = true;
  }
  setState(s: string): void {
    this.connectionState = s;
    this.onconnectionstatechange?.();
  }
}

describe("8c: the same with a fake RTCPeerConnection", () => {
  it("the channel closes after the bye, as in Chrome: still no reconnect", async () => {
    FakePc.instances = [];
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = FakePc;
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const raw = new RawHost(hub, inv, "fake");
    const g = guestLog();
    const sent: P2pSignalMessage[] = [];
    const inner2 = hub.createAdapter("g1");
    const guest = joinWithRules(
      {
        invite: inv,
        displayName: "g",
        signalling: {
          sendSignal: (m) => {
            sent.push(m);
            return inner2.sendSignal(m);
          },
          onSignal: inner2.onSignal.bind(inner2),
        },
        peerId: "g1",
        transportKind: "webrtc",
        onEvent: g.events,
      },
      createChessRules(),
    );
    await settle(50);
    raw.reply("join-ok", { hostPeerId: "host-1" });
    raw.reply("offer", { attemptId: 1, type: "offer", sdp: "o" });
    await settle(50);
    const pc = FakePc.instances.at(-1)!;
    const channel = new FakeChannel();
    pc.ondatachannel?.({ channel });
    channel.open();
    await settle(10);
    expect(JSON.parse(channel.sent[0]!).type).toBe("hello");

    const env = (type: string, seq: number, payload?: unknown) =>
      JSON.stringify({
        type,
        sessionId: inv.sessionId,
        seq,
        gameId: inv.packId,
        fromPeerId: "host-1",
        ...(payload === undefined ? {} : { payload }),
      });
    channel.onmessage?.({
      data: env("welcome", 1, {
        players: [{ peerId: "host-1", displayName: "Host" }],
        seat: 1,
        state: { fen: "", moves: [] },
        rejoinToken: RAW_HOST_TOKEN,
        v: 2,
      }),
    });
    await settle(10);
    expect(guest.status).toBe("connected");
    const signals = sent.length;
    const sentOnChannel = channel.sent.length;

    // The host leaves. In Chrome the data channel and the connection then close.
    channel.onmessage?.({ data: env("bye", 2) });
    channel.close();
    pc.setState("disconnected");
    pc.setState("failed");
    pc.setState("closed");
    await settle(100);

    expect(guest.status).toBe("paused");
    expect(g.log.slice(-3)).toEqual(AFTER_BYE);
    const logLength = g.log.length;
    expect(pc.closed).toBe(true);

    await settle(130_000);
    expect(g.log.length).toBe(logLength);
    expect(guest.status).toBe("paused");
    expect(sent.length).toBe(signals); // not one reconnect signal
    expect(sent.filter((m) => m.kind === "reconnect")).toEqual([]);
    expect(channel.sent.length).toBe(sentOnChannel); // no ping either
    expect(FakePc.instances).toHaveLength(1); // no new connection
    expect(() => guest.close()).not.toThrow();
    expect(guest.status).toBe("closed");
  });
});

// --- 8c-2: the memory transport tells the other side ---------------------------------------------------------

describe("8c: a vanished guest's channel closes, so the host holds the seat at once", () => {
  it("no bye, but the channel closed: reconnecting on the host without waiting for pings", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "v1");
    const guest = makeGuest(hub, "v1", host.createInvite(), "g1");
    await settle(500);
    (guest as unknown as { closed: boolean; teardown(): void }).closed = true;
    (guest as unknown as { teardown(): void }).teardown(); // the app is killed: no bye
    await settle(10);
    expect(host.status).toBe("reconnecting");
    host.close();
  });
});
