import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  createTransport,
  resetMemoryTransports,
  type P2pSignalMessage,
  type P2pSignalling,
  type P2pTransport,
  type P2pTransportState,
} from "../../src/p2p/index.js";

// --- Fakes ---------------------------------------------------------------------

class FakeChannel {
  readyState = "connecting";
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = "closed";
    this.onclose?.();
  }
  open(): void {
    this.readyState = "open";
    this.onopen?.();
  }
}

/** Like a real RTCPeerConnection: addIceCandidate fails before a remote description. */
class FakePc {
  static instances: FakePc[] = [];
  config: { iceServers?: unknown; iceTransportPolicy?: unknown };
  connectionState = "new";
  channels: FakeChannel[] = [];
  calls: string[] = [];
  added: unknown[] = [];
  remoteDesc: unknown = null;
  closed = false;
  onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: { channel: FakeChannel }) => void) | null = null;
  constructor(config: { iceServers?: unknown; iceTransportPolicy?: unknown }) {
    this.config = config;
    FakePc.instances.push(this);
  }
  createDataChannel(): FakeChannel {
    const c = new FakeChannel();
    this.channels.push(c);
    return c;
  }
  async createOffer() {
    return { type: "offer", sdp: `offer-${FakePc.instances.indexOf(this)}` };
  }
  async createAnswer() {
    return { type: "answer", sdp: `answer-${FakePc.instances.indexOf(this)}` };
  }
  async setLocalDescription(): Promise<void> {
    this.calls.push("setLocal");
  }
  async setRemoteDescription(d: unknown): Promise<void> {
    this.calls.push("setRemote");
    this.remoteDesc = d;
  }
  async addIceCandidate(c: unknown): Promise<void> {
    if (!this.remoteDesc) throw new Error("InvalidStateError: no remote description");
    this.calls.push("addIce");
    this.added.push(c);
  }
  close(): void {
    this.closed = true;
    this.calls.push("close");
  }
  setState(s: string): void {
    this.connectionState = s;
    this.onconnectionstatechange?.();
  }
  emitCandidate(c: unknown): void {
    this.onicecandidate?.({ candidate: c });
  }
}

class ManualSignalling implements P2pSignalling {
  sent: P2pSignalMessage[] = [];
  handlers = new Set<(m: P2pSignalMessage) => void>();
  constructor(private remote: string) {}
  sendSignal(m: P2pSignalMessage): void {
    this.sent.push(m);
  }
  onSignal(h: (m: P2pSignalMessage) => void): () => void {
    this.handlers.add(h);
    return () => this.handlers.delete(h);
  }
  emit(m: { kind: P2pSignalMessage["kind"]; body: unknown; fromPeerId?: string }): void {
    for (const h of [...this.handlers]) {
      h({ sessionId: "s", fromPeerId: this.remote, ...m });
    }
  }
  of(kind: P2pSignalMessage["kind"]): P2pSignalMessage[] {
    return this.sent.filter((m) => m.kind === kind);
  }
}

const RID = "0123456789abcdef";
const RID2 = "fedcba9876543210";

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
}

function states(t: P2pTransport): P2pTransportState[] {
  const seen: P2pTransportState[] = [];
  t.onState((s) => seen.push(s));
  return seen;
}

function make(
  local: string,
  sig: ManualSignalling,
  extra: Record<string, unknown> = {},
): P2pTransport {
  return createTransport({
    localPeerId: local,
    sessionId: "s",
    signalling: sig,
    kind: "webrtc",
    ...extra,
  });
}

async function connectHost(
  t: P2pTransport,
  sig: ManualSignalling,
  attemptId = 10,
  requestId?: string,
): Promise<FakePc> {
  const p = t.connectAsHost("g", { attemptId, requestId });
  await flush();
  const pc = FakePc.instances.at(-1)!;
  sig.emit({ kind: "answer", body: { attemptId, type: "answer", sdp: "a" } });
  await flush();
  pc.channels[0]!.open();
  await p;
  return pc;
}

async function armAndOffer(
  t: P2pTransport,
  sig: ManualSignalling,
  attemptId: number,
  requestId: string | undefined = RID,
): Promise<FakePc> {
  t.armGuest("h", { requestId });
  await flush();
  sig.emit({
    kind: "offer",
    body: { attemptId, requestId, type: "offer", sdp: `o-${attemptId}` },
  });
  await flush();
  return FakePc.instances.at(-1)!;
}

function openGuestChannel(pc: FakePc): FakeChannel {
  const ch = new FakeChannel();
  pc.ondatachannel?.({ channel: ch });
  ch.open();
  return ch;
}

beforeEach(() => {
  FakePc.instances = [];
  vi.useFakeTimers();
  (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = FakePc;
});

afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  resetMemoryTransports();
});

// --- Bug 5: disconnected is not final --------------------------------------------

describe("bug 5: disconnected is temporary, failed is a drop at once", () => {
  it("disconnected then recovered within 30 s stays connected", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const seen = states(t);
    const pc = await connectHost(t, sig);
    pc.setState("disconnected");
    expect(t.state).toBe("disconnected");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(t.state).toBe("disconnected");
    pc.setState("connected");
    expect(t.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.state).toBe("connected");
    expect(seen).not.toContain("closed");
  });

  it("disconnected for 30 s closes the link", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const pc = await connectHost(t, sig);
    pc.setState("disconnected");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(t.state).toBe("disconnected");
    await vi.advanceTimersByTimeAsync(1);
    expect(t.state).toBe("closed");
  });

  it("the grace period follows the disconnectGraceMs option", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig, { disconnectGraceMs: 2_000 });
    const pc = await connectHost(t, sig);
    pc.setState("disconnected");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.state).toBe("closed");
  });

  it("failed while connected is a drop at once", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const pc = await connectHost(t, sig);
    pc.setState("failed");
    expect(t.state).toBe("failed");
  });

  it("failed while disconnected is a drop at once", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const pc = await connectHost(t, sig);
    pc.setState("disconnected");
    pc.setState("failed");
    expect(t.state).toBe("failed");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.state).toBe("failed");
  });

  it("the data channel closing closes the link", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const pc = await connectHost(t, sig);
    pc.channels[0]!.close();
    expect(t.state).toBe("closed");
  });

  it("failed while still connecting is failed, as before", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const p = t.connectAsHost("g", { attemptId: 10 }).catch((e: unknown) => e);
    await flush();
    FakePc.instances.at(-1)!.setState("failed");
    const err = await p;
    expect(t.state).toBe("failed");
    expect(err).toBeInstanceOf(P2pError);
  });
});

// --- Bug 6: ICE queue, per attempt -------------------------------------------------

describe("bug 6: ICE candidates are queued until the remote description is set", () => {
  it("guest: a candidate that arrives before the offer is applied after it", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    t.armGuest("h", { requestId: RID });
    await flush();
    sig.emit({ kind: "ice", body: { attemptId: 20, candidate: { candidate: "c1" } } });
    sig.emit({
      kind: "offer",
      body: { attemptId: 20, requestId: RID, type: "offer", sdp: "o" },
    });
    await flush();
    const pc = FakePc.instances.at(-1)!;
    expect(pc.added).toEqual([{ candidate: "c1" }]);
    expect(pc.calls.indexOf("setRemote")).toBeLessThan(pc.calls.indexOf("addIce"));
  });

  it("host: a candidate that arrives before the answer is applied after it", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const p = t.connectAsHost("g", { attemptId: 10 }).catch(() => undefined);
    await flush();
    const pc = FakePc.instances.at(-1)!;
    sig.emit({ kind: "ice", body: { attemptId: 10, candidate: { candidate: "c1" } } });
    sig.emit({ kind: "answer", body: { attemptId: 10, type: "answer", sdp: "a" } });
    await flush();
    expect(pc.added).toEqual([{ candidate: "c1" }]);
    t.close();
    await p;
  });

  it("candidates after the remote description are applied in order", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    const pc = await armAndOffer(t, sig, 20);
    sig.emit({ kind: "ice", body: { attemptId: 20, candidate: { candidate: "c1" } } });
    sig.emit({ kind: "ice", body: { attemptId: 20, candidate: { candidate: "c2" } } });
    await flush();
    expect(pc.added).toEqual([{ candidate: "c1" }, { candidate: "c2" }]);
  });

  it("guest: a candidate from an older attempt is dropped", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    const pc = await armAndOffer(t, sig, 20);
    sig.emit({ kind: "ice", body: { attemptId: 19, candidate: { candidate: "old" } } });
    sig.emit({ kind: "ice", body: { attemptId: 20, candidate: { candidate: "now" } } });
    await flush();
    expect(pc.added).toEqual([{ candidate: "now" }]);
  });

  it("host: a candidate for another attempt is dropped", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const pc = await connectHost(t, sig, 10);
    sig.emit({ kind: "ice", body: { attemptId: 9, candidate: { candidate: "old" } } });
    sig.emit({ kind: "ice", body: { attemptId: 11, candidate: { candidate: "new" } } });
    await flush();
    expect(pc.added).toEqual([]);
  });

  it("a queued candidate of a replaced attempt is never applied", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    t.armGuest("h", { requestId: RID });
    await flush();
    sig.emit({ kind: "offer", body: { attemptId: 20, requestId: RID, sdp: "o20" } });
    sig.emit({ kind: "ice", body: { attemptId: 20, candidate: { candidate: "c20" } } });
    sig.emit({ kind: "offer", body: { attemptId: 21, requestId: RID, sdp: "o21" } });
    sig.emit({ kind: "ice", body: { attemptId: 21, candidate: { candidate: "c21" } } });
    await flush();
    const all = FakePc.instances.flatMap((p) => p.added);
    expect(all).toEqual([{ candidate: "c21" }]);
  });

  it("guest: a candidate for a newer attempt waits for that offer", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    const pc1 = await armAndOffer(t, sig, 20);
    pc1.setState("failed");
    sig.emit({ kind: "ice", body: { attemptId: 21, candidate: { candidate: "c21" } } });
    await flush();
    expect(FakePc.instances.flatMap((p) => p.added)).toEqual([]);
    sig.emit({ kind: "offer", body: { attemptId: 21, requestId: RID, sdp: "o21" } });
    await flush();
    const pc2 = FakePc.instances.at(-1)!;
    expect(pc2).not.toBe(pc1);
    expect(pc2.added).toEqual([{ candidate: "c21" }]);
  });

  it("a malformed candidate is ignored", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    const pc = await armAndOffer(t, sig, 20);
    sig.emit({ kind: "ice", body: { attemptId: 20, candidate: "nope" } });
    sig.emit({ kind: "ice", body: { attemptId: 20 } });
    sig.emit({ kind: "ice", body: null });
    await flush();
    expect(pc.added).toEqual([]);
  });
});

// --- Attempt ids and request ids -----------------------------------------------------

describe("attempt IDs", () => {
  it("the host's offer carries attemptId and requestId; ICE and answer carry the attempt", async () => {
    const sigH = new ManualSignalling("g");
    const host = make("h", sigH);
    const p = host.connectAsHost("g", { attemptId: 77, requestId: RID }).catch(() => undefined);
    await flush();
    const offer = sigH.of("offer")[0]!;
    expect(offer.body).toMatchObject({ attemptId: 77, requestId: RID, type: "offer" });
    FakePc.instances.at(-1)!.emitCandidate({ candidate: "h1" });
    expect(sigH.of("ice")[0]!.body).toMatchObject({ attemptId: 77 });
    host.close();
    await p;

    const sigG = new ManualSignalling("h");
    const guest = make("g", sigG);
    const pc = await armAndOffer(guest, sigG, 88, RID);
    expect(sigG.of("answer")[0]!.body).toMatchObject({ attemptId: 88, type: "answer" });
    pc.emitCandidate({ candidate: "g1" });
    expect(sigG.of("ice")[0]!.body).toMatchObject({ attemptId: 88 });
  });

  it("host ignores an answer from another attempt", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const p = t.connectAsHost("g", { attemptId: 10 }).catch(() => undefined);
    await flush();
    const pc = FakePc.instances.at(-1)!;
    sig.emit({ kind: "answer", body: { attemptId: 9, sdp: "old" } });
    sig.emit({ kind: "answer", body: { attemptId: 11, sdp: "new" } });
    sig.emit({ kind: "answer", body: { sdp: "none" } });
    await flush();
    expect(pc.calls).not.toContain("setRemote");
    sig.emit({ kind: "answer", body: { attemptId: 10, sdp: "a" } });
    await flush();
    expect(pc.calls.filter((c) => c === "setRemote")).toHaveLength(1);
    t.close();
    await p;
  });

  it("host applies a repeated answer only once", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const p = t.connectAsHost("g", { attemptId: 10 }).catch(() => undefined);
    await flush();
    const pc = FakePc.instances.at(-1)!;
    for (let i = 0; i < 3; i++) {
      sig.emit({ kind: "answer", body: { attemptId: 10, sdp: "a" } });
    }
    await flush();
    expect(pc.calls.filter((c) => c === "setRemote")).toHaveLength(1);
    t.close();
    await p;
  });

  it("guest ignores an offer from an older attempt", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    await armAndOffer(t, sig, 21);
    const before = FakePc.instances.length;
    const answers = sig.of("answer").length;
    sig.emit({ kind: "offer", body: { attemptId: 20, requestId: RID, sdp: "old" } });
    await flush();
    expect(FakePc.instances.length).toBe(before);
    expect(sig.of("answer").length).toBe(answers);
  });

  it("the same attempt again re-sends the stored answer, once applied", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    const pc = await armAndOffer(t, sig, 20);
    expect(sig.of("answer")).toHaveLength(1);
    sig.emit({ kind: "offer", body: { attemptId: 20, requestId: RID, sdp: "o-20" } });
    await flush();
    expect(sig.of("answer")).toHaveLength(2);
    expect(sig.of("answer")[1]!.body).toEqual(sig.of("answer")[0]!.body);
    expect(pc.calls.filter((c) => c === "setRemote")).toHaveLength(1);
    expect(FakePc.instances).toHaveLength(1);
  });

  it("a higher attempt replaces the peer connection and closes the old one", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    const pc1 = await armAndOffer(t, sig, 20);
    sig.emit({ kind: "offer", body: { attemptId: 21, requestId: RID, sdp: "o21" } });
    await flush();
    const pc2 = FakePc.instances.at(-1)!;
    expect(pc2).not.toBe(pc1);
    expect(pc1.closed).toBe(true);
    expect(sig.of("answer").at(-1)!.body).toMatchObject({ attemptId: 21 });
  });

  it("events from a replaced peer connection are ignored", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    const pc1 = await armAndOffer(t, sig, 20);
    sig.emit({ kind: "offer", body: { attemptId: 21, requestId: RID, sdp: "o21" } });
    await flush();
    expect(t.state).toBe("connecting");
    pc1.setState("failed");
    expect(t.state).toBe("connecting");
    pc1.emitCandidate({ candidate: "stale" });
    expect(sig.of("ice")).toHaveLength(0);
  });

  it("after a failed attempt the transport goes back to connecting on a newer offer", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    const pc1 = await armAndOffer(t, sig, 20);
    pc1.setState("failed");
    expect(t.state).toBe("failed");
    sig.emit({ kind: "offer", body: { attemptId: 21, requestId: RID, sdp: "o21" } });
    await flush();
    expect(t.state).toBe("connecting");
    openGuestChannel(FakePc.instances.at(-1)!);
    expect(t.state).toBe("connected");
  });
});

describe("request IDs and connected guests", () => {
  it("a connected guest ignores every offer", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    const pc = await armAndOffer(t, sig, 20);
    openGuestChannel(pc);
    expect(t.state).toBe("connected");
    sig.emit({ kind: "offer", body: { attemptId: 25, requestId: RID, sdp: "o25" } });
    sig.emit({ kind: "offer", body: { attemptId: 20, requestId: RID, sdp: "o20" } });
    await flush();
    expect(FakePc.instances).toHaveLength(1);
    expect(sig.of("answer")).toHaveLength(1);
    expect(pc.closed).toBe(false);
  });

  it("an offer with another requestId is ignored", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    t.armGuest("h", { requestId: RID });
    await flush();
    sig.emit({ kind: "offer", body: { attemptId: 20, requestId: RID2, sdp: "o" } });
    sig.emit({ kind: "offer", body: { attemptId: 21, sdp: "o" } });
    await flush();
    expect(sig.of("answer")).toHaveLength(0);
    expect(FakePc.instances[0]!.calls).not.toContain("setRemote");
    sig.emit({ kind: "offer", body: { attemptId: 22, requestId: RID, sdp: "o" } });
    await flush();
    expect(sig.of("answer")).toHaveLength(1);
  });

  it("an offer with no attemptId is ignored by a normal guest", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    t.armGuest("h", { requestId: RID });
    await flush();
    sig.emit({ kind: "offer", body: { requestId: RID, sdp: "o" } });
    await flush();
    expect(sig.of("answer")).toHaveLength(0);
  });

  it("an offer from another peer or another session is ignored", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    t.armGuest("h", { requestId: RID });
    await flush();
    sig.emit({ kind: "offer", fromPeerId: "stranger", body: { attemptId: 20, requestId: RID, sdp: "o" } });
    for (const h of sig.handlers) {
      h({ sessionId: "other", fromPeerId: "h", kind: "offer", body: { attemptId: 20, requestId: RID, sdp: "o" } });
    }
    await flush();
    expect(sig.of("answer")).toHaveLength(0);
  });

  it("a malformed offer body is ignored", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    t.armGuest("h", { requestId: RID });
    await flush();
    for (const body of [null, "x", { attemptId: "20", sdp: "o" }, { attemptId: 20 }, { attemptId: 20, sdp: 5 }]) {
      sig.emit({ kind: "offer", body });
    }
    await flush();
    expect(sig.of("answer")).toHaveLength(0);
  });
});

describe("legacyIds", () => {
  it("a legacy guest accepts an offer without ids and answers without an attemptId", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig, { legacyIds: true });
    t.armGuest("h");
    await flush();
    sig.emit({ kind: "offer", body: { type: "offer", sdp: "o" } });
    await flush();
    expect(sig.of("answer")).toHaveLength(1);
    expect(sig.of("answer")[0]!.body).not.toHaveProperty("attemptId");
  });

  it("a legacy host accepts an answer and candidates without an attemptId", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig, { legacyIds: true });
    const p = t.connectAsHost("g", { attemptId: 10 }).catch(() => undefined);
    await flush();
    const pc = FakePc.instances.at(-1)!;
    sig.emit({ kind: "answer", body: { type: "answer", sdp: "a" } });
    sig.emit({ kind: "ice", body: { candidate: { candidate: "c1" } } });
    await flush();
    expect(pc.calls).toContain("setRemote");
    expect(pc.added).toEqual([{ candidate: "c1" }]);
    t.close();
    await p;
  });

  it("a normal host does not accept an answer without an attemptId", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const p = t.connectAsHost("g", { attemptId: 10 }).catch(() => undefined);
    await flush();
    sig.emit({ kind: "answer", body: { type: "answer", sdp: "a" } });
    await flush();
    expect(FakePc.instances.at(-1)!.calls).not.toContain("setRemote");
    t.close();
    await p;
  });
});

// --- E4: offer resend --------------------------------------------------------------

describe("E4: the host resends an unanswered offer at most every 3 s", () => {
  it("webrtc: 1 offer in the first 3 s, at most 11 in 30 s, then it fails", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const p = t.connectAsHost("g", { attemptId: 10 }).catch((e: unknown) => e);
    await flush();
    expect(sig.of("offer")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(sig.of("offer")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(sig.of("offer")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(27_000);
    expect(sig.of("offer").length).toBeLessThanOrEqual(11);
    expect(sig.of("offer").length).toBeGreaterThanOrEqual(9);
    const err = await p;
    expect(err).toBeInstanceOf(P2pError);
    expect((err as P2pError).kind).toBe("direct-connect-failed");
    expect(t.state).toBe("failed");
  });

  it("webrtc: the resend gap follows the offerResendMs option", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig, { offerResendMs: 500 });
    const p = t.connectAsHost("g", { attemptId: 10 }).catch(() => undefined);
    await flush();
    await vi.advanceTimersByTimeAsync(1_600);
    expect(sig.of("offer")).toHaveLength(4);
    t.close();
    await p;
  });

  it("memory: the host offer follows the same limit", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig, { kind: "memory", memoryHubId: "e4" });
    const p = t.connectAsHost("g", { attemptId: 10 }).catch((e: unknown) => e);
    await flush();
    expect(sig.of("offer")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sig.of("offer").length).toBeLessThanOrEqual(11);
    expect(sig.of("offer").length).toBeGreaterThanOrEqual(9);
    expect(await p).toBeInstanceOf(P2pError);
  });

  it("memory: the guest's ready probe follows the same limit", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig, { kind: "memory", memoryHubId: "e4g" });
    const p = t.connectAsGuest("h").catch((e: unknown) => e);
    await flush();
    expect(sig.of("join-request")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sig.of("join-request").length).toBeLessThanOrEqual(11);
    expect(sig.of("join-request").length).toBeGreaterThanOrEqual(9);
    expect(await p).toBeInstanceOf(P2pError);
    for (const m of sig.of("join-request")) expect(m.body).toEqual({ ready: true });
  });

  it("memory: a host answers ready probes with at most one offer per 3 s", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig, { kind: "memory", memoryHubId: "e4p" });
    const p = t.connectAsHost("g", { attemptId: 10 }).catch(() => undefined);
    await flush();
    expect(sig.of("offer")).toHaveLength(1);
    for (let i = 0; i < 10; i++) sig.emit({ kind: "join-request", body: { ready: true } });
    expect(sig.of("offer")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_100);
    for (let i = 0; i < 10; i++) sig.emit({ kind: "join-request", body: { ready: true } });
    expect(sig.of("offer").length).toBeLessThanOrEqual(3);
    t.close();
    await p;
  });

  it("a send that fails does not end the attempt", async () => {
    const sig = new ManualSignalling("g");
    let fail = true;
    const orig = sig.sendSignal.bind(sig);
    sig.sendSignal = (m) => {
      if (fail) throw new Error("network down");
      return orig(m);
    };
    const t = make("h", sig);
    const p = t.connectAsHost("g", { attemptId: 10 }).catch((e: unknown) => e);
    await flush();
    fail = false;
    await vi.advanceTimersByTimeAsync(3_100);
    expect(sig.of("offer").length).toBeGreaterThanOrEqual(1);
    t.close();
    await p;
  });
});

describe("connect loops stop when the transport is closed", () => {
  it("webrtc host: close() ends connectAsHost at once and stops offers", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const p = t.connectAsHost("g", { attemptId: 10 }).catch((e: unknown) => e);
    await flush();
    t.close();
    expect(await p).toBeInstanceOf(P2pError);
    const sent = sig.of("offer").length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sig.of("offer").length).toBe(sent);
    expect(t.state).toBe("closed");
  });

  it("webrtc guest: close() ends connectAsGuest at once", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    const p = t.connectAsGuest("h").catch((e: unknown) => e);
    await flush();
    t.close();
    expect(await p).toBeInstanceOf(P2pError);
    expect(t.state).toBe("closed");
  });

  it("memory host and guest: close() ends the loops", async () => {
    const sigH = new ManualSignalling("g");
    const host = make("h", sigH, { kind: "memory", memoryHubId: "cl" });
    const ph = host.connectAsHost("g", { attemptId: 10 }).catch((e: unknown) => e);
    const sigG = new ManualSignalling("h");
    const guest = make("g", sigG, { kind: "memory", memoryHubId: "cl2" });
    const pg = guest.connectAsGuest("h").catch((e: unknown) => e);
    await flush();
    host.close();
    guest.close();
    expect(await ph).toBeInstanceOf(P2pError);
    expect(await pg).toBeInstanceOf(P2pError);
    const sent = sigH.of("offer").length + sigG.of("join-request").length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sigH.of("offer").length + sigG.of("join-request").length).toBe(sent);
  });

  it("a closed transport ignores later signals and creates no peer connection", async () => {
    const sig = new ManualSignalling("h");
    const t = make("g", sig);
    t.armGuest("h", { requestId: RID });
    await flush();
    t.close();
    const count = FakePc.instances.length;
    sig.emit({ kind: "offer", body: { attemptId: 20, requestId: RID, sdp: "o" } });
    await flush();
    expect(FakePc.instances.length).toBe(count);
    expect(sig.of("answer")).toHaveLength(0);
    expect(FakePc.instances.every((p) => p.closed)).toBe(true);
  });
});

// --- ICE server options ---------------------------------------------------------------

describe("getIceServers and iceTransportPolicy", () => {
  const SERVERS = [{ urls: "stun:fresh.example" }];
  const STATIC = [{ urls: "stun:static.example" }];

  it("calls getIceServers once per new connection and uses the result", async () => {
    const sig = new ManualSignalling("g");
    const getIceServers = vi.fn(async () => SERVERS);
    const t1 = make("h", sig, { getIceServers, iceServers: STATIC });
    const p1 = t1.connectAsHost("g", { attemptId: 1 }).catch(() => undefined);
    await flush();
    expect(getIceServers).toHaveBeenCalledTimes(1);
    expect(FakePc.instances[0]!.config.iceServers).toEqual(SERVERS);
    const t2 = make("h", sig, { getIceServers, iceServers: STATIC });
    const p2 = t2.connectAsHost("g", { attemptId: 2 }).catch(() => undefined);
    await flush();
    expect(getIceServers).toHaveBeenCalledTimes(2);
    t1.close();
    t2.close();
    await Promise.all([p1, p2]);
  });

  it("calls it again when a guest replaces its peer connection", async () => {
    const sig = new ManualSignalling("h");
    const getIceServers = vi.fn(async () => SERVERS);
    const t = make("g", sig, { getIceServers });
    const pc1 = await armAndOffer(t, sig, 20);
    expect(getIceServers).toHaveBeenCalledTimes(1);
    pc1.setState("failed");
    sig.emit({ kind: "offer", body: { attemptId: 21, requestId: RID, sdp: "o21" } });
    await flush();
    expect(getIceServers).toHaveBeenCalledTimes(2);
  });

  it("falls back to iceServers when getIceServers throws", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig, {
      getIceServers: async () => {
        throw new Error("no credentials");
      },
      iceServers: STATIC,
    });
    const p = t.connectAsHost("g", { attemptId: 1 }).catch(() => undefined);
    await flush();
    expect(FakePc.instances[0]!.config.iceServers).toEqual(STATIC);
    t.close();
    await p;
  });

  it("falls back to iceServers when getIceServers returns nothing", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig, { getIceServers: async () => [], iceServers: STATIC });
    const p = t.connectAsHost("g", { attemptId: 1 }).catch(() => undefined);
    await flush();
    expect(FakePc.instances[0]!.config.iceServers).toEqual(STATIC);
    t.close();
    await p;
  });

  it("uses no servers when neither is given", async () => {
    const sig = new ManualSignalling("g");
    const t = make("h", sig);
    const p = t.connectAsHost("g", { attemptId: 1 }).catch(() => undefined);
    await flush();
    expect(FakePc.instances[0]!.config.iceServers).toEqual([]);
    t.close();
    await p;
  });

  it("passes iceTransportPolicy only when given", async () => {
    const sig = new ManualSignalling("g");
    const relay = make("h", sig, { iceTransportPolicy: "relay" });
    const p1 = relay.connectAsHost("g", { attemptId: 1 }).catch(() => undefined);
    await flush();
    expect(FakePc.instances[0]!.config.iceTransportPolicy).toBe("relay");
    const plain = make("h", sig);
    const p2 = plain.connectAsHost("g", { attemptId: 2 }).catch(() => undefined);
    await flush();
    expect(FakePc.instances[1]!.config).not.toHaveProperty("iceTransportPolicy");
    relay.close();
    plain.close();
    await Promise.all([p1, p2]);
  });
});

// --- Memory transport: attempt ids ----------------------------------------------------------

describe("memory transport", () => {
  async function memHost(sig: ManualSignalling, attemptId: number, hub = "m", requestId?: string) {
    const t = make("h", sig, { kind: "memory", memoryHubId: hub });
    const p = t.connectAsHost("g", { attemptId, requestId }).catch(() => undefined);
    await flush();
    return { t, p };
  }
  function memGuest(sig: ManualSignalling, requestId: string | undefined, hub = "m") {
    const t = make("g", sig, { kind: "memory", memoryHubId: hub });
    t.armGuest("h", { requestId });
    return t;
  }

  it("host and guest connect with attempt and request ids", async () => {
    const sigH = new ManualSignalling("g");
    const sigG = new ManualSignalling("h");
    const guest = memGuest(sigG, RID);
    const { t: host, p } = await memHost(sigH, 5, "m", RID);
    const offer = sigH.of("offer")[0]!;
    expect(offer.body).toMatchObject({ attemptId: 5, requestId: RID });
    sigG.emit({ kind: "offer", body: offer.body });
    await flush();
    expect(guest.state).toBe("connected");
    expect(sigG.of("answer")[0]!.body).toMatchObject({ attemptId: 5 });
    sigH.emit({ kind: "answer", body: sigG.of("answer")[0]!.body });
    await flush();
    await p;
    expect(host.state).toBe("connected");
  });

  it("host ignores an answer from another attempt", async () => {
    const sigH = new ManualSignalling("g");
    const { t, p } = await memHost(sigH, 5);
    sigH.emit({ kind: "answer", body: { attemptId: 4, sdp: "memory-answer" } });
    sigH.emit({ kind: "answer", body: { attemptId: 6, sdp: "memory-answer" } });
    sigH.emit({ kind: "answer", body: { sdp: "memory-answer" } });
    await flush();
    expect(t.state).toBe("connecting");
    t.close();
    await p;
  });

  it("guest ignores offers while connected, from older attempts, and with another requestId", async () => {
    const sig = new ManualSignalling("h");
    const guest = memGuest(sig, RID);
    sig.emit({ kind: "offer", body: { attemptId: 5, requestId: RID2, sdp: "memory-offer" } });
    sig.emit({ kind: "offer", body: { sdp: "memory-offer" } });
    await flush();
    expect(guest.state).toBe("connecting");
    sig.emit({ kind: "offer", body: { attemptId: 5, requestId: RID, sdp: "memory-offer" } });
    await flush();
    expect(guest.state).toBe("connected");
    sig.emit({ kind: "offer", body: { attemptId: 9, requestId: RID, sdp: "memory-offer" } });
    await flush();
    expect(sig.of("answer").every((a) => (a.body as { attemptId: number }).attemptId === 5)).toBe(true);
  });

  it("a repeated offer of the same attempt gets the answer again", async () => {
    const sig = new ManualSignalling("h");
    memGuest(sig, RID);
    const offer = { attemptId: 5, requestId: RID, sdp: "memory-offer" };
    sig.emit({ kind: "offer", body: offer });
    sig.emit({ kind: "offer", body: offer });
    await flush();
    expect(sig.of("answer")).toHaveLength(2);
  });

  it("closing one attempt's transport does not close another attempt's pipe", async () => {
    // Attempt 1: h <-> g1. Attempt 2: h <-> g2 (a reloaded guest, same peer ids).
    const sigH1 = new ManualSignalling("g");
    const sigG1 = new ManualSignalling("h");
    const g1 = memGuest(sigG1, RID);
    const { t: h1, p: p1 } = await memHost(sigH1, 1, "pipes", RID);
    sigG1.emit({ kind: "offer", body: sigH1.of("offer")[0]!.body });
    await flush();
    sigH1.emit({ kind: "answer", body: sigG1.of("answer")[0]!.body });
    await flush();
    await p1;

    const sigH2 = new ManualSignalling("g");
    const sigG2 = new ManualSignalling("h");
    const g2 = memGuest(sigG2, RID2, "pipes");
    const { t: h2, p: p2 } = await memHost(sigH2, 2, "pipes", RID2);
    sigG2.emit({ kind: "offer", body: sigH2.of("offer")[0]!.body });
    await flush();
    sigH2.emit({ kind: "answer", body: sigG2.of("answer")[0]!.body });
    await flush();
    await p2;

    const got1: string[] = [];
    const got2: string[] = [];
    g1.onMessage((m) => got1.push(m));
    g2.onMessage((m) => got2.push(m));

    h1.close();
    expect(() => h2.send("hello")).not.toThrow();
    await flush();
    expect(got2).toEqual(["hello"]);
    expect(got1).toEqual([]);
    g2.send("back");
    void g1;
  });

  it("legacy memory peers connect without ids", async () => {
    const sigH = new ManualSignalling("g");
    const sigG = new ManualSignalling("h");
    const guest = make("g", sigG, { kind: "memory", memoryHubId: "leg", legacyIds: true });
    guest.armGuest("h");
    const host = make("h", sigH, { kind: "memory", memoryHubId: "leg", legacyIds: true });
    const p = host.connectAsHost("g", { attemptId: 3 }).catch(() => undefined);
    await flush();
    sigG.emit({ kind: "offer", body: { sdp: "memory-offer" } });
    await flush();
    expect(guest.state).toBe("connected");
    sigH.emit({ kind: "answer", body: { sdp: "memory-answer" } });
    await flush();
    await p;
    expect(host.state).toBe("connected");
  });
});

// --- 8c: the memory transport reports a close to the other side ------------------------------------

describe("memory transport: close is reported to the other side, asynchronously", () => {
  async function pair(hubId: string) {
    const hub = new MemorySignallingHub();
    const host = createTransport({
      localPeerId: "h",
      sessionId: "s",
      signalling: hub.createAdapter("h"),
      kind: "memory",
      memoryHubId: hubId,
    });
    const guest = createTransport({
      localPeerId: "g",
      sessionId: "s",
      signalling: hub.createAdapter("g"),
      kind: "memory",
      memoryHubId: hubId,
    });
    guest.armGuest("h", { requestId: RID });
    void host.connectAsHost("g", { attemptId: 1, requestId: RID }).catch(() => undefined);
    await flush();
    expect(host.state).toBe("connected");
    expect(guest.state).toBe("connected");
    return { host, guest };
  }
  const tick = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it("host.close(): the guest still says connected at once, then closed", async () => {
    const { host, guest } = await pair("c1");
    const seen = states(guest);
    host.close();
    expect(guest.state).toBe("connected"); // not synchronous
    await tick();
    expect(guest.state).toBe("closed");
    expect(seen).toEqual(["closed"]);
    expect(() => guest.send("x")).toThrow(P2pError);
  });

  it("guest.close() is reported to the host the same way", async () => {
    const { host, guest } = await pair("c2");
    guest.close();
    expect(host.state).toBe("connected");
    await tick();
    expect(host.state).toBe("closed");
  });

  it("messages sent before the close arrive before the closed event", async () => {
    const { host, guest } = await pair("c3");
    const order: string[] = [];
    guest.onMessage((m) => order.push(`msg:${m}`));
    guest.onState((s) => order.push(`state:${s}`));
    host.send("one");
    host.send("two");
    host.close();
    await tick();
    expect(order).toEqual(["msg:one", "msg:two", "state:closed"]);
  });

  it("closing twice reports once", async () => {
    const { host, guest } = await pair("c4");
    const seen = states(guest);
    host.close();
    host.close();
    await tick();
    expect(seen).toEqual(["closed"]);
  });

  it("closing a transport that never connected reports nothing and does not throw", async () => {
    const hub = new MemorySignallingHub();
    const t = createTransport({
      localPeerId: "g",
      sessionId: "s",
      signalling: hub.createAdapter("g"),
      kind: "memory",
      memoryHubId: "c5",
    });
    t.armGuest("h", { requestId: RID });
    expect(() => t.close()).not.toThrow();
    expect(t.state).toBe("closed");
  });

  it("a silent drop does not tell the other side, and later closes stay silent", async () => {
    const { host, guest } = await pair("c6");
    const seen = states(guest);
    host.killForTests(); // the network is gone
    await tick();
    expect(host.state).toBe("closed");
    expect(guest.state).toBe("connected");
    host.close();
    expect(() => guest.send("into the void")).toThrow(P2pError); // a dead pipe
    await tick();
    expect(guest.state).toBe("connected");
    expect(seen).toEqual([]);
  });

  it("a drop with notifyPeer tells the other side", async () => {
    const { host, guest } = await pair("c7");
    host.killForTests({ notifyPeer: true });
    await tick();
    expect(guest.state).toBe("closed");
  });

  it("the side that was told can still close itself", async () => {
    const { host, guest } = await pair("c8");
    host.close();
    await tick();
    expect(() => guest.close()).not.toThrow();
    expect(guest.state).toBe("closed");
  });
});