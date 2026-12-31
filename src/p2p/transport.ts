/**
 * Transport: RTCPeerConnection + reliable ordered RTCDataChannel,
 * or an in-memory pipe for Node/Vitest loopback (no WebRTC in Node).
 *
 * No TURN. If ICE fails, surface direct-connect-failed.
 *
 * Every connection attempt has an id (`attemptId`). It travels in `offer`,
 * `answer` and `ice`, and a receiver ignores messages from older attempts,
 * because the app's mailbox can replay signals. The host's `offer` also carries
 * the guest's `requestId`, so a guest only accepts an offer made for its own
 * request. Old card peers send neither id: `legacyIds` accepts that.
 */

import { P2P_DEFAULTS } from "./defaults.js";
import { P2pError } from "./errors.js";
import {
  parseIceBody,
  parseJoinRequestBody,
  parseSdpBody,
  type P2pSdpBody,
} from "./messages.js";
import type { P2pSignalMessage, P2pSignalling } from "./signalling.js";
import type { RTCIceServer } from "./types.js";

export type P2pTransportState =
  | "idle"
  | "connecting"
  | "connected"
  /** Link in trouble; WebRTC may recover. Becomes "closed" after the grace period. */
  | "disconnected"
  | "closed"
  | "failed";

export type ConnectAsHostOptions = {
  /** Id of this attempt. Default: the current time in ms. */
  attemptId?: number;
  /** The guest's request id, echoed in the offer. */
  requestId?: string;
};

export type ArmGuestOptions = {
  /** Only an offer made for this request id is accepted. */
  requestId?: string;
};

export interface P2pTransport {
  readonly peerId: string;
  readonly state: P2pTransportState;
  connectAsHost(remotePeerId: string, opts?: ConnectAsHostOptions): Promise<void>;
  /** Listen for the host offer before join-ok, so a one-shot SDP is not missed. */
  armGuest(remotePeerId: string, opts?: ArmGuestOptions): void;
  connectAsGuest(remotePeerId: string): Promise<void>;
  send(raw: string): void;
  onMessage(handler: (raw: string) => void): void;
  onState(handler: (state: P2pTransportState) => void): void;
  /**
   * Simulate a channel drop (tests). By default the other side is not told,
   * like a network that just went away. With `notifyPeer` it is, like a close.
   */
  killForTests(opts?: { notifyPeer?: boolean }): void;
  close(): void;
}

export type CreateTransportOptions = {
  localPeerId: string;
  sessionId: string;
  signalling: P2pSignalling;
  iceServers?: RTCIceServer[];
  kind?: "webrtc" | "memory";
  memoryHubId?: string;
  /** Called for each new peer connection; falls back to `iceServers`. */
  getIceServers?: () => Promise<RTCIceServer[]>;
  iceTransportPolicy?: "all" | "relay";
  /** Accept offers, answers and candidates without attempt or request ids. */
  legacyIds?: boolean;
  /** How long "disconnected" may last before the link is closed. */
  disconnectGraceMs?: number;
  /** Minimum gap between offer resends. */
  offerResendMs?: number;
  /** Overall connect limit. */
  connectTimeoutMs?: number;
};

// --- Shared base ------------------------------------------------------------------

abstract class BaseTransport implements P2pTransport {
  readonly peerId: string;
  state: P2pTransportState = "idle";
  protected sessionId: string;
  protected signalling: P2pSignalling;
  protected legacyIds: boolean;
  protected graceMs: number;
  protected resendMs: number;
  protected connectTimeoutMs: number;
  protected messageHandlers = new Set<(raw: string) => void>();
  protected stateHandlers = new Set<(s: P2pTransportState) => void>();
  protected closedFlag = false;
  protected unsub: (() => void) | null = null;
  protected remoteId: string | null = null;
  protected requestId: string | undefined;

  constructor(opts: CreateTransportOptions) {
    this.peerId = opts.localPeerId;
    this.sessionId = opts.sessionId;
    this.signalling = opts.signalling;
    this.legacyIds = opts.legacyIds === true;
    this.graceMs = opts.disconnectGraceMs ?? P2P_DEFAULTS.disconnectGraceMs;
    this.resendMs = opts.offerResendMs ?? P2P_DEFAULTS.offerResendMs;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? P2P_DEFAULTS.connectTimeoutMs;
  }

  abstract connectAsHost(remotePeerId: string, opts?: ConnectAsHostOptions): Promise<void>;
  abstract armGuest(remotePeerId: string, opts?: ArmGuestOptions): void;
  abstract send(raw: string): void;
  abstract killForTests(opts?: { notifyPeer?: boolean }): void;
  abstract close(): void;

  onMessage(handler: (raw: string) => void): void {
    this.messageHandlers.add(handler);
  }

  onState(handler: (state: P2pTransportState) => void): void {
    this.stateHandlers.add(handler);
  }

  async connectAsGuest(remotePeerId: string): Promise<void> {
    this.armGuest(remotePeerId);
    await this.guestConnectLoop();
    this.finishConnect();
  }

  /** Memory transport sends probes here; WebRTC just waits. */
  protected async guestConnectLoop(): Promise<void> {
    await this.waitTerminal(this.connectTimeoutMs);
  }

  protected setState(s: P2pTransportState): void {
    if (this.closedFlag && s !== "closed") return;
    if (this.state === s) return;
    this.state = s;
    for (const h of [...this.stateHandlers]) h(s);
  }

  protected isTerminal(): boolean {
    return (
      this.state === "connected" || this.state === "failed" || this.state === "closed"
    );
  }

  /** Resolves when the state is connected, failed or closed, or after `ms`. */
  protected waitTerminal(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.isTerminal()) return resolve();
      const handler = () => {
        if (this.isTerminal()) {
          cleanup();
          resolve();
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, Math.max(0, ms));
      const cleanup = () => {
        clearTimeout(timer);
        this.stateHandlers.delete(handler);
      };
      this.stateHandlers.add(handler);
    });
  }

  /**
   * Send the offer at once, then at most once per resend gap, until connected,
   * failed, closed, or the overall limit.
   */
  protected async hostConnectLoop(sendOffer: () => Promise<void>): Promise<void> {
    const started = Date.now();
    while (!this.isTerminal() && Date.now() - started < this.connectTimeoutMs) {
      await sendOffer();
      const left = this.connectTimeoutMs - (Date.now() - started);
      await this.waitTerminal(Math.min(this.resendMs, left));
    }
  }

  protected finishConnect(): void {
    if (this.state === "connected") return;
    if (this.state !== "closed") this.setState("failed");
    throw new P2pError("direct-connect-failed", "could not connect directly");
  }

  /** Signalling may be an HTTP request that fails: retry on the next tick. */
  protected async trySend(message: P2pSignalMessage): Promise<void> {
    try {
      await this.signalling.sendSignal(message);
    } catch {
      /* the next resend will try again */
    }
  }

  /** The ids on a received offer, checked against what this guest expects. */
  protected offerIdsOk(b: P2pSdpBody): boolean {
    if (this.legacyIds) {
      return b.requestId === undefined || b.requestId === this.requestId;
    }
    return b.attemptId !== undefined && b.requestId === this.requestId;
  }
}

// --- Memory transport (Vitest) ------------------------------------------------

type MemoryPipe = {
  a: string;
  b: string;
  handlers: Map<string, Set<(raw: string) => void>>;
  closed: boolean;
  /** A silent drop: nobody is told, now or later (the network is gone). */
  dead: boolean;
  /** Each end's callback for "the other side closed". */
  onClose: Map<string, () => void>;
};

const memoryHubs = new Map<string, Map<string, MemoryPipe>>();

function memoryKey(
  hubId: string,
  sessionId: string,
  peerA: string,
  peerB: string,
  attemptId: number,
): string {
  const [x, y] = [peerA, peerB].sort();
  return `${hubId}|${sessionId}|${x}|${y}|${attemptId}`;
}

function getOrCreatePipe(
  hubId: string,
  sessionId: string,
  a: string,
  b: string,
  attemptId: number,
): MemoryPipe {
  let hub = memoryHubs.get(hubId);
  if (!hub) {
    hub = new Map();
    memoryHubs.set(hubId, hub);
  }
  const key = memoryKey(hubId, sessionId, a, b, attemptId);
  let pipe = hub.get(key);
  if (!pipe) {
    pipe = { a, b, handlers: new Map(), closed: false, dead: false, onClose: new Map() };
    hub.set(key, pipe);
  }
  return pipe;
}

/** Clear all memory pipes (test helper). */
export function resetMemoryTransports(): void {
  memoryHubs.clear();
}

class MemoryTransport extends BaseTransport {
  private hubId: string;
  private pipe: MemoryPipe | null = null;
  private role: "host" | "guest" | null = null;
  private attemptId: number | null = null;
  private lastOfferAt = 0;
  private offerBody: Record<string, unknown> | null = null;
  private lastAnswerBody: Record<string, unknown> | null = null;

  constructor(opts: CreateTransportOptions) {
    super(opts);
    this.hubId = opts.memoryHubId ?? "default";
  }

  private attachPipe(remotePeerId: string): void {
    this.remoteId = remotePeerId;
    this.pipe = getOrCreatePipe(
      this.hubId,
      this.sessionId,
      this.peerId,
      remotePeerId,
      this.attemptId ?? 0,
    );
    this.pipe.closed = false;
    let set = this.pipe.handlers.get(this.peerId);
    if (!set) {
      set = new Set();
      this.pipe.handlers.set(this.peerId, set);
    }
    const deliver = (raw: string) => {
      for (const h of this.messageHandlers) h(raw);
    };
    set.add(deliver);
    this.pipe.onClose.set(this.peerId, () => this.onRemoteClosed());
    this.setState("connected");
  }

  /**
   * Close the pipe. The other side is told once, asynchronously and after any
   * message already sent, as a real data channel does. A pipe that was dropped
   * silently (`dead`) tells nobody.
   */
  private endPipe(): void {
    const pipe = this.pipe;
    if (!pipe) return;
    const open = !pipe.closed && !pipe.dead;
    pipe.closed = true;
    if (open && this.remoteId) {
      const other = pipe.onClose.get(this.remoteId);
      if (other) queueMicrotask(other);
    }
  }

  private onRemoteClosed(): void {
    if (this.closedFlag) return;
    if (this.pipe) this.pipe.closed = true;
    this.setState("closed");
  }

  private async sendOffer(remotePeerId: string): Promise<void> {
    this.lastOfferAt = Date.now();
    await this.trySend({
      kind: "offer",
      sessionId: this.sessionId,
      fromPeerId: this.peerId,
      toPeerId: remotePeerId,
      body: this.offerBody,
    });
  }

  async connectAsHost(remotePeerId: string, opts: ConnectAsHostOptions = {}): Promise<void> {
    this.setState("connecting");
    this.role = "host";
    this.remoteId = remotePeerId;
    this.attemptId = opts.attemptId ?? Date.now();
    this.requestId = opts.requestId;
    this.offerBody = {
      attemptId: this.attemptId,
      ...(this.requestId ? { requestId: this.requestId } : {}),
      type: "offer",
      sdp: "memory-offer",
    };
    this.unsub = this.signalling.onSignal((msg) => {
      if (this.closedFlag) return;
      if (msg.sessionId !== this.sessionId) return;
      if (msg.fromPeerId !== remotePeerId) return;
      if (msg.kind === "answer") {
        const b = parseSdpBody(msg.body);
        if (!b) return;
        if (b.attemptId === undefined ? !this.legacyIds : b.attemptId !== this.attemptId) {
          return;
        }
        if (this.state === "connected") return;
        this.attachPipe(remotePeerId);
      } else if (msg.kind === "join-request") {
        // Guest asks to re-offer after racing past the first SDP.
        const b = parseJoinRequestBody(msg.body);
        if (b?.ready !== true) return;
        if (Date.now() - this.lastOfferAt < this.resendMs) return;
        void this.sendOffer(remotePeerId);
      }
    });
    await this.hostConnectLoop(() => this.sendOffer(remotePeerId));
    this.finishConnect();
  }

  armGuest(remotePeerId: string, opts: ArmGuestOptions = {}): void {
    if (this.unsub) return;
    this.setState("connecting");
    this.role = "guest";
    this.remoteId = remotePeerId;
    this.requestId = opts.requestId;
    this.unsub = this.signalling.onSignal((msg) => {
      if (this.closedFlag) return;
      if (msg.sessionId !== this.sessionId) return;
      if (msg.fromPeerId !== remotePeerId) return;
      if (msg.kind !== "offer") return;
      const b = parseSdpBody(msg.body);
      if (!b || !this.offerIdsOk(b)) return;
      const att = b.attemptId ?? 0;
      if (this.attemptId !== null && att < this.attemptId) return;
      if (this.attemptId === att && this.lastAnswerBody) {
        // The host repeats its offer because it has not seen our answer yet.
        // Unlike WebRTC, this link counts as connected as soon as it answers,
        // so repeats of the same attempt are answered even then.
        void this.trySend(this.answerMessage(remotePeerId, this.lastAnswerBody));
        return;
      }
      if (this.state === "connected" || this.state === "disconnected") return;
      this.attemptId = att;
      this.lastAnswerBody = {
        ...(b.attemptId !== undefined ? { attemptId: att } : {}),
        type: "answer",
        sdp: "memory-answer",
      };
      void this.trySend(this.answerMessage(remotePeerId, this.lastAnswerBody));
      this.attachPipe(remotePeerId);
    });
  }

  private answerMessage(remotePeerId: string, body: Record<string, unknown>): P2pSignalMessage {
    return {
      kind: "answer",
      sessionId: this.sessionId,
      fromPeerId: this.peerId,
      toPeerId: remotePeerId,
      body,
    };
  }

  protected override async guestConnectLoop(): Promise<void> {
    const remote = this.remoteId!;
    const started = Date.now();
    while (!this.isTerminal() && Date.now() - started < this.connectTimeoutMs) {
      await this.trySend({
        kind: "join-request",
        sessionId: this.sessionId,
        fromPeerId: this.peerId,
        toPeerId: remote,
        body: { ready: true },
      });
      const left = this.connectTimeoutMs - (Date.now() - started);
      await this.waitTerminal(Math.min(this.resendMs, left));
    }
  }

  send(raw: string): void {
    if (!this.pipe || this.pipe.closed || !this.remoteId) {
      throw new P2pError("not-connected", "Transport not connected");
    }
    const set = this.pipe.handlers.get(this.remoteId);
    if (!set) return;
    for (const h of [...set]) {
      queueMicrotask(() => h(raw));
    }
  }

  killForTests(opts: { notifyPeer?: boolean } = {}): void {
    if (opts.notifyPeer) {
      this.endPipe();
    } else if (this.pipe) {
      this.pipe.closed = true;
      this.pipe.dead = true;
    }
    this.setState("closed");
  }

  close(): void {
    this.closedFlag = true;
    this.endPipe();
    this.unsub?.();
    this.unsub = null;
    this.setState("closed");
  }
}

// --- WebRTC transport ---------------------------------------------------------

type RTCConfigLike = {
  iceServers?: RTCIceServer[];
  iceTransportPolicy?: "all" | "relay";
};

type RTCPeerConnectionLike = {
  createDataChannel(label: string, init?: { ordered?: boolean }): RTCDataChannelLike;
  createOffer(): Promise<{ type?: string; sdp?: string }>;
  createAnswer(): Promise<{ type?: string; sdp?: string }>;
  setLocalDescription(desc: unknown): Promise<void>;
  setRemoteDescription(desc: unknown): Promise<void>;
  addIceCandidate(c: unknown): Promise<void>;
  close(): void;
  connectionState: string;
  onicecandidate: ((ev: { candidate: unknown }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  ondatachannel: ((ev: { channel: RTCDataChannelLike }) => void) | null;
};

type RTCDataChannelLike = {
  readyState: string;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
};

function getRTCPeerConnectionCtor():
  | (new (config?: RTCConfigLike) => RTCPeerConnectionLike)
  | null {
  const g = globalThis as {
    RTCPeerConnection?: new (config?: RTCConfigLike) => RTCPeerConnectionLike;
  };
  return g.RTCPeerConnection ?? null;
}

/** Candidates for an attempt whose offer has not arrived yet (guest). */
const MAX_FUTURE_ICE = 64;

class WebRtcTransport extends BaseTransport {
  private iceServers: RTCIceServer[];
  private getIceServers?: () => Promise<RTCIceServer[]>;
  private iceTransportPolicy?: "all" | "relay";
  private pc: RTCPeerConnectionLike | null = null;
  private channel: RTCDataChannelLike | null = null;
  private role: "host" | "guest" | null = null;
  /** Current attempt. Host: fixed at connectAsHost. Guest: set by each accepted offer. */
  private attemptId: number | null = null;
  /** Guest: the offer carried an attemptId, so answer and ice carry it too. */
  private useAttemptId = true;
  private remoteReady = false;
  private pendingIce: unknown[] = [];
  private futureIce: { attemptId: number; candidate: unknown }[] = [];
  /** Bumped for every new peer connection; events from older ones are ignored. */
  private pcGen = 0;
  /** A remote description was set on the current peer connection. */
  private pcUsed = false;
  private answerApplied = false;
  private lastAnswer: { type?: string; sdp: string } | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private signalChain: Promise<unknown> = Promise.resolve();

  constructor(opts: CreateTransportOptions) {
    super(opts);
    this.iceServers = opts.iceServers ?? [];
    this.getIceServers = opts.getIceServers;
    this.iceTransportPolicy = opts.iceTransportPolicy;
  }

  // -- peer connection ---------------------------------------------------------

  private async makePc(): Promise<RTCPeerConnectionLike> {
    const Ctor = getRTCPeerConnectionCtor();
    if (!Ctor) {
      throw new P2pError(
        "direct-connect-failed",
        "RTCPeerConnection unavailable in this runtime",
      );
    }
    let servers = this.iceServers;
    if (this.getIceServers) {
      try {
        const fresh = await this.getIceServers();
        if (Array.isArray(fresh) && fresh.length > 0) servers = fresh;
      } catch {
        /* fall back to the static list */
      }
    }
    if (this.closedFlag) {
      throw new P2pError("closed", "Transport closed");
    }
    const gen = ++this.pcGen;
    const config: RTCConfigLike = { iceServers: servers };
    if (this.iceTransportPolicy) config.iceTransportPolicy = this.iceTransportPolicy;
    const pc = new Ctor(config);
    this.pc = pc;
    this.pcUsed = false;
    this.remoteReady = false;
    this.answerApplied = false;
    pc.onicecandidate = (ev) => {
      if (gen !== this.pcGen || this.closedFlag || !ev.candidate) return;
      if (!this.remoteId) return;
      void this.trySend({
        kind: "ice",
        sessionId: this.sessionId,
        fromPeerId: this.peerId,
        toPeerId: this.remoteId,
        body: {
          ...(this.attemptId !== null && this.useAttemptId
            ? { attemptId: this.attemptId }
            : {}),
          candidate: ev.candidate,
        },
      });
    };
    pc.onconnectionstatechange = () => this.onPcState(pc, gen);
    if (this.role === "guest") {
      pc.ondatachannel = (ev) => this.wireChannel(ev.channel, gen);
    }
    return pc;
  }

  /** Close the current peer connection and make its events harmless. */
  private discardPc(): void {
    this.pcGen++;
    this.clearDisconnectTimer();
    const ch = this.channel;
    const pc = this.pc;
    this.channel = null;
    this.pc = null;
    this.pcUsed = false;
    this.remoteReady = false;
    try {
      ch?.close();
    } catch {
      /* ignore */
    }
    try {
      pc?.close();
    } catch {
      /* ignore */
    }
  }

  private wireChannel(ch: RTCDataChannelLike, gen: number): void {
    this.channel = ch;
    ch.onmessage = (ev) => {
      if (gen !== this.pcGen) return;
      if (typeof ev.data === "string") {
        for (const h of this.messageHandlers) h(ev.data);
      }
    };
    ch.onopen = () => {
      if (gen !== this.pcGen) return;
      this.clearDisconnectTimer();
      this.setState("connected");
    };
    ch.onclose = () => {
      if (gen !== this.pcGen) return;
      this.clearDisconnectTimer();
      if (this.state !== "closed") this.setState("closed");
    };
    ch.onerror = () => {
      if (gen !== this.pcGen) return;
      if (this.state === "connecting") this.setState("failed");
    };
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  private onPcState(pc: RTCPeerConnectionLike, gen: number): void {
    if (gen !== this.pcGen || this.closedFlag) return;
    const st = pc.connectionState;
    if (st === "connected") {
      // WebRTC recovered from "disconnected" before the grace period ended.
      if (this.state === "disconnected" && this.channel?.readyState === "open") {
        this.clearDisconnectTimer();
        this.setState("connected");
      }
    } else if (st === "disconnected") {
      if (this.state === "connected") {
        this.setState("disconnected");
        this.clearDisconnectTimer();
        this.disconnectTimer = setTimeout(() => {
          this.disconnectTimer = null;
          if (gen === this.pcGen && this.state === "disconnected") {
            this.setState("closed");
          }
        }, this.graceMs);
      }
    } else if (st === "failed") {
      this.clearDisconnectTimer();
      if (
        this.state === "connecting" ||
        this.state === "connected" ||
        this.state === "disconnected"
      ) {
        this.setState("failed");
      }
    }
  }

  // -- signals -------------------------------------------------------------------

  private enqueueSignal<T>(work: () => Promise<T>): Promise<T> {
    const run = this.signalChain.then(work);
    this.signalChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async flushIce(pc: RTCPeerConnectionLike): Promise<void> {
    this.remoteReady = true;
    const queued = this.pendingIce.splice(0);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        /* late or duplicate candidates are ignored */
      }
    }
  }

  private listenSignals(remotePeerId: string): void {
    if (this.unsub) return;
    this.unsub = this.signalling.onSignal((msg) => {
      if (this.closedFlag) return;
      if (msg.sessionId !== this.sessionId) return;
      if (msg.fromPeerId !== remotePeerId) return;
      if (msg.kind === "answer") this.onAnswer(msg.body);
      else if (msg.kind === "offer") this.onOffer(remotePeerId, msg.body);
      else if (msg.kind === "ice") this.onIce(msg.body);
    });
  }

  /** Host: the guest's answer. */
  private onAnswer(body: unknown): void {
    if (this.role !== "host") return;
    const b = parseSdpBody(body);
    if (!b) return;
    if (b.attemptId === undefined ? !this.legacyIds : b.attemptId !== this.attemptId) {
      return;
    }
    if (this.answerApplied) return;
    this.answerApplied = true;
    const gen = this.pcGen;
    this.enqueueSignal(async () => {
      const pc = this.pc;
      if (!pc || gen !== this.pcGen) return;
      await pc.setRemoteDescription({ type: b.type ?? "answer", sdp: b.sdp });
      await this.flushIce(pc);
    }).catch(() => undefined);
  }

  /** Guest: the host's offer. */
  private onOffer(remotePeerId: string, body: unknown): void {
    if (this.role !== "guest") return;
    const b = parseSdpBody(body);
    if (!b || !this.offerIdsOk(b)) return;
    // A connected link ignores offers: a replayed or stray offer must not
    // tear down a working connection.
    if (this.state === "connected" || this.state === "disconnected") return;
    const att = b.attemptId ?? 0;
    if (this.attemptId !== null && att < this.attemptId) return;
    if (this.attemptId === att) {
      // The host's resend loop. Answer again in case our answer was lost.
      if (this.lastAnswer) {
        void this.trySend(this.answerMessage(remotePeerId, att, this.lastAnswer));
      }
      return;
    }
    // A new attempt: forget everything queued for older ones.
    this.attemptId = att;
    this.useAttemptId = b.attemptId !== undefined;
    this.remoteReady = false;
    this.lastAnswer = null;
    this.pendingIce = this.futureIce
      .filter((f) => f.attemptId === att)
      .map((f) => f.candidate);
    this.futureIce = this.futureIce.filter((f) => f.attemptId > att);
    if (this.state === "failed") this.setState("connecting");
    this.enqueueSignal(async () => {
      if (this.attemptId !== att || this.closedFlag) return;
      let pc = this.pc;
      if (!pc || this.pcUsed) {
        const queued = this.pendingIce;
        this.discardPc();
        pc = await this.makePc();
        this.pendingIce = queued;
        if (this.attemptId !== att || this.closedFlag) return;
      }
      this.pcUsed = true;
      await pc.setRemoteDescription({ type: b.type ?? "offer", sdp: b.sdp });
      if (this.attemptId !== att) return;
      await this.flushIce(pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (this.attemptId !== att || this.closedFlag) return;
      this.lastAnswer = { type: answer.type, sdp: answer.sdp ?? "" };
      await this.trySend(this.answerMessage(remotePeerId, att, this.lastAnswer));
    }).catch(() => undefined);
  }

  private answerMessage(
    remotePeerId: string,
    attemptId: number,
    answer: { type?: string; sdp: string },
  ): P2pSignalMessage {
    return {
      kind: "answer",
      sessionId: this.sessionId,
      fromPeerId: this.peerId,
      toPeerId: remotePeerId,
      body: {
        ...(this.useAttemptId ? { attemptId } : {}),
        type: answer.type,
        sdp: answer.sdp,
      },
    };
  }

  private onIce(body: unknown): void {
    const b = parseIceBody(body);
    if (!b) return;
    let att = b.attemptId;
    if (att === undefined) {
      if (!this.legacyIds) return;
      att = this.attemptId ?? undefined;
    }
    if (att !== undefined) {
      if (this.attemptId === null || att > this.attemptId) {
        // Guest only: the candidate got here before its offer.
        if (this.role === "guest") {
          this.futureIce.push({ attemptId: att, candidate: b.candidate });
          if (this.futureIce.length > MAX_FUTURE_ICE) this.futureIce.shift();
        }
        return;
      }
      if (att < this.attemptId) return;
    } else if (this.role === "guest" && this.attemptId === null) {
      // Legacy guest, candidate before the offer.
      this.pendingIce.push(b.candidate);
      return;
    }
    if (!this.remoteReady) {
      this.pendingIce.push(b.candidate);
      return;
    }
    const gen = this.pcGen;
    this.enqueueSignal(async () => {
      const pc = this.pc;
      if (!pc || gen !== this.pcGen) return;
      try {
        await pc.addIceCandidate(b.candidate);
      } catch {
        /* late or duplicate candidates are ignored */
      }
    }).catch(() => undefined);
  }

  // -- connecting ---------------------------------------------------------------

  async connectAsHost(remotePeerId: string, opts: ConnectAsHostOptions = {}): Promise<void> {
    this.setState("connecting");
    this.role = "host";
    this.remoteId = remotePeerId;
    this.attemptId = opts.attemptId ?? Date.now();
    this.requestId = opts.requestId;
    this.listenSignals(remotePeerId);
    const attemptId = this.attemptId;
    let offerBody: Record<string, unknown>;
    try {
      offerBody = await this.enqueueSignal(async () => {
        const pc = await this.makePc();
        const ch = pc.createDataChannel("pkc-p2p", { ordered: true });
        this.wireChannel(ch, this.pcGen);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        return {
          attemptId,
          ...(this.requestId ? { requestId: this.requestId } : {}),
          type: offer.type,
          sdp: offer.sdp,
        };
      });
    } catch (err) {
      if (this.state !== "closed") this.setState("failed");
      throw err instanceof P2pError
        ? err
        : new P2pError("direct-connect-failed", "could not connect directly");
    }
    await this.hostConnectLoop(() =>
      this.trySend({
        kind: "offer",
        sessionId: this.sessionId,
        fromPeerId: this.peerId,
        toPeerId: remotePeerId,
        body: offerBody,
      }),
    );
    this.finishConnect();
  }

  armGuest(remotePeerId: string, opts: ArmGuestOptions = {}): void {
    if (this.role === "guest" && this.remoteId === remotePeerId) return;
    this.setState("connecting");
    this.role = "guest";
    this.remoteId = remotePeerId;
    this.requestId = opts.requestId;
    this.listenSignals(remotePeerId);
    this.enqueueSignal(() => this.makePc()).catch(() => {
      if (this.state !== "closed") this.setState("failed");
    });
  }

  send(raw: string): void {
    if (!this.channel || this.channel.readyState !== "open") {
      throw new P2pError("not-connected", "Data channel not open");
    }
    this.channel.send(raw);
  }

  killForTests(_opts: { notifyPeer?: boolean } = {}): void {
    this.channel?.close();
    this.pc?.close();
    this.setState("closed");
  }

  close(): void {
    this.closedFlag = true;
    this.unsub?.();
    this.unsub = null;
    this.clearDisconnectTimer();
    this.pcGen++;
    const ch = this.channel;
    const pc = this.pc;
    this.channel = null;
    this.pc = null;
    this.remoteReady = false;
    this.pendingIce = [];
    this.futureIce = [];
    try {
      ch?.close();
    } catch {
      /* ignore */
    }
    try {
      pc?.close();
    } catch {
      /* ignore */
    }
    this.setState("closed");
  }
}

export function createTransport(opts: CreateTransportOptions): P2pTransport {
  const kind =
    opts.kind ??
    (getRTCPeerConnectionCtor() ? "webrtc" : "memory");
  if (kind === "memory") return new MemoryTransport(opts);
  return new WebRtcTransport(opts);
}
