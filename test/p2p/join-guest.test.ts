import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  createTransport,
  decodeEnvelope,
  encodeEnvelope,
  resetMemoryTransports,
  type P2pInvite,
  type P2pSession,
  type P2pSessionEvents,
  type P2pSignalKind,
  type P2pSignalMessage,
  type P2pTransport,
} from "../../src/p2p/index.js";
import { createChessRules } from "../../src/p2p/rules-chess.js";
import { joinWithRules } from "../../src/p2p/session.js";
import { asTestSession } from "../../src/p2p/index.js";
import { makeGuest, makeHost, rid, settle } from "./helpers.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  resetMemoryTransports();
});

// --- helpers -----------------------------------------------------------------------

function makeInvite(over: Partial<P2pInvite> = {}): P2pInvite {
  return {
    packId: "Games/Chess.pkc",
    game: "chess",
    mode: "duel",
    maxPlayers: 2,
    hostPeerId: "host-1",
    sessionId: "sess-1",
    ticket: "tkt-1",
    fingerprint: "fp",
    expiresAt: Date.now() + 10 * 60_000,
    v: 2,
    ...over,
  };
}

/** Everything the app would see, in order. */
function eventLog() {
  const log: string[] = [];
  const statusAtError: string[] = [];
  let lastStatus = "?";
  const events: P2pSessionEvents = {
    onStatus: (s) => {
      lastStatus = s;
      log.push(`status:${s}`);
    },
    onError: (e) => {
      log.push(`error:${(e as P2pError).kind}`);
      statusAtError.push(lastStatus); // the last status the app was told
    },
    onPeerLeft: () => log.push("peerLeft"),
    onSignallingNeeded: (n) => log.push(`hint:${n}`),
    onSync: () => log.push("sync"),
  };
  return {
    log,
    events,
    statusAtError,
    bind: (_s: P2pSession) => {},
    hints: () => log.filter((l) => l.startsWith("hint:")),
  };
}

/** The host side, by hand. It records what it receives and answers only when told. */
class RawHost {
  sig;
  received: P2pSignalMessage[] = [];
  messages: string[] = [];
  t: P2pTransport | null = null;
  constructor(
    hub: MemorySignallingHub,
    readonly inv: P2pInvite,
    readonly hubId: string,
  ) {
    this.sig = hub.createAdapter(inv.hostPeerId);
    this.sig.onSignal((m) => this.received.push(m));
  }
  joins(): P2pSignalMessage[] {
    // The guest's transport also sends ready probes, which have no ticket.
    return this.received.filter(
      (m) => m.kind === "join-request" && Boolean((m.body as { ticket?: string }).ticket),
    );
  }
  get guestId(): string {
    return this.joins().at(-1)!.fromPeerId;
  }
  get requestId(): string {
    return (this.joins().at(-1)!.body as { requestId: string }).requestId;
  }
  /** Reply to the guest. `requestId`: undefined = the guest's own, null = none. */
  reply(
    kind: P2pSignalKind,
    extra: Record<string, unknown> = {},
    requestId?: string | null,
    over: { fromPeerId?: string; sessionId?: string } = {},
  ): void | Promise<void> {
    const id = requestId === undefined ? this.requestId : requestId;
    return this.sig.sendSignal({
      kind,
      sessionId: over.sessionId ?? this.inv.sessionId,
      fromPeerId: over.fromPeerId ?? this.inv.hostPeerId,
      toPeerId: this.guestId,
      body: { ...extra, ...(id ? { requestId: id } : {}) },
    });
  }
  /** Open the data channel, as a real host does after join-ok. */
  connect(): void {
    this.t = createTransport({
      localPeerId: this.inv.hostPeerId,
      sessionId: this.inv.sessionId,
      signalling: this.sig,
      kind: "memory",
      memoryHubId: this.hubId,
    });
    this.t.onMessage((m) => this.messages.push(m));
    void this.t
      .connectAsHost(this.guestId, { attemptId: 1, requestId: this.requestId })
      .catch(() => undefined);
  }
  welcome(): void {
    this.t!.send(
      encodeEnvelope({
        type: "welcome",
        sessionId: this.inv.sessionId,
        seq: 1,
        gameId: this.inv.packId,
        fromPeerId: this.inv.hostPeerId,
        payload: {
          players: [{ peerId: this.inv.hostPeerId, displayName: "Host" }],
          seat: 1,
          state: { fen: "", moves: [] },
          v: 2,
        },
      }),
    );
  }
}

function guestWith(
  hub: MemorySignallingHub,
  hubId: string,
  invite: P2pInvite,
  log: ReturnType<typeof eventLog>,
  id = "g1",
): P2pSession {
  const g = makeGuest(hub, hubId, invite, id, log.events);
  log.bind(g);
  return g;
}

type Internals = { guestTransport: P2pTransport | null };
const transportOf = (g: P2pSession) => (asTestSession(g) as unknown as Internals).guestTransport;

// --- bug 1 ----------------------------------------------------------------------------

describe("bug 1: the specific reason arrives last", () => {
  it("a refused guest ends with the reason, after the status", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "b1");
    const log = eventLog();
    const g = guestWith(hub, "b1", inv, log);
    await settle(10);
    host.reply("join-reject", { reason: "session-full" });
    expect(log.log.at(-1)).toBe("error:session-full");
    expect(log.log.indexOf("status:error")).toBeGreaterThan(-1);
    expect(log.log.indexOf("status:error")).toBeLessThan(log.log.indexOf("error:session-full"));
    expect(log.statusAtError).toEqual(["error"]);
    expect(g.status).toBe("error");
  });

  it("with a real host: the guest that lost the race ends with session-full", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "b1r");
    const invite = host.createInvite();
    const log1 = eventLog();
    const log2 = eventLog();
    const g1 = guestWith(hub, "b1r", invite, log1, "g1");
    const g2 = guestWith(hub, "b1r", invite, log2, "g2");
    await settle(800);
    expect(g1.status).toBe("connected");
    expect(log1.log.some((l) => l.startsWith("error:"))).toBe(false);
    expect(log2.log.at(-1)).toBe("error:session-full");
    expect(log2.statusAtError).toEqual(["error"]);
    expect(g2.status).toBe("error");
    host.close();
    g1.close();
  });
});

describe("join-reject reasons map to error kinds", () => {
  it.each([
    ["session-full", "session-full"],
    ["game-started", "game-started"],
    ["invite-expired", "invite-expired"],
    ["version-mismatch", "version-mismatch"],
    ["host-unavailable", "host-unavailable"],
    ["direct-connect-failed", "direct-connect-failed"],
    ["invite-rejected", "invite-rejected"],
    ["something-new", "invite-rejected"],
    [42, "invite-rejected"],
    [undefined, "invite-rejected"],
  ])("reason %j gives %s", async (reason, kind) => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "map");
    const log = eventLog();
    guestWith(hub, "map", inv, log);
    await settle(10);
    host.reply("join-reject", { reason });
    expect(log.log.at(-1)).toBe(`error:${kind}`);
  });

  it("never copies the host's text into the error message", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "msg");
    const messages: string[] = [];
    makeGuest(hub, "msg", inv, "g1", { onError: (e) => messages.push(e.message) });
    await settle(10);
    host.reply("join-reject", { reason: "SECRET-TOKEN-abc" });
    expect(messages).toHaveLength(1);
    expect(messages[0]).not.toContain("SECRET");
  });
});

// --- bug 4 and L2 ---------------------------------------------------------------------------

describe("bug 4: the guest does not wait forever", () => {
  it("fails with host-unavailable after 45 s, status first, transport closed", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    new RawHost(hub, inv, "b4");
    const log = eventLog();
    const g = guestWith(hub, "b4", inv, log);
    const transport = transportOf(g)!;
    await settle(44_999);
    expect(log.log.some((l) => l.startsWith("error:"))).toBe(false);
    expect(g.status).toBe("connecting");
    await settle(1);
    expect(log.log.at(-1)).toBe("error:host-unavailable");
    expect(log.statusAtError).toEqual(["error"]);
    expect(transport.state).toBe("closed");
    expect(transportOf(g)).toBeNull();
  });

  it("the limit follows the guestWaitMs setting", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    new RawHost(hub, inv, "b4b");
    const log = eventLog();
    const g = joinWithRules(
      {
        invite: inv,
        displayName: "g",
        signalling: hub.createAdapter("g1"),
        peerId: "g1",
        transportKind: "memory",
        memoryHubId: "b4b",
        onEvent: log.events,
      },
      createChessRules(),
      { guestWaitMs: 2_000 },
    );
    log.bind(g);
    await settle(1_999);
    expect(g.status).toBe("connecting");
    await settle(1);
    expect(log.log.at(-1)).toBe("error:host-unavailable");
  });

  it("an answer stops the 45 s timer; the welcome limit takes over", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "b4c");
    const log = eventLog();
    guestWith(hub, "b4c", inv, log);
    await settle(10_000);
    host.reply("join-ok", { hostPeerId: "host-1" });
    await settle(34_000); // 44 s in total: past the old 45 s mark would be at 45 s
    expect(log.log.some((l) => l.startsWith("error:"))).toBe(true);
    expect(log.log.at(-1)).toBe("error:direct-connect-failed");
  });
});

describe("L2: queued guests wait at most 60 s in total", () => {
  async function queuedGuest(hubId: string) {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, hubId);
    const log = eventLog();
    const g = guestWith(hub, hubId, inv, log);
    await settle(10);
    return { hub, inv, host, log, g };
  }

  it("join-queued from the host extends the wait to 60 s from the first request", async () => {
    const { host, log } = await queuedGuest("l2a");
    await settle(9_990); // t = 10 s
    host.reply("join-queued");
    await settle(49_999); // t = 59.999 s
    expect(log.log.some((l) => l.startsWith("error:"))).toBe(false);
    await settle(1); // t = 60 s
    expect(log.log.at(-1)).toBe("error:host-unavailable");
  });

  it("a repeated join-queued does not extend it further", async () => {
    const { host, log } = await queuedGuest("l2b");
    await settle(9_990);
    host.reply("join-queued");
    await settle(30_000); // t = 40 s
    host.reply("join-queued");
    await settle(19_000); // t = 59 s
    host.reply("join-queued");
    await settle(999); // t = 59.999 s
    expect(log.log.some((l) => l.startsWith("error:"))).toBe(false);
    await settle(1);
    expect(log.log.at(-1)).toBe("error:host-unavailable");
  });

  it("join-queued from a stranger is ignored", async () => {
    const { host, log } = await queuedGuest("l2c");
    host.reply("join-queued", {}, undefined, { fromPeerId: "stranger" });
    await settle(44_990);
    expect(log.log.at(-1)).toBe("error:host-unavailable");
  });

  it("join-queued for another request is ignored", async () => {
    const { host, log } = await queuedGuest("l2d");
    host.reply("join-queued", {}, rid(999));
    host.reply("join-queued", {}, null);
    await settle(44_990);
    expect(log.log.at(-1)).toBe("error:host-unavailable");
  });

  it("join-queued after join-ok is ignored", async () => {
    const { host, log } = await queuedGuest("l2e");
    host.reply("join-ok", { hostPeerId: "host-1" });
    host.reply("join-queued");
    await settle(30_100);
    expect(log.log.at(-1)).toBe("error:direct-connect-failed"); // the welcome limit, not host-unavailable
  });
});

// --- 2a guest side ----------------------------------------------------------------------------------

describe("2a: replies that are not for this request are ignored", () => {
  async function waiting(hubId: string) {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, hubId);
    const log = eventLog();
    const g = guestWith(hub, hubId, inv, log);
    await settle(10);
    return { host, log, g };
  }

  it("a join-reject for another request id changes nothing", async () => {
    const { host, log, g } = await waiting("a1");
    const before = log.log.length;
    host.reply("join-reject", { reason: "session-full" }, rid(777));
    expect(log.log.length).toBe(before);
    expect(g.status).toBe("connecting");
    await settle(45_000);
    expect(log.log.at(-1)).toBe("error:host-unavailable"); // the 45 s timer was untouched
  });

  it("a reply with no request id is ignored", async () => {
    const { host, log, g } = await waiting("a2");
    const before = log.log.length;
    host.reply("join-reject", { reason: "session-full" }, null);
    host.reply("join-ok", {}, null);
    expect(log.log.length).toBe(before);
    expect(g.status).toBe("connecting");
  });

  it("a join-ok for another request does not start the welcome timer", async () => {
    const { host, log } = await waiting("a3");
    host.reply("join-ok", {}, rid(777));
    await settle(31_000);
    expect(log.log.some((l) => l.startsWith("error:"))).toBe(false);
    await settle(14_000);
    expect(log.log.at(-1)).toBe("error:host-unavailable");
  });

  it("replies from another peer or another session are ignored", async () => {
    const { host, log, g } = await waiting("a4");
    const before = log.log.length;
    host.reply("join-reject", { reason: "session-full" }, undefined, { fromPeerId: "stranger" });
    host.reply("join-reject", { reason: "session-full" }, undefined, { sessionId: "other" });
    expect(log.log.length).toBe(before);
    expect(g.status).toBe("connecting");
  });
});

// --- RV-A4 first join, RV-H2 -----------------------------------------------------------------------------

describe("RV-A4: hello first, connected only on welcome", () => {
  it("sends hello as the first and only message, and connects on the welcome", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "a4h");
    const log = eventLog();
    const g = guestWith(hub, "a4h", inv, log);
    await settle(10);
    host.reply("join-ok", { hostPeerId: "host-1" });
    host.connect();
    await settle(500);

    expect(host.messages).toHaveLength(1);
    const hello = decodeEnvelope(host.messages[0]!);
    expect(hello.type).toBe("hello");
    expect(hello.fromPeerId).toBe("g1");
    expect(hello.payload).toEqual({ displayName: "g1" });
    expect(g.status).toBe("connecting"); // the channel is open, the seat is not confirmed

    host.welcome();
    await settle(50);
    expect(g.status).toBe("connected");
    expect(log.log).toContain("sync");
    expect(log.log.indexOf("sync")).toBeLessThan(log.log.indexOf("status:connected"));
    g.close();
  });

  it("does not ask for a sync by itself: the welcome carries the state", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "a4i");
    const log = eventLog();
    const g = guestWith(hub, "a4i", inv, log);
    await settle(10);
    host.reply("join-ok", { hostPeerId: "host-1" });
    host.connect();
    await settle(300);
    host.welcome();
    await settle(300);
    const types = host.messages.map((m) => decodeEnvelope(m).type);
    expect(types).toEqual(["hello"]);
    g.close();
  });

  it("starts the ping loop once, at the welcome", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "a4j");
    const log = eventLog();
    const g = guestWith(hub, "a4j", inv, log);
    await settle(10);
    host.reply("join-ok", { hostPeerId: "host-1" });
    host.connect();
    await settle(300);
    await settle(20_000);
    expect(host.messages.map((m) => decodeEnvelope(m).type)).toEqual(["hello"]); // no ping before welcome
    host.welcome();
    await settle(15_100);
    const types = host.messages.map((m) => decodeEnvelope(m).type);
    expect(types.filter((t) => t === "ping")).toHaveLength(1);
    g.close();
  });
});

describe("RV-H2: a welcome that never arrives fails the join at 30 s", () => {
  it("fails with direct-connect-failed 30 s after join-ok, status first, transport closed", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "h2");
    const log = eventLog();
    const g = guestWith(hub, "h2", inv, log);
    const transport = transportOf(g)!;
    await settle(10);
    host.reply("join-ok", { hostPeerId: "host-1" });
    host.connect();
    await settle(29_900);
    expect(g.status).toBe("connecting");
    expect(log.log.some((l) => l.startsWith("error:"))).toBe(false);
    await settle(200);
    expect(log.log.at(-1)).toBe("error:direct-connect-failed");
    expect(log.statusAtError).toEqual(["error"]);
    expect(transport.state).toBe("closed");
  });

  it("a welcome in time clears the limit", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "h2b");
    const log = eventLog();
    const g = guestWith(hub, "h2b", inv, log);
    await settle(10);
    host.reply("join-ok", { hostPeerId: "host-1" });
    host.connect();
    await settle(29_000);
    host.welcome();
    await settle(120_000);
    expect(g.status).toBe("connected");
    expect(log.log.some((l) => l.startsWith("error:"))).toBe(false);
    g.close();
  });

  it("the limit follows the joinWelcomeMs setting", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "h2c");
    const log = eventLog();
    const g = joinWithRules(
      {
        invite: inv,
        displayName: "g",
        signalling: hub.createAdapter("g1"),
        peerId: "g1",
        transportKind: "memory",
        memoryHubId: "h2c",
        onEvent: log.events,
      },
      createChessRules(),
      { joinWelcomeMs: 1_000 },
    );
    log.bind(g);
    await settle(10);
    host.reply("join-ok", { hostPeerId: "host-1" });
    await settle(1_000);
    expect(log.log.at(-1)).toBe("error:direct-connect-failed");
  });
});

describe("RV-C1: once seated, join replies are ignored", () => {
  it("a late join-reject, join-ok or join-queued changes nothing", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "c1");
    const log = eventLog();
    const g = guestWith(hub, "c1", inv, log);
    await settle(10);
    const mine = host.requestId;
    host.reply("join-ok", { hostPeerId: "host-1" });
    host.connect();
    await settle(300);
    host.welcome();
    await settle(50);
    expect(g.status).toBe("connected");
    const before = log.log.length;
    host.reply("join-reject", { reason: "session-full" }, rid(12345)); // an old request
    host.reply("join-reject", { reason: "session-full" }, mine); // even the current one
    host.reply("join-queued", {}, mine);
    host.reply("join-ok", { hostPeerId: "host-1" }, mine);
    await settle(60_000);
    expect(log.log.length).toBe(before);
    expect(g.status).toBe("connected");
    g.close();
  });
});

// --- RV-D2 ------------------------------------------------------------------------------------------------------

describe("RV-D2: the signalling hint on the guest", () => {
  it("is true at the start and false once seated", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "d2");
    const log = eventLog();
    const g = guestWith(hub, "d2", inv, log);
    expect(log.log.slice(0, 2)).toEqual(["status:connecting", "hint:true"]);
    await settle(10);
    host.reply("join-ok", { hostPeerId: "host-1" });
    host.connect();
    await settle(300);
    expect(log.hints()).toEqual(["hint:true"]);
    host.welcome();
    await settle(50);
    expect(log.hints()).toEqual(["hint:true", "hint:false"]);
    expect(log.log.indexOf("status:connected")).toBeLessThan(log.log.indexOf("hint:false"));
    g.close();
    expect(log.hints()).toEqual(["hint:true", "hint:false"]); // no repeat
  });

  it("on failure: status error, hint false, then the error", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "d2b");
    const log = eventLog();
    guestWith(hub, "d2b", inv, log);
    await settle(10);
    host.reply("join-reject", { reason: "session-full" });
    const i = (s: string) => log.log.indexOf(s);
    expect(i("status:error")).toBeLessThan(i("hint:false"));
    expect(i("hint:false")).toBeLessThan(i("error:session-full"));
    expect(log.hints()).toEqual(["hint:true", "hint:false"]);
  });

  it("closing a waiting guest sets the hint to false once", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    new RawHost(hub, inv, "d2c");
    const log = eventLog();
    const g = guestWith(hub, "d2c", inv, log);
    g.close();
    expect(log.hints()).toEqual(["hint:true", "hint:false"]);
    expect(log.log.at(-1)).toBe("hint:false");
    expect(log.log).toContain("status:closed");
  });

  it("a guest that closes itself does not report that the other player left", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "d2d");
    const log = eventLog();
    const g = guestWith(hub, "d2d", inv, log);
    await settle(10);
    host.reply("join-ok", { hostPeerId: "host-1" });
    host.connect();
    await settle(300);
    host.welcome();
    await settle(50);
    g.close();
    await settle(100);
    expect(log.log).not.toContain("peerLeft");
    expect(log.log.at(-1)).not.toBe("status:paused");
    expect(g.status).toBe("closed");
  });
});

// --- version from the invite --------------------------------------------------------------------------------------

describe("R7.2: a new guest refuses an old chess host", () => {
  it.each([
    ["no v", undefined],
    ["v: 1", 1],
  ])("a chess invite with %s fails with version-mismatch and sends nothing", async (_n, v) => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite({ v });
    const host = new RawHost(hub, inv, "r72");
    const log = eventLog();
    const g = guestWith(hub, "r72", inv, log);
    await settle(100);
    expect(log.log.at(-1)).toBe("error:version-mismatch");
    expect(log.statusAtError).toEqual(["error"]);
    expect(host.joins()).toHaveLength(0);
    expect(transportOf(g)).toBeNull(); // the armed transport was closed and dropped
    await settle(60_000);
    expect(log.log.filter((l) => l.startsWith("error:"))).toHaveLength(1);
  });

  it("a cards invite without v is not refused", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite({ game: "cards", packId: "Games/Cards.pkc", v: undefined });
    const host = new RawHost(hub, inv, "r72c");
    const log = eventLog();
    guestWith(hub, "r72c", inv, log);
    await settle(100);
    expect(host.joins()).toHaveLength(1);
    expect(log.log.some((l) => l.startsWith("error:"))).toBe(false);
  });

  it("an expired invite fails with invite-expired and sends nothing", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite({ expiresAt: Date.now() - 1 });
    const host = new RawHost(hub, inv, "r72e");
    const log = eventLog();
    guestWith(hub, "r72e", inv, log);
    await settle(10);
    expect(log.log.at(-1)).toBe("error:invite-expired");
    expect(log.statusAtError).toEqual(["error"]);
    expect(host.joins()).toHaveLength(0);
  });
});

// --- G ------------------------------------------------------------------------------------------------------------------

class RecordingPc {
  static instances: RecordingPc[] = [];
  closed = false;
  connectionState = "new";
  onicecandidate = null;
  onconnectionstatechange = null;
  ondatachannel = null;
  constructor() {
    RecordingPc.instances.push(this);
  }
  createDataChannel() {
    return { readyState: "connecting", send() {}, close() {}, onopen: null, onclose: null, onerror: null, onmessage: null };
  }
  async createOffer() {
    return { type: "offer", sdp: "o" };
  }
  async createAnswer() {
    return { type: "answer", sdp: "a" };
  }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  async addIceCandidate() {}
  close() {
    this.closed = true;
  }
}

describe("G: a guest that fails closes its peer connection", () => {
  beforeEach(() => {
    RecordingPc.instances = [];
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = RecordingPc;
  });

  function webrtcGuest(hub: MemorySignallingHub, inv: P2pInvite, log: ReturnType<typeof eventLog>) {
    const pcClosedAtError: boolean[] = [];
    const g = joinWithRules(
      {
        invite: inv,
        displayName: "g",
        signalling: hub.createAdapter("g1"),
        peerId: "g1",
        transportKind: "webrtc",
        onEvent: {
          ...log.events,
          onError: (e) => {
            log.events.onError?.(e);
            pcClosedAtError.push(RecordingPc.instances.every((p) => p.closed));
          },
        },
      },
      createChessRules(),
    );
    log.bind(g);
    return { g, pcClosedAtError };
  }

  it.each(["session-full", "invite-expired", "version-mismatch", "invite-rejected", "game-started"])(
    "join-reject %s closes the peer connection before onError",
    async (reason) => {
      const hub = new MemorySignallingHub();
      const inv = makeInvite();
      const host = new RawHost(hub, inv, "g");
      const log = eventLog();
      const { pcClosedAtError } = webrtcGuest(hub, inv, log);
      await settle(100);
      expect(RecordingPc.instances).toHaveLength(1);
      expect(RecordingPc.instances[0]!.closed).toBe(false);
      host.reply("join-reject", { reason });
      expect(RecordingPc.instances[0]!.closed).toBe(true);
      expect(pcClosedAtError).toEqual([true]);
      expect(log.statusAtError).toEqual(["error"]);
      expect(log.log).not.toContain("peerLeft");
      expect(log.log.at(-1)).toBe(`error:${reason}`);
    },
  );

  it("the 45 s timeout closes it too", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    new RawHost(hub, inv, "g2");
    const log = eventLog();
    const { pcClosedAtError } = webrtcGuest(hub, inv, log);
    await settle(45_000);
    expect(log.log.at(-1)).toBe("error:host-unavailable");
    expect(RecordingPc.instances).toHaveLength(1);
    expect(RecordingPc.instances[0]!.closed).toBe(true);
    expect(pcClosedAtError).toEqual([true]);
    expect(log.log).not.toContain("peerLeft");
  });

  it("an old chess invite leaves no peer connection open", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite({ v: undefined });
    new RawHost(hub, inv, "g3");
    const log = eventLog();
    const { pcClosedAtError } = webrtcGuest(hub, inv, log);
    await settle(100);
    expect(log.log.at(-1)).toBe("error:version-mismatch");
    expect(RecordingPc.instances.every((p) => p.closed)).toBe(true);
    expect(pcClosedAtError).toEqual([true]);
  });

  it("an expired invite leaves no peer connection open", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite({ expiresAt: Date.now() - 1 });
    new RawHost(hub, inv, "g4");
    const log = eventLog();
    webrtcGuest(hub, inv, log);
    await settle(100);
    expect(log.log.at(-1)).toBe("error:invite-expired");
    expect(RecordingPc.instances.every((p) => p.closed)).toBe(true);
  });

  it("after a failure the guest ignores later signals and makes no new connection", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "g5");
    const log = eventLog();
    webrtcGuest(hub, inv, log);
    await settle(100);
    host.reply("join-reject", { reason: "session-full" });
    const errorsBefore = log.log.filter((l) => l.startsWith("error:")).length;
    host.reply("join-ok", { hostPeerId: "host-1" });
    await settle(60_000);
    expect(RecordingPc.instances).toHaveLength(1);
    expect(log.log.filter((l) => l.startsWith("error:")).length).toBe(errorsBefore);
  });

  it("memory transport: the guest transport is closed after a failure", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const host = new RawHost(hub, inv, "g6");
    const log = eventLog();
    delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    const g = guestWith(hub, "g6", inv, log);
    const transport = transportOf(g)!;
    await settle(10);
    host.reply("join-reject", { reason: "session-full" });
    expect(transport.state).toBe("closed");
  });
});
