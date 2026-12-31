/**
 * Transport: RTCPeerConnection + reliable ordered RTCDataChannel,
 * or an in-memory pipe for Node/Vitest loopback (no WebRTC in Node).
 *
 * No TURN. If ICE fails, surface direct-connect-failed.
 */

import { P2pError } from "./errors.js";
import type { P2pSignalMessage, P2pSignalling } from "./signalling.js";
import type { RTCIceServer } from "./types.js";

export type P2pTransportState = "idle" | "connecting" | "connected" | "closed" | "failed";

export interface P2pTransport {
  readonly peerId: string;
  readonly state: P2pTransportState;
  connectAsHost(remotePeerId: string): Promise<void>;
  /** Listen for the host offer before join-ok, so a one-shot SDP is not missed. */
  armGuest(remotePeerId: string): void;
  connectAsGuest(remotePeerId: string): Promise<void>;
  send(raw: string): void;
  onMessage(handler: (raw: string) => void): void;
  onState(handler: (state: P2pTransportState) => void): void;
  /** Simulate channel drop (tests). */
  killForTests(): void;
  close(): void;
}

export type CreateTransportOptions = {
  localPeerId: string;
  sessionId: string;
  signalling: P2pSignalling;
  iceServers?: RTCIceServer[];
  kind?: "webrtc" | "memory";
  memoryHubId?: string;
};

// --- Memory transport (Vitest) ------------------------------------------------

type MemoryPipe = {
  a: string;
  b: string;
  handlers: Map<string, Set<(raw: string) => void>>;
  closed: boolean;
};

const memoryHubs = new Map<string, Map<string, MemoryPipe>>();

function memoryKey(hubId: string, sessionId: string, peerA: string, peerB: string): string {
  const [x, y] = [peerA, peerB].sort();
  return `${hubId}|${sessionId}|${x}|${y}`;
}

function getOrCreatePipe(
  hubId: string,
  sessionId: string,
  a: string,
  b: string,
): MemoryPipe {
  let hub = memoryHubs.get(hubId);
  if (!hub) {
    hub = new Map();
    memoryHubs.set(hubId, hub);
  }
  const key = memoryKey(hubId, sessionId, a, b);
  let pipe = hub.get(key);
  if (!pipe) {
    pipe = { a, b, handlers: new Map(), closed: false };
    hub.set(key, pipe);
  }
  return pipe;
}

/** Clear all memory pipes (test helper). */
export function resetMemoryTransports(): void {
  memoryHubs.clear();
}

class MemoryTransport implements P2pTransport {
  readonly peerId: string;
  state: P2pTransportState = "idle";
  private sessionId: string;
  private signalling: P2pSignalling;
  private hubId: string;
  private remoteId: string | null = null;
  private pipe: MemoryPipe | null = null;
  private messageHandlers = new Set<(raw: string) => void>();
  private stateHandlers = new Set<(s: P2pTransportState) => void>();
  private unsub: (() => void) | null = null;

  constructor(opts: CreateTransportOptions) {
    this.peerId = opts.localPeerId;
    this.sessionId = opts.sessionId;
    this.signalling = opts.signalling;
    this.hubId = opts.memoryHubId ?? "default";
  }

  private setState(s: P2pTransportState): void {
    if (this.state === s) return;
    this.state = s;
    for (const h of this.stateHandlers) h(s);
  }

  private attachPipe(remotePeerId: string): void {
    this.remoteId = remotePeerId;
    this.pipe = getOrCreatePipe(this.hubId, this.sessionId, this.peerId, remotePeerId);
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
    this.setState("connected");
  }

  async connectAsHost(remotePeerId: string): Promise<void> {
    this.setState("connecting");
    this.unsub = this.signalling.onSignal((msg) => {
      if (msg.sessionId !== this.sessionId) return;
      if (msg.fromPeerId !== remotePeerId) return;
      if (msg.kind === "answer") {
        this.attachPipe(remotePeerId);
      }
      // Guest asks to re-offer after racing past the first SDP.
      if (msg.kind === "join-request") {
        void this.signalling.sendSignal({
          kind: "offer",
          sessionId: this.sessionId,
          fromPeerId: this.peerId,
          toPeerId: remotePeerId,
          body: { sdp: "memory-offer" },
        });
      }
    });
    for (let i = 0; i < 40 && this.state !== "connected"; i++) {
      await this.signalling.sendSignal({
        kind: "offer",
        sessionId: this.sessionId,
        fromPeerId: this.peerId,
        toPeerId: remotePeerId,
        body: { sdp: "memory-offer" },
      });
      await sleep(25);
    }
    if (this.state !== "connected") {
      this.setState("failed");
      throw new P2pError("direct-connect-failed", "could not connect directly");
    }
  }

  armGuest(remotePeerId: string): void {
    if (this.unsub) return;
    this.setState("connecting");
    this.unsub = this.signalling.onSignal((msg) => {
      if (msg.sessionId !== this.sessionId) return;
      if (msg.kind === "offer" && msg.fromPeerId === remotePeerId) {
        void this.signalling.sendSignal({
          kind: "answer",
          sessionId: this.sessionId,
          fromPeerId: this.peerId,
          toPeerId: remotePeerId,
          body: { sdp: "memory-answer" },
        });
        this.attachPipe(remotePeerId);
      }
    });
  }

  async connectAsGuest(remotePeerId: string): Promise<void> {
    this.armGuest(remotePeerId);
    for (let i = 0; i < 40 && this.state !== "connected"; i++) {
      await this.signalling.sendSignal({
        kind: "join-request",
        sessionId: this.sessionId,
        fromPeerId: this.peerId,
        toPeerId: remotePeerId,
        body: { ready: true },
      });
      await sleep(25);
    }
    if (this.state !== "connected") {
      this.setState("failed");
      throw new P2pError("direct-connect-failed", "could not connect directly");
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

  onMessage(handler: (raw: string) => void): void {
    this.messageHandlers.add(handler);
  }

  onState(handler: (state: P2pTransportState) => void): void {
    this.stateHandlers.add(handler);
  }

  killForTests(): void {
    if (this.pipe) this.pipe.closed = true;
    this.setState("closed");
  }

  close(): void {
    if (this.pipe) this.pipe.closed = true;
    this.unsub?.();
    this.unsub = null;
    this.setState("closed");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitUntil(pred: () => boolean, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (pred()) return resolve();
      if (Date.now() - start > ms) {
        return reject(new P2pError("timeout", "Transport connect timeout"));
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

// --- WebRTC transport ---------------------------------------------------------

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
  | (new (config?: { iceServers?: RTCIceServer[] }) => RTCPeerConnectionLike)
  | null {
  const g = globalThis as {
    RTCPeerConnection?: new (config?: {
      iceServers?: RTCIceServer[];
    }) => RTCPeerConnectionLike;
  };
  return g.RTCPeerConnection ?? null;
}

class WebRtcTransport implements P2pTransport {
  readonly peerId: string;
  state: P2pTransportState = "idle";
  private sessionId: string;
  private signalling: P2pSignalling;
  private iceServers: RTCIceServer[];
  private pc: RTCPeerConnectionLike | null = null;
  private channel: RTCDataChannelLike | null = null;
  private messageHandlers = new Set<(raw: string) => void>();
  private stateHandlers = new Set<(s: P2pTransportState) => void>();
  private unsub: (() => void) | null = null;
  private remoteReady = false;
  private pendingIce: unknown[] = [];
  private signalChain: Promise<void> = Promise.resolve();
  private armedRemoteId: string | null = null;

  constructor(opts: CreateTransportOptions) {
    this.peerId = opts.localPeerId;
    this.sessionId = opts.sessionId;
    this.signalling = opts.signalling;
    this.iceServers = opts.iceServers ?? [];
  }

  private setState(s: P2pTransportState): void {
    if (this.state === s) return;
    this.state = s;
    for (const h of this.stateHandlers) h(s);
  }

  private wireChannel(ch: RTCDataChannelLike): void {
    this.channel = ch;
    ch.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        for (const h of this.messageHandlers) h(ev.data);
      }
    };
    ch.onopen = () => this.setState("connected");
    ch.onclose = () => {
      if (this.state !== "closed") this.setState("closed");
    };
    ch.onerror = () => {
      if (this.state !== "connected") this.setState("failed");
    };
  }

  private createPc(remotePeerId: string): RTCPeerConnectionLike {
    const Ctor = getRTCPeerConnectionCtor();
    if (!Ctor) {
      throw new P2pError(
        "direct-connect-failed",
        "RTCPeerConnection unavailable in this runtime",
      );
    }
    const pc = new Ctor({ iceServers: this.iceServers });
    this.pc = pc;
    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      void this.signalling.sendSignal({
        kind: "ice",
        sessionId: this.sessionId,
        fromPeerId: this.peerId,
        toPeerId: remotePeerId,
        body: { candidate: ev.candidate },
      });
    };
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === "failed" || st === "disconnected") {
        if (this.state === "connecting") this.setState("failed");
        else if (this.state === "connected") this.setState("closed");
      }
    };
    return pc;
  }

  private enqueueSignal(work: () => Promise<void>): void {
    this.signalChain = this.signalChain.then(work).catch(() => undefined);
  }

  private async flushIce(): Promise<void> {
    if (!this.pc) return;
    this.remoteReady = true;
    const queued = this.pendingIce.splice(0);
    for (const candidate of queued) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch {
        /* late or duplicate candidates are ignored */
      }
    }
  }

  private listenSignals(remotePeerId: string): void {
    if (this.unsub) return;
    this.unsub = this.signalling.onSignal((msg) => {
      if (msg.sessionId !== this.sessionId) return;
      if (msg.fromPeerId !== remotePeerId) return;
      if (!this.pc) return;
      if (msg.kind === "answer") {
        const body = msg.body as { sdp?: string; type?: string };
        this.enqueueSignal(async () => {
          await this.pc!.setRemoteDescription({
            type: body.type ?? "answer",
            sdp: body.sdp,
          });
          await this.flushIce();
        });
      } else if (msg.kind === "offer") {
        const body = msg.body as { sdp?: string; type?: string };
        this.enqueueSignal(async () => {
          await this.pc!.setRemoteDescription({
            type: body.type ?? "offer",
            sdp: body.sdp,
          });
          await this.flushIce();
          const answer = await this.pc!.createAnswer();
          await this.pc!.setLocalDescription(answer);
          await this.signalling.sendSignal({
            kind: "answer",
            sessionId: this.sessionId,
            fromPeerId: this.peerId,
            toPeerId: remotePeerId,
            body: { type: answer.type, sdp: answer.sdp },
          });
        });
      } else if (msg.kind === "ice") {
        const body = msg.body as { candidate?: unknown };
        if (!body.candidate) return;
        if (!this.remoteReady) {
          this.pendingIce.push(body.candidate);
          return;
        }
        this.enqueueSignal(async () => {
          try {
            await this.pc!.addIceCandidate(body.candidate);
          } catch {
            /* late or duplicate candidates are ignored */
          }
        });
      }
    });
  }

  async connectAsHost(remotePeerId: string): Promise<void> {
    this.setState("connecting");
    const pc = this.createPc(remotePeerId);
    this.listenSignals(remotePeerId);
    const ch = pc.createDataChannel("pkc-p2p", { ordered: true });
    this.wireChannel(ch);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const offerBody = { type: offer.type, sdp: offer.sdp };
    const started = Date.now();
    while (this.state !== "connected" && this.state !== "failed" && Date.now() - started < 30_000) {
      await this.signalling.sendSignal({
        kind: "offer",
        sessionId: this.sessionId,
        fromPeerId: this.peerId,
        toPeerId: remotePeerId,
        body: offerBody,
      });
      try {
        await waitUntil(() => this.state === "connected" || this.state === "failed", 400);
      } catch {
        /* retry the same offer; the guest may have missed the first SDP */
      }
    }
    if (this.state !== "connected") {
      this.setState("failed");
      throw new P2pError("direct-connect-failed", "could not connect directly");
    }
  }

  armGuest(remotePeerId: string): void {
    if (this.pc && this.armedRemoteId === remotePeerId) return;
    this.setState("connecting");
    const pc = this.createPc(remotePeerId);
    pc.ondatachannel = (ev) => this.wireChannel(ev.channel);
    this.listenSignals(remotePeerId);
    this.armedRemoteId = remotePeerId;
  }

  async connectAsGuest(remotePeerId: string): Promise<void> {
    this.armGuest(remotePeerId);
    await waitUntil(() => this.state === "connected" || this.state === "failed", 30_000);
    if (this.state !== "connected") {
      this.setState("failed");
      throw new P2pError("direct-connect-failed", "could not connect directly");
    }
  }

  send(raw: string): void {
    if (!this.channel || this.channel.readyState !== "open") {
      throw new P2pError("not-connected", "Data channel not open");
    }
    this.channel.send(raw);
  }

  onMessage(handler: (raw: string) => void): void {
    this.messageHandlers.add(handler);
  }

  onState(handler: (state: P2pTransportState) => void): void {
    this.stateHandlers.add(handler);
  }

  killForTests(): void {
    this.channel?.close();
    this.pc?.close();
    this.setState("closed");
  }

  close(): void {
    this.unsub?.();
    this.unsub = null;
    this.channel?.close();
    this.pc?.close();
    this.channel = null;
    this.pc = null;
    this.remoteReady = false;
    this.pendingIce = [];
    this.armedRemoteId = null;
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
