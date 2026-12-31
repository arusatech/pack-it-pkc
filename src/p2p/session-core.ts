import { P2P_DEFAULTS, type P2pLimits } from "./defaults.js";
import { P2pError } from "./errors.js";
import {
  SeqIssuer,
  SeqTracker,
  decodeEnvelope,
  encodeEnvelope,
  sanitizeDisplayName,
  type P2pEnvelope,
} from "./messages.js";
import type { P2pRules, P2pRulesEvent } from "./rules.js";
import type { P2pSignalMessage, P2pSignalling } from "./signalling.js";
import {
  createTransport,
  type P2pTransport,
  type P2pTransportState,
} from "./transport.js";
import type {
  CreateP2pHostOptions,
  JoinP2pSessionOptions,
  P2pInvite,
  P2pMode,
  P2pPlayer,
  P2pRole,
  P2pSession,
  P2pSessionEvents,
  P2pStatus,
} from "./types.js";

function randomId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${rand}`;
}

/**
 * Refuse ids that every message would carry and every peer would reject.
 * packId and peerId: 1 to 256 characters. sessionId: 1 to 128. Runs before the
 * session subscribes to anything.
 */
function checkHostIds(opts: CreateP2pHostOptions): void {
  const check = (name: string, value: unknown, max: number, required: boolean) => {
    if (value === undefined && !required) return;
    if (typeof value !== "string" || value.length < 1 || value.length > max) {
      throw new P2pError("protocol", `${name} must be 1 to ${max} characters`);
    }
  };
  check("packId", opts.packId, 256, true);
  check("peerId", opts.peerId, 256, false);
  check("sessionId", opts.sessionId, 128, false);
}

function hashTicketSeed(s: string): string {
  // Lightweight fingerprint — not a security boundary; host app can replace.
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

type PeerLink = {
  peerId: string;
  displayName: string;
  transport: P2pTransport;
  seat: number;
  missedPings: number;
  alive: boolean;
};

export class P2pSessionImpl implements P2pSession {
  role: P2pRole;
  mode: P2pMode;
  status: P2pStatus = "idle";
  sessionId: string;
  private packId: string;
  private gameId: string;
  private game: "chess" | "cards";
  private maxPlayers: number;
  private displayName: string;
  private peerId: string;
  private signalling: P2pSignalling;
  private events: P2pSessionEvents;
  private iceServers;
  private getIceServers?: () => Promise<RTCIceServer[]>;
  private iceTransportPolicy?: "all" | "relay";
  private lastAttemptId = 0;
  private transportKind: "webrtc" | "memory";
  private memoryHubId: string;
  private rules: P2pRules;
  private limits: P2pLimits;
  private playersInternal: P2pPlayer[] = [];
  private links = new Map<string, PeerLink>();
  private seqOut = new SeqIssuer();
  private seqIn = new SeqTracker();
  private unsubSignal: (() => void) | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private activeTicket: string | null = null;
  private ticketExpires = 0;
  private fingerprint: string;
  private inviteTtlMs: number;
  private gameStarted = false;
  private closed = false;
  /** Guest: host peer id */
  private hostPeerId: string | null = null;
  private guestTransport: P2pTransport | null = null;

  constructor(
    role: P2pRole,
    opts: CreateP2pHostOptions | JoinP2pSessionOptions,
    invite: P2pInvite | undefined,
    rules: P2pRules,
    limits?: Partial<P2pLimits>,
  ) {
    if (role === "host") checkHostIds(opts as CreateP2pHostOptions);
    this.rules = rules;
    this.limits = { ...P2P_DEFAULTS, ...limits };
    this.role = role;
    this.events = opts.onEvent ?? {};
    this.signalling = opts.signalling;
    this.displayName = sanitizeDisplayName(opts.displayName);
    this.peerId = opts.peerId ?? randomId(role === "host" ? "host" : "guest");
    this.iceServers = opts.iceServers;
    this.getIceServers = opts.getIceServers;
    this.iceTransportPolicy = opts.iceTransportPolicy;
    this.transportKind = opts.transportKind ?? "memory";
    this.memoryHubId = opts.memoryHubId ?? "default";

    if (role === "host") {
      const h = opts as CreateP2pHostOptions;
      this.packId = h.packId;
      this.game = h.game;
      this.maxPlayers = Math.min(
        Math.max(2, h.maxPlayers | 0),
        this.limits.maxGroupPlayers,
      );
      this.mode = this.maxPlayers <= 2 ? "duel" : "group";
      if (this.rules.fixedPlayers !== undefined) {
        this.maxPlayers = this.rules.fixedPlayers;
        this.mode = this.maxPlayers <= 2 ? "duel" : "group";
      }
      this.sessionId = randomId("sess");
      this.gameId = h.packId;
      this.inviteTtlMs = h.inviteTtlMs ?? this.limits.inviteTtlMs;
      this.fingerprint = h.fingerprint ?? hashTicketSeed(this.peerId + this.sessionId);
      this.playersInternal = [{ peerId: this.peerId, displayName: this.displayName }];
      this.setStatus("waiting");
      this.unsubSignal = this.signalling.onSignal((m) => this.onHostSignal(m));
      this.startPingLoop();
    } else {
      const inv = invite!;
      this.packId = inv.packId;
      this.game = inv.game;
      this.maxPlayers = inv.maxPlayers;
      this.mode = inv.mode;
      this.sessionId = inv.sessionId;
      this.gameId = inv.packId;
      this.hostPeerId = inv.hostPeerId;
      this.inviteTtlMs = this.limits.inviteTtlMs;
      this.fingerprint = inv.fingerprint;
      this.playersInternal = [{ peerId: this.peerId, displayName: this.displayName }];
      this.setStatus("connecting");
      this.unsubSignal = this.signalling.onSignal((m) => this.onGuestSignal(m));
      this.armGuestTransport();
      void this.guestStart(inv);
    }
  }

  get players(): P2pPlayer[] {
    return [...this.playersInternal];
  }

  getFen(): string {
    return this.rules.position();
  }

  getMoves(): string[] {
    return this.rules.history();
  }

  createInvite(): P2pInvite {
    if (this.role !== "host") {
      throw new P2pError("protocol", "Only host can create invites");
    }
    if (this.closed) throw new P2pError("closed", "Session closed");
    if (this.playersInternal.length >= this.maxPlayers) {
      throw new P2pError("session-full", "Session is full");
    }
    if (this.mode === "group" && this.gameStarted) {
      throw new P2pError("game-started", "Group refuses joins after start");
    }
    this.activeTicket = randomId("tkt");
    this.ticketExpires = Date.now() + this.inviteTtlMs;
    const invite: P2pInvite = {
      packId: this.packId,
      game: this.game,
      mode: this.mode,
      maxPlayers: this.maxPlayers,
      hostPeerId: this.peerId,
      sessionId: this.sessionId,
      ticket: this.activeTicket,
      fingerprint: this.fingerprint,
      expiresAt: this.ticketExpires,
    };
    this.events.onInvite?.(invite);
    void this.signalling.sendSignal({
      kind: "invite",
      sessionId: this.sessionId,
      fromPeerId: this.peerId,
      body: invite,
    });
    return invite;
  }

  sendMove(san: string): void {
    if (this.rules.wireType !== "move" || !this.rules.fromMoveInput) {
      throw new P2pError("protocol", "sendMove is for chess; use sendAction");
    }
    if (this.status !== "connected" && this.status !== "paused") {
      throw new P2pError("not-connected", "Not connected");
    }
    const action = this.rules.fromMoveInput(san);
    if (this.role === "host") {
      this.hostApplyAndRelay(this.peerId, action);
      return;
    }
    this.sendToHost({
      type: "move",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
      payload: this.rules.toWire(action),
    });
  }

  sendAction(action: unknown): void {
    if (this.status !== "connected" && this.status !== "paused") {
      throw new P2pError("not-connected", "Not connected");
    }
    const owned = this.rules.wireType === "action";
    if (this.role === "host") {
      if (owned) this.hostApplyAndRelay(this.peerId, action);
      else this.hostApplyAndRelayAction(this.peerId, action);
      return;
    }
    this.sendToHost({
      type: "action",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
      payload: owned ? this.rules.toWire(action) : { action },
    });
  }

  resign(): void {
    const env: P2pEnvelope = {
      type: "resign",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
    };
    this.broadcastOrHost(env);
    this.gameStarted = true;
  }

  offerDraw(): void {
    this.broadcastOrHost({
      type: "draw-offer",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
    });
  }

  replyDraw(accept: boolean): void {
    this.broadcastOrHost({
      type: "draw-reply",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
      payload: { accept },
    });
  }

  requestSync(): void {
    if (this.role === "host") {
      this.events.onSync?.(this.rules.snapshot());
      return;
    }
    this.sendToHost({
      type: "sync-request",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      const bye: P2pEnvelope = {
        type: "bye",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
      };
      this.broadcastOrHost(bye);
    } catch {
      /* ignore */
    }
    this.teardown();
    this.setStatus("closed");
    if (this.role === "host") {
      this.events.onPeerLeft?.();
    }
  }

  /** Test helper: drop a peer's data channel. */
  killPeerChannelForTests(peerId?: string): void {
    if (this.role === "guest") {
      this.guestTransport?.killForTests();
      this.setStatus("paused");
      return;
    }
    const id = peerId ?? [...this.links.keys()][0];
    if (!id) return;
    this.links.get(id)?.transport.killForTests();
  }

  /** Increasing across restarts: never below the current time. */
  private nextAttemptId(): number {
    this.lastAttemptId = Math.max(this.lastAttemptId + 1, Date.now());
    return this.lastAttemptId;
  }

  private setStatus(s: P2pStatus): void {
    this.status = s;
    this.events.onStatus?.(s);
  }

  private teardown(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.unsubSignal?.();
    this.unsubSignal = null;
    for (const link of this.links.values()) link.transport.close();
    this.links.clear();
    this.guestTransport?.close();
    this.guestTransport = null;
  }

  private startPingLoop(): void {
    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      for (const [id, link] of this.links) {
        if (!link.alive) continue;
        try {
          this.sendRaw(link.transport, {
            type: "ping",
            sessionId: this.sessionId,
            seq: this.seqOut.issue(),
            gameId: this.gameId,
            fromPeerId: this.peerId,
          });
          link.missedPings += 1;
          if (link.missedPings > this.limits.missLimit) {
            this.dropPeer(id, "timeout");
          }
        } catch {
          link.missedPings += 1;
        }
      }
      if (this.role === "guest" && this.guestTransport?.state === "connected") {
        try {
          this.sendRaw(this.guestTransport, {
            type: "ping",
            sessionId: this.sessionId,
            seq: this.seqOut.issue(),
            gameId: this.gameId,
            fromPeerId: this.peerId,
          });
        } catch {
          /* ignore */
        }
      }
    }, this.limits.pingMs);
  }

  private dropPeer(peerId: string, reason: string): void {
    const link = this.links.get(peerId);
    if (!link) return;
    this.links.delete(peerId);
    link.alive = false;
    try {
      link.transport.close();
    } catch {
      /* ignore */
    }
    this.playersInternal = this.playersInternal.filter((p) => p.peerId !== peerId);
    this.events.onPlayerLeft?.(peerId);
    if (this.mode === "duel" && !this.closed) {
      this.setStatus("paused");
      this.events.onPeerLeft?.();
    }
    void reason;
  }

  private armGuestTransport(): void {
    if (this.guestTransport || !this.hostPeerId) return;
    const transport = createTransport({
      localPeerId: this.peerId,
      sessionId: this.sessionId,
      signalling: this.signalling,
      iceServers: this.iceServers,
      getIceServers: this.getIceServers,
      iceTransportPolicy: this.iceTransportPolicy,
      disconnectGraceMs: this.limits.disconnectGraceMs,
      offerResendMs: this.limits.offerResendMs,
      connectTimeoutMs: this.limits.connectTimeoutMs,
      kind: this.transportKind,
      memoryHubId: this.memoryHubId,
    });
    this.guestTransport = transport;
    transport.onMessage((raw) => this.onGuestChannelMessage(raw));
    transport.onState((st) => {
      if (st === "closed" || st === "failed") {
        this.setStatus(st === "failed" ? "error" : "paused");
        if (st === "failed") {
          this.events.onError?.(
            new P2pError("direct-connect-failed", "could not connect directly"),
          );
        } else {
          this.events.onPeerLeft?.();
        }
      }
    });
    transport.armGuest(this.hostPeerId);
  }

  private async guestStart(invite: P2pInvite): Promise<void> {
    if (Date.now() > invite.expiresAt) {
      const err = new P2pError("invite-expired", "Invite expired");
      this.events.onError?.(err);
      this.setStatus("error");
      return;
    }
    await this.signalling.sendSignal({
      kind: "join-request",
      sessionId: invite.sessionId,
      fromPeerId: this.peerId,
      toPeerId: invite.hostPeerId,
      body: {
        ticket: invite.ticket,
        displayName: this.displayName,
        fingerprint: invite.fingerprint,
      },
    });
  }

  private onHostSignal(msg: P2pSignalMessage): void {
    if (msg.sessionId !== this.sessionId) return;
    if (msg.kind === "join-request") {
      void this.handleJoinRequest(msg);
    }
  }

  private onGuestSignal(msg: P2pSignalMessage): void {
    if (msg.sessionId !== this.sessionId) return;
    if (msg.kind === "join-ok") {
      void this.handleJoinOk(msg);
    } else if (msg.kind === "join-reject") {
      const body = msg.body as { reason?: string };
      const err = new P2pError(
        body.reason === "session-full"
          ? "session-full"
          : body.reason === "game-started"
            ? "game-started"
            : body.reason === "invite-expired"
              ? "invite-expired"
              : "invite-rejected",
        body.reason ?? "Join rejected",
      );
      this.events.onError?.(err);
      this.setStatus("error");
    }
  }

  private async handleJoinRequest(msg: P2pSignalMessage): Promise<void> {
    const body = msg.body as {
      ticket?: string;
      displayName?: string;
      ready?: boolean;
    };
    const guestId = msg.fromPeerId;
    // Transport-layer re-offer probes use { ready: true } without a ticket.
    if (body?.ready === true && !body.ticket) return;

    const reject = async (reason: string) => {
      await this.signalling.sendSignal({
        kind: "join-reject",
        sessionId: this.sessionId,
        fromPeerId: this.peerId,
        toPeerId: guestId,
        body: { reason },
      });
    };

    if (!this.activeTicket || body.ticket !== this.activeTicket) {
      await reject("invite-rejected");
      return;
    }
    if (Date.now() > this.ticketExpires) {
      await reject("invite-expired");
      return;
    }
    if (this.playersInternal.length >= this.maxPlayers) {
      await reject("session-full");
      return;
    }
    if (this.mode === "group" && this.gameStarted) {
      await reject("game-started");
      return;
    }
    if (this.links.has(guestId)) {
      await reject("invite-rejected");
      return;
    }

    const displayName =
      typeof body.displayName === "string" && body.displayName.trim()
        ? body.displayName.trim()
        : guestId;

    await this.signalling.sendSignal({
      kind: "join-ok",
      sessionId: this.sessionId,
      fromPeerId: this.peerId,
      toPeerId: guestId,
      body: { hostPeerId: this.peerId },
    });

    // One-time ticket for duel; group can mint a new invite for next seat.
    if (this.mode === "duel") {
      this.activeTicket = null;
    }

    const transport = createTransport({
      localPeerId: this.peerId,
      sessionId: this.sessionId,
      signalling: this.signalling,
      iceServers: this.iceServers,
      getIceServers: this.getIceServers,
      iceTransportPolicy: this.iceTransportPolicy,
      disconnectGraceMs: this.limits.disconnectGraceMs,
      offerResendMs: this.limits.offerResendMs,
      connectTimeoutMs: this.limits.connectTimeoutMs,
      kind: this.transportKind,
      memoryHubId: this.memoryHubId,
    });

    const seat = this.playersInternal.length; // host is seat 0
    try {
      this.setStatus("connecting");
      await transport.connectAsHost(guestId, { attemptId: this.nextAttemptId() });
    } catch (err) {
      this.events.onError?.(
        err instanceof Error
          ? err
          : new P2pError("direct-connect-failed", "could not connect directly"),
      );
      this.setStatus("error");
      return;
    }

    const link: PeerLink = {
      peerId: guestId,
      displayName,
      transport,
      seat,
      missedPings: 0,
      alive: true,
    };
    this.links.set(guestId, link);
    this.playersInternal.push({ peerId: guestId, displayName });
    transport.onMessage((raw) => this.onHostChannelMessage(guestId, raw));
    transport.onState((st) => this.onLinkState(guestId, st));

    this.sendRaw(transport, {
      type: "welcome",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
      payload: {
        players: this.playersInternal,
        seat,
        state: this.rules.snapshot(),
      },
    });

    this.events.onPlayerJoined?.(guestId, displayName);
    this.setStatus("connected");
  }

  private async handleJoinOk(msg: P2pSignalMessage): Promise<void> {
    const hostId = this.hostPeerId!;
    if (msg.fromPeerId !== hostId) return;
    this.armGuestTransport();
    const transport = this.guestTransport;
    if (!transport) return;
    try {
      await transport.connectAsGuest(hostId);
    } catch (err) {
      this.events.onError?.(
        err instanceof Error
          ? err
          : new P2pError("direct-connect-failed", "could not connect directly"),
      );
      this.setStatus("error");
      return;
    }
    this.sendRaw(transport, {
      type: "hello",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
      payload: { displayName: this.displayName },
    });
    this.requestSync();
    this.setStatus("connected");
    this.startPingLoop();
  }

  private onLinkState(peerId: string, st: P2pTransportState): void {
    if (st === "closed" || st === "failed") {
      this.dropPeer(peerId, st);
    }
  }

  private onHostChannelMessage(fromPeerId: string, raw: string): void {
    let env: P2pEnvelope;
    try {
      env = decodeEnvelope(raw);
    } catch (err) {
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (env.sessionId !== this.sessionId) return;
    if (env.type !== "ping" && env.type !== "pong" && env.type !== "ack") {
      if (!this.seqIn.accept(fromPeerId, env.seq)) return;
    }
    const link = this.links.get(fromPeerId);
    if (link && env.type === "pong") {
      link.missedPings = 0;
      return;
    }
    if (env.type === "ping") {
      this.sendRaw(this.links.get(fromPeerId)!.transport, {
        type: "pong",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
      });
      return;
    }
    if (env.type === this.rules.wireType) {
      const parsed = this.rules.parse(env.payload);
      if (!parsed) return;
      try {
        this.hostApplyAndRelay(fromPeerId, parsed.action);
      } catch (err) {
        if (this.rules.wireType === "move") {
          this.sendRaw(this.links.get(fromPeerId)!.transport, {
            type: "error",
            sessionId: this.sessionId,
            seq: this.seqOut.issue(),
            gameId: this.gameId,
            fromPeerId: this.peerId,
            payload: {
              kind: "illegal-move",
              message: err instanceof Error ? err.message : "illegal move",
            },
          });
        }
        this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
      return;
    }
    if (env.type === "move") return;
    if (env.type === "action") {
      const action = (env.payload as { action?: unknown })?.action;
      try {
        this.hostApplyAndRelayAction(fromPeerId, action);
      } catch (err) {
        this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
      return;
    }
    if (env.type === "sync-request") {
      this.sendRaw(this.links.get(fromPeerId)!.transport, {
        type: "sync-state",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
        payload: this.rules.snapshot(),
      });
      return;
    }
    if (env.type === "bye") {
      this.dropPeer(fromPeerId, "bye");
      return;
    }
    if (env.type === "resign" || env.type === "draw-offer" || env.type === "draw-reply") {
      this.relayToOthers(fromPeerId, env);
    }
  }

  private onGuestChannelMessage(raw: string): void {
    let env: P2pEnvelope;
    try {
      env = decodeEnvelope(raw);
    } catch (err) {
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (env.sessionId !== this.sessionId) return;
    if (env.type !== "ping" && env.type !== "pong" && env.type !== "ack") {
      if (!this.seqIn.accept(env.fromPeerId, env.seq)) return;
    }
    if (env.type === "ping") {
      this.sendRaw(this.guestTransport!, {
        type: "pong",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
      });
      return;
    }
    if (env.type === "welcome") {
      const payload = env.payload as {
        players?: P2pPlayer[];
        state?: { fen: string; moves: string[] };
      };
      if (payload.players) this.playersInternal = payload.players;
      if (payload.state) {
        this.rules.load(payload.state);
        this.events.onSync?.(payload.state);
      }
      return;
    }
    if (env.type === "sync-state") {
      const state = env.payload as { fen: string; moves: string[] };
      this.rules.load(state);
      this.events.onSync?.(state);
      return;
    }
    if (env.type === this.rules.wireType) {
      try {
        const r = this.rules.applyEcho(env.payload);
        if (r.kind === "applied") {
          this.gameStarted = true;
          this.emitRulesEvent(r.event, env.fromPeerId);
        } else if (r.kind === "gap") {
          this.requestSync();
        }
      } catch (err) {
        this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
      return;
    }
    if (env.type === "move") return;
    if (env.type === "action") {
      const action = (env.payload as { action?: unknown })?.action;
      this.gameStarted = true;
      this.events.onPeerAction?.(action, env.fromPeerId);
      return;
    }
    if (env.type === "error") {
      const p = env.payload as { message?: string; kind?: string };
      this.events.onError?.(
        new P2pError(
          p.kind === "illegal-move" ? "illegal-move" : "protocol",
          p.message ?? "Peer error",
        ),
      );
      return;
    }
    if (env.type === "bye") {
      this.setStatus("paused");
      this.events.onPeerLeft?.();
      this.events.onError?.(new P2pError("host-left", "Host left; game ended"));
    }
  }

  /**
   * Host: let the rules plug-in validate and apply an action, then echo the
   * result to every guest (including the sender), in host order.
   * Seat 0 is the host; a guest's seat comes from its link.
   */
  private hostApplyAndRelay(fromPeerId: string, action: unknown): void {
    const seat =
      fromPeerId === this.peerId ? 0 : (this.links.get(fromPeerId)?.seat ?? -1);
    const res = this.rules.apply(action, seat);
    if (!res.ok) {
      throw new P2pError(res.kind ?? "illegal-move", res.reason);
    }
    this.gameStarted = true;
    const env: P2pEnvelope = {
      type: this.rules.wireType,
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId,
      payload: res.echo,
    };
    this.relayToAllGuests(env);
    // The host UI already knows its own action; only surface peers' actions.
    if (fromPeerId !== this.peerId) {
      this.emitRulesEvent(res.event, fromPeerId);
    }
  }

  private emitRulesEvent(event: P2pRulesEvent, fromPeerId: string): void {
    if (event.type === "move") {
      if (event.detail) this.events.onPeerMove?.(event.san, fromPeerId, event.detail);
      else this.events.onPeerMove?.(event.san, fromPeerId);
    } else {
      this.events.onPeerAction?.(event.action, fromPeerId);
    }
  }

  private hostApplyAndRelayAction(fromPeerId: string, action: unknown): void {
    // v1 cards: no rules engine yet — host accepts and relays in order.
    // Refuse empty joins after start is handled at join; actions mark started.
    if (action === undefined) {
      throw new P2pError("illegal-action", "Empty action");
    }
    this.gameStarted = true;
    const env: P2pEnvelope = {
      type: "action",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId,
      payload: { action },
    };
    // Every guest sees every action in host-validated order (incl. originator).
    this.relayToAllGuests(env);
    // Host UI already knows its own sendAction; only surface peer actions.
    if (fromPeerId !== this.peerId) {
      this.events.onPeerAction?.(action, fromPeerId);
    }
  }

  private relayToOthers(exceptPeerId: string, env: P2pEnvelope): void {
    for (const [id, link] of this.links) {
      if (id === exceptPeerId) continue;
      try {
        this.sendRaw(link.transport, env);
      } catch {
        /* ignore */
      }
    }
  }

  private relayToAllGuests(env: P2pEnvelope): void {
    for (const link of this.links.values()) {
      try {
        this.sendRaw(link.transport, env);
      } catch {
        /* ignore */
      }
    }
  }

  private broadcastOrHost(env: P2pEnvelope): void {
    if (this.role === "host") {
      for (const link of this.links.values()) {
        try {
          this.sendRaw(link.transport, env);
        } catch {
          /* ignore */
        }
      }
      return;
    }
    this.sendToHost(env);
  }

  private sendToHost(env: P2pEnvelope): void {
    if (!this.guestTransport || this.guestTransport.state !== "connected") {
      throw new P2pError("not-connected", "Not connected to host");
    }
    this.sendRaw(this.guestTransport, env);
  }

  private sendRaw(transport: P2pTransport, env: P2pEnvelope): void {
    transport.send(encodeEnvelope(env));
  }
}
