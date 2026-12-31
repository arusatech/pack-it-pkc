import { P2P_DEFAULTS, P2P_PROTOCOL_VERSION, type P2pLimits } from "./defaults.js";
import { P2pError } from "./errors.js";
import {
  SeqIssuer,
  SeqTracker,
  decodeEnvelope,
  encodeEnvelope,
  parseHelloPayload,
  parseJoinRequestBody,
  randomHex,
  sanitizeDisplayName,
  type P2pEnvelope,
} from "./messages.js";
import type { P2pRules, P2pRulesEvent } from "./rules.js";
import { SeatTable, computeHostStatus, type SeatGuest } from "./seats.js";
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

/** The error for a join-reject reason. The message is fixed text, never the host's.
 */
function rejectError(reason: unknown): P2pError {
  switch (reason) {
    case "session-full":
      return new P2pError("session-full", "The match is full");
    case "game-started":
      return new P2pError("game-started", "The game has already started");
    case "invite-expired":
      return new P2pError("invite-expired", "Invite expired");
    case "version-mismatch":
      return new P2pError("version-mismatch", "The host runs another version of this game");
    case "host-unavailable":
      return new P2pError("host-unavailable", "The host is not available");
    case "direct-connect-failed":
      return new P2pError("direct-connect-failed", "could not connect directly");
    default:
      return new P2pError("invite-rejected", "Join rejected");
  }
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

/** A seat held for a guest while WebRTC connects and the guest's hello is awaited. */
type Reservation = {
  id: number;
  seat: number;
  guest: SeatGuest;
  transport: P2pTransport;
  timer: ReturnType<typeof setTimeout>;
  phase: "awaiting-hello" | "linked";
  /** Messages that arrive straight after the hello, replayed once linked. */
  buffered: string[];
  helloSeen: boolean;
  helloPromise: Promise<{ displayName: string }>;
  resolveHello: (h: { displayName: string }) => void;
  rejectHello: (e: Error) => void;
};

/** Remembered request ids are capped so a long match cannot grow them forever. */
const MAX_LINKED_REQUEST_IDS = 256;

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
  /** Host: seats, join queue and links. */
  private seatTable = new SeatTable({ guestSeats: 1, queueMax: 0 });
  /** Host: a duel lost its guest and nobody has been reserved since. */
  private matchEnded = false;
  private reservations = new Map<number, Reservation>();
  private reservationCounter = 0;
  /** Host: request ids that are reserved or queued right now. */
  private activeRequestIds = new Set<string>();
  /** Host: request ids that already produced a link. */
  private linkedRequestIds = new Set<string>();
  /** Guest: id of the current join request. */
  private requestId = "";
  /** Guest: join() ended badly; everything that follows is ignored. */
  private failed = false;
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  private welcomeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Guest: time of the first join-request. */
  private waitT0 = 0;
  private queuedSeen = false;
  private joinOkSeen = false;
  /** Guest: the host confirmed the seat with a welcome. */
  private welcomed = false;
  private helloSentOn: P2pTransport | null = null;
  private lastHint: boolean | null = null;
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
      this.seatTable = new SeatTable({
        guestSeats: this.maxPlayers - 1,
        queueMax: this.limits.queueMax,
      });
      this.refreshStatus();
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
      this.requestId = randomHex(8);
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
      v: P2P_PROTOCOL_VERSION,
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
    if (this.role === "host") this.refreshStatus();
    else this.setStatus("closed");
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
    this.refreshHint();
  }

  /** Host: the one place that decides the status, from the seat table. */
  private refreshStatus(): void {
    if (this.role !== "host") return;
    const next = computeHostStatus(this.seatTable.all(), {
      closed: this.closed,
      matchEnded: this.matchEnded,
    });
    if (next !== this.status) this.setStatus(next);
  }

  private teardown(): void {
    this.clearGuestTimers();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.unsubSignal?.();
    this.unsubSignal = null;
    for (const res of this.reservations.values()) {
      clearTimeout(res.timer);
      res.transport.close();
    }
    this.reservations.clear();
    for (const link of this.links.values()) link.transport.close();
    this.links.clear();
    this.guestTransport?.close();
    this.guestTransport = null;
  }

  private startPingLoop(): void {
    if (this.pingTimer) return;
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
        } catch {
          /* the ping did not go out: it still counts as a miss, below */
        }
        // A ping with no answer and a ping that could not be sent both count,
        // so a link whose sends always fail is dropped like a silent one.
        link.missedPings += 1;
        if (link.missedPings > this.limits.missLimit) {
          this.dropPeer(id, "timeout");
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
    this.seatTable.release(link.seat);
    this.playersInternal = this.playersInternal.filter((p) => p.peerId !== peerId);
    this.events.onPlayerLeft?.(peerId);
    if (this.mode === "duel" && !this.closed) {
      this.matchEnded = true;
    }
    this.refreshStatus();
    if (this.mode === "duel" && !this.closed) {
      this.events.onPeerLeft?.();
    }
    this.promoteQueued();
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
    transport.onMessage((raw) => {
      if (transport === this.guestTransport) this.onGuestChannelMessage(raw);
    });
    transport.onState((st) => {
      if (this.failed || this.closed || transport !== this.guestTransport) return;
      if (st === "connected") {
        // The channel is open: say hello first. The host takes the seat only
        // after it has seen this.
        this.sendHello(transport);
        return;
      }
      if (st === "closed" || st === "failed") {
        if (!this.welcomed) {
          this.fail(new P2pError("direct-connect-failed", "could not connect directly"));
          return;
        }
        // A seated guest lost its link. Reconnecting is added in a later task.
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
    transport.armGuest(this.hostPeerId, { requestId: this.requestId });
  }

  private sendHello(transport: P2pTransport): void {
    if (this.helloSentOn === transport) return;
    this.helloSentOn = transport;
    try {
      this.sendRaw(transport, {
        type: "hello",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
        payload: { displayName: this.displayName },
      });
    } catch {
      /* the welcome limit ends the join if the host never hears us */
    }
  }

  /**
   * Guest: the one way a join ends badly. Order matters: the status is set
   * first, so the specific reason is the last thing the app sees, and the
   * unused connection is closed before it is told.
   */
  private fail(err: P2pError): void {
    if (this.failed || this.closed) return;
    this.failed = true;
    this.setStatus("error");
    this.clearGuestTimers();
    const transport = this.guestTransport;
    this.guestTransport = null;
    try {
      transport?.close();
    } catch {
      /* ignore */
    }
    this.events.onError?.(err);
  }

  private clearGuestTimers(): void {
    if (this.waitTimer) clearTimeout(this.waitTimer);
    if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
    this.waitTimer = null;
    this.welcomeTimer = null;
  }

  private armWaitTimer(ms: number): void {
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.waitTimer = setTimeout(() => {
      this.waitTimer = null;
      this.fail(new P2pError("host-unavailable", "The host did not answer"));
    }, ms);
  }

  /** Guest: should the app keep listening for signals? */
  private refreshHint(): void {
    if (this.role !== "guest") return;
    const needed =
      !this.failed &&
      !this.closed &&
      (this.status === "connecting" || this.status === "reconnecting");
    if (needed !== this.lastHint) {
      this.lastHint = needed;
      this.events.onSignallingNeeded?.(needed);
    }
  }

  private async guestStart(invite: P2pInvite): Promise<void> {
    if (Date.now() > invite.expiresAt) {
      this.fail(new P2pError("invite-expired", "Invite expired"));
      return;
    }
    // Old chess hosts relay moves without checking them.
    if (this.rules.requiresV2 && (invite.v === undefined || invite.v < P2P_PROTOCOL_VERSION)) {
      this.fail(new P2pError("version-mismatch", "The host runs an older version of this game"));
      return;
    }
    this.waitT0 = Date.now();
    this.armWaitTimer(this.limits.guestWaitMs);
    try {
      await this.signalling.sendSignal({
        kind: "join-request",
        sessionId: invite.sessionId,
        fromPeerId: this.peerId,
        toPeerId: invite.hostPeerId,
        body: {
          ticket: invite.ticket,
          displayName: this.displayName,
          fingerprint: invite.fingerprint,
          v: P2P_PROTOCOL_VERSION,
          requestId: this.requestId,
        },
      });
    } catch {
      /* the wait timer ends the join if the host never answers */
    }
  }
  private onHostSignal(msg: P2pSignalMessage): void {
    if (this.closed) return;
    if (msg.sessionId !== this.sessionId) return;
    if (msg.kind === "join-request") {
      try {
        this.handleJoinRequest(msg);
      } catch {
        this.events.onError?.(new P2pError("protocol", "Could not handle a join request"));
      }
    }
  }

  private onGuestSignal(msg: P2pSignalMessage): void {
    if (this.failed || this.closed || this.welcomed) return;
    if (msg.sessionId !== this.sessionId) return;
    if (msg.fromPeerId !== this.hostPeerId) return;
    if (msg.kind !== "join-ok" && msg.kind !== "join-queued" && msg.kind !== "join-reject") {
      return;
    }
    // Only a reply to this guest's own, current request counts: the app's
    // mailbox may replay older replies.
    const body = msg.body as { requestId?: unknown; reason?: unknown } | null;
    if (typeof body !== "object" || body === null) return;
    if (body.requestId !== this.requestId) return;

    if (msg.kind === "join-queued") {
      // Once, and only while we are still waiting for an answer.
      if (this.joinOkSeen || this.queuedSeen || !this.waitTimer) return;
      this.queuedSeen = true;
      const deadline = this.waitT0 + this.limits.guestQueuedWaitMs;
      this.armWaitTimer(Math.max(0, deadline - Date.now()));
    } else if (msg.kind === "join-ok") {
      if (this.joinOkSeen) return;
      this.joinOkSeen = true;
      if (this.waitTimer) clearTimeout(this.waitTimer);
      this.waitTimer = null;
      this.welcomeTimer = setTimeout(() => {
        this.welcomeTimer = null;
        this.fail(new P2pError("direct-connect-failed", "could not connect directly"));
      }, this.limits.joinWelcomeMs);
      void this.handleJoinOk();
    } else {
      if (this.waitTimer) clearTimeout(this.waitTimer);
      this.waitTimer = null;
      this.fail(rejectError(body.reason));
    }
  }
  /**
   * Host: decide what to do with a join request. Everything up to the seat
   * decision runs synchronously, so two requests in the same tick cannot both
   * take the seat. Never throws on bad input: a bad body gets a reject.
   */
  private handleJoinRequest(msg: P2pSignalMessage): void {
    const guestId = msg.fromPeerId;
    if (typeof guestId !== "string" || guestId.length < 1 || guestId.length > 256) {
      return;
    }
    const body = parseJoinRequestBody(msg.body);
    // Transport-layer re-offer probes use { ready: true } without a ticket.
    if (body?.ready === true) return;
    const requestId = body?.requestId;
    const reject = (reason: string) => {
      void this.sendReply("join-reject", guestId, { reason }, requestId);
    };
    if (!body) {
      reject("invite-rejected");
      return;
    }
    // A request id that is in progress or already produced a link is a replay.
    if (
      requestId &&
      (this.linkedRequestIds.has(requestId) || this.activeRequestIds.has(requestId))
    ) {
      return;
    }
    if (!this.activeTicket || body.ticket !== this.activeTicket) {
      reject("invite-rejected");
      return;
    }
    if (Date.now() > this.ticketExpires) {
      reject("invite-expired");
      return;
    }
    if (this.mode === "group" && this.gameStarted) {
      reject("game-started");
      return;
    }
    // Before any seat decision, so a refused old guest never takes a seat or
    // a place in the queue.
    if (
      this.rules.requiresV2 &&
      (body.v === undefined || body.v < P2P_PROTOCOL_VERSION)
    ) {
      reject("version-mismatch");
      return;
    }
    const guest: SeatGuest = {
      guestId,
      displayName: body.displayName ? body.displayName : guestId,
      requestId,
      legacy: !this.rules.requiresV2 && body.v === undefined,
    };
    const result = this.seatTable.admit(guest, Date.now() + this.limits.reservationMs);
    switch (result.kind) {
      case "ignored":
        return;
      case "seated":
        // A seated guest that lost its token. A guest ignores a reply to a
        // request id that is not its current one, so this is safe.
        if (requestId) reject("session-full");
        return;
      case "full":
        reject("session-full");
        return;
      case "queued":
        if (requestId) this.activeRequestIds.add(requestId);
        void this.sendReply("join-queued", guestId, {}, requestId);
        return;
      case "reserved":
        if (requestId) this.activeRequestIds.add(requestId);
        this.startReservation(result.seat, guest);
        return;
    }
  }

  /** Send a join reply now. A signalling failure is not the host's error. */
  private sendReply(
    kind: "join-ok" | "join-queued" | "join-reject",
    guestId: string,
    body: Record<string, unknown>,
    requestId?: string,
  ): Promise<void> {
    try {
      const sent = this.signalling.sendSignal({
        kind,
        sessionId: this.sessionId,
        fromPeerId: this.peerId,
        toPeerId: guestId,
        body: { ...body, ...(requestId ? { requestId } : {}) },
      });
      return Promise.resolve(sent).catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  }

  /**
   * Host: the seat is reserved. Connect, wait for the guest's hello, and only
   * then take the seat. A 20 s timer covers both steps.
   */
  private startReservation(seat: number, guest: SeatGuest): void {
    this.matchEnded = false;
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
      legacyIds: guest.legacy === true,
    });
    let resolveHello!: (h: { displayName: string }) => void;
    let rejectHello!: (e: Error) => void;
    const helloPromise = new Promise<{ displayName: string }>((resolve, reject) => {
      resolveHello = resolve;
      rejectHello = reject;
    });
    helloPromise.catch(() => undefined);
    const res: Reservation = {
      id: ++this.reservationCounter,
      seat,
      guest,
      transport,
      timer: setTimeout(() => this.failReservation(res), this.limits.reservationMs),
      phase: "awaiting-hello",
      buffered: [],
      helloSeen: false,
      helloPromise,
      resolveHello,
      rejectHello,
    };
    // One handler per transport, registered before connecting so a hello that
    // arrives the moment the channel opens is not missed.
    transport.onMessage((raw) => {
      if (res.phase === "awaiting-hello") this.onAwaitingHello(res, raw);
      else this.onHostChannelMessage(res.guest.guestId, raw, transport);
    });
    transport.onState((st) => {
      if (res.phase === "awaiting-hello") {
        if (st === "closed" || st === "failed") {
          res.rejectHello(new P2pError("direct-connect-failed", "could not connect directly"));
        }
        return;
      }
      if (this.links.get(res.guest.guestId)?.transport === transport) {
        this.onLinkState(res.guest.guestId, st);
      }
    });
    this.reservations.set(seat, res);
    this.refreshStatus();
    const joinOk = this.sendReply(
      "join-ok",
      guest.guestId,
      { hostPeerId: this.peerId },
      guest.requestId,
    );
    void this.runReservation(res, joinOk);
  }

  private async runReservation(res: Reservation, joinOk: Promise<void>): Promise<void> {
    try {
      await joinOk;
      await res.transport.connectAsHost(res.guest.guestId, {
        attemptId: this.nextAttemptId(),
        requestId: res.guest.requestId,
      });
      const hello = await res.helloPromise;
      if (this.reservations.get(res.seat) !== res || this.closed) return;
      this.completeReservation(res, hello);
    } catch {
      this.failReservation(res);
    }
  }

  /** While awaiting the hello, only a valid hello from the reserved guest counts. */
  private onAwaitingHello(res: Reservation, raw: string): void {
    if (res.helloSeen) {
      if (res.buffered.length < 16) res.buffered.push(raw);
      return;
    }
    let env: P2pEnvelope;
    try {
      env = decodeEnvelope(raw);
    } catch {
      return;
    }
    if (
      env.type !== "hello" ||
      env.sessionId !== this.sessionId ||
      env.gameId !== this.gameId ||
      env.fromPeerId !== res.guest.guestId
    ) {
      return;
    }
    // The hello is not counted by the sequence tracker: a reloaded guest
    // numbers from 1.
    const hello = parseHelloPayload(env.payload);
    if (!hello) return;
    res.helloSeen = true;
    res.resolveHello(hello);
  }

  private completeReservation(res: Reservation, hello: { displayName: string }): void {
    const guest = res.guest;
    const guestId = guest.guestId;
    const displayName = guest.displayName || hello.displayName || guestId;
    const token = guest.legacy ? null : randomHex(16);

    // Tell the guest first. Nothing is committed until the welcome is out, so
    // if the channel cannot carry it there is nothing to undo but the
    // reservation: the seat, the queue and the request id stay as they were.
    try {
      this.sendRaw(res.transport, {
        type: "welcome",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
        payload: {
          players: [...this.playersInternal, { peerId: guestId, displayName }],
          seat: res.seat,
          state: this.rules.snapshot(),
          ...(token ? { rejoinToken: token } : {}),
          v: P2P_PROTOCOL_VERSION,
          gameStarted: this.gameStarted,
        },
      });
    } catch {
      this.failReservation(res);
      return;
    }

    clearTimeout(res.timer);
    this.reservations.delete(res.seat);
    const { drained } = this.seatTable.take(res.seat, {
      token,
      displayName,
      legacy: guest.legacy === true,
    });
    const link: PeerLink = {
      peerId: guestId,
      displayName,
      transport: res.transport,
      seat: res.seat,
      missedPings: 0,
      alive: true,
    };
    this.links.set(guestId, link);
    this.playersInternal.push({ peerId: guestId, displayName });
    this.seqIn.reset(guestId);
    res.phase = "linked";
    if (guest.requestId) {
      this.activeRequestIds.delete(guest.requestId);
      this.linkedRequestIds.add(guest.requestId);
      if (this.linkedRequestIds.size > MAX_LINKED_REQUEST_IDS) {
        this.linkedRequestIds.delete(this.linkedRequestIds.values().next().value as string);
      }
    }
    for (const raw of res.buffered.splice(0)) {
      this.onHostChannelMessage(guestId, raw, res.transport);
    }

    this.events.onPlayerJoined?.(guestId, displayName);
    this.refreshStatus();
    for (const q of drained) {
      if (q.requestId) this.activeRequestIds.delete(q.requestId);
      void this.sendReply("join-reject", q.guestId, { reason: "session-full" }, q.requestId);
    }
  }
  /** The reserved guest failed or timed out: free the seat, try the next in the queue. */
  private failReservation(res: Reservation): void {
    if (this.reservations.get(res.seat) !== res) return;
    clearTimeout(res.timer);
    this.reservations.delete(res.seat);
    if (res.guest.requestId) this.activeRequestIds.delete(res.guest.requestId);
    try {
      res.transport.close();
    } catch {
      /* ignore */
    }
    this.seatTable.release(res.seat);
    void this.sendReply(
      "join-reject",
      res.guest.guestId,
      { reason: "direct-connect-failed" },
      res.guest.requestId,
    );
    this.refreshStatus();
    this.promoteQueued();
  }

  /** Give open seats to queued guests, oldest first. */
  private promoteQueued(): void {
    if (this.closed) return;
    for (;;) {
      const next = this.seatTable.promoteNext(Date.now() + this.limits.reservationMs);
      if (!next) return;
      this.startReservation(next.seat, next.guest);
    }
  }
  private async handleJoinOk(): Promise<void> {
    const hostId = this.hostPeerId;
    if (!hostId) return;
    this.armGuestTransport();
    const transport = this.guestTransport;
    if (!transport) return;
    try {
      await transport.connectAsGuest(hostId);
    } catch (err) {
      this.fail(
        err instanceof P2pError
          ? err
          : new P2pError("direct-connect-failed", "could not connect directly"),
      );
    }
  }
  private onLinkState(peerId: string, st: P2pTransportState): void {
    if (st === "closed" || st === "failed") {
      this.dropPeer(peerId, st);
    }
  }

  private onHostChannelMessage(fromPeerId: string, raw: string, transport: P2pTransport): void {
    const current = this.links.get(fromPeerId);
    if (!current || current.transport !== transport) return;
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
      if (!this.welcomed) {
        // The host confirmed the seat.
        this.welcomed = true;
        if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
        this.welcomeTimer = null;
        this.setStatus("connected");
        this.startPingLoop();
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
