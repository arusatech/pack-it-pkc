import {
  ACTION_LOG_LIMITS,
  ActionLog,
  checksumOfList,
  copyAction,
  type StoredAction,
} from "./action-log.js";
import { P2P_DEFAULTS, P2P_PROTOCOL_VERSION, type P2pLimits } from "./defaults.js";
import { P2pError } from "./errors.js";
import {
  SeqIssuer,
  SeqTracker,
  decodeEnvelope,
  encodeEnvelope,
  parseHelloPayload,
  parseHostState,
  parseJoinRequestBody,
  parseMoveReject,
  parseReconnectBody,
  parseSyncState,
  parseWelcomePayload,
  randomHex,
  sanitizeDisplayName,
  utf8ByteLength,
  type P2pEnvelope,
} from "./messages.js";
import type { P2pRules, P2pRulesEvent } from "./rules.js";
import {
  SeatTable,
  computeHostSignallingNeeded,
  computeHostStatus,
  type SeatGuest,
} from "./seats.js";
import type { P2pSignalMessage, P2pSignalling } from "./signalling.js";
import {
  createTransport,
  type P2pTransport,
  type P2pTransportState,
} from "./transport.js";
import type {
  CreateP2pHostOptions,
  JoinP2pSessionOptions,
  P2pAction,
  P2pHostState,
  P2pInvite,
  P2pMode,
  P2pMoveSquares,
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

/** Why a move was refused, as short text for the app (never longer than 200). */
function rejectReason(err: unknown): string {
  return (err instanceof Error ? err.message : "Illegal move").slice(0, 200);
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
  // Lightweight fingerprint, not a security boundary; the host app can replace it.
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
  /** Set by checkConnection: the link is dropped if nothing arrives by then. */
  checkTimer?: ReturnType<typeof setTimeout>;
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
  helloPromise: Promise<HelloInfo>;
  resolveHello: (h: HelloInfo) => void;
  rejectHello: (e: Error) => void;
};

/**
 * A reconnect attempt: a returning guest's new connection, waiting for its hello.
 * The old link, if any, stays in place until the hello arrives.
 */
type Attempt = {
  seat: number;
  guest: { guestId: string };
  requestId: string;
  transport: P2pTransport;
  timer: ReturnType<typeof setTimeout>;
  phase: "awaiting-hello" | "linked";
  buffered: string[];
  helloSeen: boolean;
  helloPromise: Promise<HelloInfo>;
  resolveHello: (h: HelloInfo) => void;
  rejectHello: (e: Error) => void;
};

/** A guest's reconnect episode: one drop, until the welcome or the limit. */
type Episode = {
  requestId: string;
  limitTimer: ReturnType<typeof setTimeout> | null;
  interval: ReturnType<typeof setInterval> | null;
  welcomeTimer: ReturnType<typeof setTimeout> | null;
};

/** Remembered request ids are capped so a long match cannot grow them forever. */
const MAX_LINKED_REQUEST_IDS = 256;

/** The ID a generic guest gives each action (16 lowercase hex characters). */
const AID_PATTERN = /^[0-9a-f]{16}$/;

/** What the host needs to know about an action beyond the rules: see hostApplyAndRelay. */
type ActionMeta = { transient: boolean; aid: string | null };
/** A guest's hello, as the host reads it. */
type HelloInfo = { displayName: string; history?: boolean; lastN?: number; sum?: string };
const NO_META: ActionMeta = { transient: false, aid: null };

/** A payload without the fields the core adds (transient, aid, n): what the rules see. */
function withoutFlags(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return payload;
  const rest = { ...(payload as Record<string, unknown>) };
  delete rest.transient;
  delete rest.aid;
  delete rest.n;
  return rest;
}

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
  /** Host: the last invite made, kept for exportHostState. */
  private lastInvite: P2pInvite | null = null;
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
  /** Guest: the host said goodbye. The match is over; nothing may restart it. */
  private ended = false;
  /** Guest: pings sent since the host last said anything. */
  private guestMissedPongs = 0;
  /** Guest: set by checkConnection; the link is dropped if nothing arrives by then. */
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  /** Host: hold timers, by seat. */
  private holdTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /** Host: reconnect attempts waiting for a hello, by seat. At most one per seat. */
  private pendingAttempts = new Map<number, Attempt>();
  /** Guest: the rejoin token the host gave us. */
  private token: string | null = null;
  /** Guest: set while we are trying to get back in. */
  private episode: Episode | null = null;
  /** Guest: host peer id */
  private hostPeerId: string | null = null;
  private guestTransport: P2pTransport | null = null;
  /** Generic sessions: the numbered action list (host side). */
  private actionLog = new ActionLog();
  /** Host: per guest seat, the action IDs already applied, with their numbers. */
  private seenAids = new Map<number, Map<string, number>>();
  /** Set once the match-started announcement has fired on this device. */
  private matchAnnounced = false;
  /** Guest: the full list has not yet been applied in one answer, so hellos ask for it whole. */
  private fullListPending = true;
  /** Guest, generic: the list as this guest knows it. */
  private guestLog: P2pAction[] = [];
  /** Guest, generic: the last number this guest applied. */
  private lastNo = 0;
  /** Guest, generic: unechoed actions, in order (R23.5). Used only with a numbered host. */
  private outbox: { aid: string; wire: Record<string, unknown> }[] = [];
  /** Guest: the host numbers its echoes (the invite says so with "history"). */
  private numbered = false;
  private maxSeat = 0;
  /** Guest: false once the host or a batch said the list is partial. */
  private histComplete = true;
  /** Guest: a gap request is waiting for its answer. */
  private historyOpen = false;
  private historyBuf: StoredAction[] = [];
  /** Guest: bytes of action JSON collected in historyBuf (R23.8). */
  private historyBytes = 0;
  private historyLast = 0;
  /** Guest: how the next history answer is applied. */
  private historyPendingMode: "missed" | "full" = "full";
  /** Guest: the answer being collected replaces our list. */
  private historyReset = false;
  /** Guest: this process has been seated before, so the hello carries lastN. */
  private seatedOnce = false;
  /** Guest: a cards host that sends no ids (an old host): its replies carry no requestId. */
  private legacyHost = false;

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
      // Unset means a generic session, which the wire calls "cards".
      this.game = h.game ?? "cards";
      this.maxPlayers = Math.min(
        Math.max(2, h.maxPlayers | 0),
        this.limits.maxGroupPlayers,
      );
      this.mode = this.maxPlayers <= 2 ? "duel" : "group";
      if (this.rules.fixedPlayers !== undefined) {
        this.maxPlayers = this.rules.fixedPlayers;
        this.mode = this.maxPlayers <= 2 ? "duel" : "group";
      }
      // A saved state is checked before anything is subscribed or started, so a
      // bad one leaves nothing behind.
      const state = h.resume !== undefined ? this.checkResume(h) : null;
      if (state) this.peerId = state.peerId;
      this.sessionId = state?.sessionId ?? h.sessionId ?? randomId("sess");
      this.gameId = h.packId;
      this.inviteTtlMs = h.inviteTtlMs ?? this.limits.inviteTtlMs;
      this.fingerprint =
        h.fingerprint ??
        state?.invite?.fingerprint ??
        hashTicketSeed(this.peerId + this.sessionId);
      this.playersInternal = [{ peerId: this.peerId, displayName: this.displayName }];
      this.seatTable = new SeatTable({
        guestSeats: this.maxPlayers - 1,
        queueMax: this.limits.queueMax,
      });
      if (state) {
        this.restoreFromState(state);
        if (state.gameStarted) this.markStarted();
      }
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
      this.legacyHost = !this.rules.requiresV2 && inv.v === undefined;
      this.numbered = this.rules.wireType === "action" && inv.features?.includes("history") === true;
      this.maxSeat = Math.max(0, inv.maxPlayers - 1);
      this.inviteTtlMs = this.limits.inviteTtlMs;
      this.fingerprint = inv.fingerprint;
      this.playersInternal = [{ peerId: this.peerId, displayName: this.displayName }];
      this.requestId = randomHex(8);
      const rejoin = (opts as JoinP2pSessionOptions).rejoinToken;
      if (rejoin !== undefined) {
        // The app reloaded: no ticket, only the token. Go straight to reconnecting.
        if (typeof rejoin !== "string" || !/^[0-9a-f]{32}$/.test(rejoin)) {
          throw new P2pError("protocol", "rejoinToken must be 32 hex characters");
        }
        this.token = rejoin;
        this.welcomed = true;
        this.setStatus("reconnecting");
        this.unsubSignal = this.signalling.onSignal((m) => this.onGuestSignal(m));
        if (this.rules.requiresV2 && (inv.v === undefined || inv.v < P2P_PROTOCOL_VERSION)) {
          this.fail(new P2pError("version-mismatch", "The host runs an older version of this game"));
        } else {
          this.startReconnect();
        }
      } else {
        this.setStatus("connecting");
        this.unsubSignal = this.signalling.onSignal((m) => this.onGuestSignal(m));
        this.armGuestTransport();
        void this.guestStart(inv);
      }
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
      ...(this.rules.wireType === "action" ? { features: ["history"] } : {}),
    };
    this.lastInvite = invite;
    this.events.onInvite?.(invite);
    void this.signalling.sendSignal({
      kind: "invite",
      sessionId: this.sessionId,
      fromPeerId: this.peerId,
      body: invite,
    });
    return invite;
  }

  sendMove(move: string | P2pMoveSquares): void {
    if (this.rules.wireType !== "move" || !this.rules.fromMoveInput) {
      throw new P2pError("protocol", "sendMove is for chess; use sendAction");
    }
    if (this.status !== "connected" && this.status !== "paused") {
      throw new P2pError("not-connected", "Not connected");
    }
    if (this.role === "host") {
      try {
        this.hostApplyAndRelay(this.peerId, this.rules.fromMoveInput(move));
      } catch (err) {
        // Tell the app, so it can put its board back, then fail the call.
        this.events.onMoveRejected?.(rejectReason(err), this.rules.snapshot());
        throw err;
      }
      return;
    }
    // A guest cannot judge a move, only its shape. The host decides the rest.
    const action = this.rules.fromMoveInput(move);
    this.sendToHost({
      type: "move",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
      payload: this.rules.toWire(action),
    });
  }
  sendAction(input: unknown, opts: { transient?: boolean } = {}): void {
    // Checked and copied before anything else: nothing is numbered, queued or sent otherwise.
    const action = copyAction(input);
    const owned = this.rules.wireType === "action";
    const transient = opts.transient === true;
    if (transient && !owned) {
      throw new P2pError("protocol", "transient is for generic sessions only");
    }
    // A generic session keeps going during a drop (R23.12). The host numbers and
    // applies the action. A numbered guest queues it, and sends it after the return.
    const live = this.status === "connected" || this.status === "paused";
    const dropping =
      this.status === "reconnecting" && owned && (this.role === "host" || this.numbered);
    if (!live && !dropping) {
      throw new P2pError("not-connected", "Not connected");
    }
    if (this.role === "host") {
      if (owned) this.hostApplyAndRelay(this.peerId, action, { transient, aid: null });
      else this.hostApplyAndRelayAction(this.peerId, action);
      return;
    }
    const wire: Record<string, unknown> = owned
      ? { ...(this.rules.toWire(action) as Record<string, unknown>) }
      : { action };
    if (!this.numbered) {
      // A chess session, or an old host: as before, with no IDs and no outbox.
      if (transient) wire.transient = true;
      this.sendToHost({
        type: "action",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
        payload: wire,
      });
      return;
    }
    if (transient) {
      if (dropping) return; // a transient action is not kept for later
      wire.transient = true;
      this.sendToHost({
        type: "action",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
        payload: wire,
      });
      return;
    }
    if (this.outbox.length >= ACTION_LOG_LIMITS.maxOutbox) {
      throw new P2pError("protocol", "Too many unconfirmed actions");
    }
    // Pushed before sending: over a synchronous transport the echo can arrive inside send().
    const entry = { aid: randomHex(8), wire };
    this.outbox.push(entry);
    if (dropping) return; // sent after the return
    try {
      this.sendOutboxEntry(entry);
    } catch (err) {
      this.outbox = this.outbox.filter((e) => e !== entry);
      throw err;
    }
  }

  /**
   * The match has started on this device. Fires once, whatever the way it started:
   * `startMatch()`, an action that is not transient, a welcome, a resume, or a
   * `match-started` message (R23.18).
   */
  private markStarted(): void {
    this.gameStarted = true;
    if (this.matchAnnounced) return;
    this.matchAnnounced = true;
    this.events.onMatchStarted?.();
  }

  /**
   * Host: start the match. Seated players can still return; new ones are refused.
   * A second call does nothing. Old guests are never sent `match-started` (they
   * have no such message), and they learn the start from their next numbered echo.
   */
  startMatch(): void {
    if (this.role !== "host") {
      throw new P2pError("protocol", "Only the host can start the match");
    }
    if (this.closed) throw new P2pError("closed", "Session closed");
    if (this.gameStarted) return;
    this.markStarted();
    for (const link of this.links.values()) {
      const seat = this.seatTable.seat(link.seat);
      if (seat.state !== "taken" || seat.legacy) continue;
      this.trySendRaw(link.transport, {
        type: "match-started",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
      });
    }
  }

  /** Generic sessions: the ordered action list, as copies. Empty for chess. */
  getActions(): P2pAction[] {
    if (this.rules.wireType !== "action") return [];
    return this.publicCopy(this.role === "host" ? this.actionLog.all() : this.guestLog);
  }

  /** Copies of list entries, without seat or ID: what the app sees. */
  private publicCopy(list: { n: number; fromPeerId: string; action: unknown }[]): P2pAction[] {
    return list.map(({ n, fromPeerId, action }) => ({
      n,
      fromPeerId,
      action: action === undefined ? undefined : JSON.parse(JSON.stringify(action)),
    }));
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
    this.markStarted();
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

  exportHostState(): P2pHostState | null {
    if (this.role !== "host") return null;
    const seats: P2pHostState["seats"] = [];
    this.seatTable.all().forEach((s, i) => {
      if (s.state === "taken" && !s.legacy && s.token !== null) {
        seats.push({
          seat: i + 1,
          peerId: s.guestId,
          displayName: s.displayName,
          rejoinToken: s.token,
        });
      }
    });
    return {
      v: 1,
      sessionId: this.sessionId,
      peerId: this.peerId,
      packId: this.packId,
      game: this.game,
      maxPlayers: this.maxPlayers,
      gameStarted: this.gameStarted,
      invite: this.lastInvite ? { ...this.lastInvite } : null,
      moves: [...this.rules.history()],
      seats,
      ...(this.rules.wireType === "action"
        ? {
            actions: this.actionLog.all(),
            actionsComplete: this.actionLog.complete,
            lastActionNo: this.actionLog.lastNo,
          }
        : {}),
    };
  }

  checkConnection(): void {
    if (this.closed) return;
    const ping = (): P2pEnvelope => ({
      type: "ping",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
    });
    if (this.role === "host") {
      for (const [id, link] of this.links) {
        if (!link.alive) continue;
        const seat = this.seatTable.seat(link.seat);
        if (seat.state !== "taken" || seat.link === "held") continue;
        this.trySendRaw(link.transport, ping());
        // One timer per link: asking again restarts it, it does not stack.
        if (link.checkTimer) clearTimeout(link.checkTimer);
        link.checkTimer = setTimeout(() => {
          link.checkTimer = undefined;
          if (this.links.get(id) === link) this.linkLost(id);
        }, this.limits.checkReplyMs);
      }
      return;
    }
    if (
      this.failed ||
      this.ended ||
      !this.welcomed ||
      this.episode ||
      this.status === "reconnecting" ||
      !this.guestTransport
    ) {
      return;
    }
    this.trySendRaw(this.guestTransport, ping());
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => {
      this.checkTimer = null;
      this.guestLinkLost();
    }, this.limits.checkReplyMs);
  }

  /** Host: check a saved state against the options. Throws `protocol`. */
  private checkResume(h: CreateP2pHostOptions): P2pHostState {
    const bad = (why: string) => new P2pError("protocol", `Cannot resume: ${why}`);
    const state = parseHostState(h.resume);
    if (!state) throw bad("the saved state is not valid");
    if (h.sessionId !== undefined && h.sessionId !== state.sessionId) {
      throw bad("sessionId differs from the saved state");
    }
    if (h.peerId !== undefined && h.peerId !== state.peerId) {
      throw bad("peerId differs from the saved state");
    }
    if (state.packId !== this.packId || state.game !== this.game) {
      throw bad("packId or game differs from the saved state");
    }
    if (state.maxPlayers !== this.maxPlayers) {
      throw bad("maxPlayers differs from the saved state");
    }
    const inv = state.invite;
    if (inv && (inv.sessionId !== state.sessionId || inv.hostPeerId !== state.peerId)) {
      throw bad("the saved invite does not belong to this session");
    }
    if (state.moves.length > 0) {
      try {
        this.rules.load({ fen: "", moves: state.moves });
      } catch {
        throw bad("the saved moves cannot be replayed");
      }
    }
    if (this.rules.wireType === "action" && state.actions !== undefined) {
      if (state.lastActionNo === undefined || state.actionsComplete === undefined) {
        throw bad("the saved action list is incomplete");
      }
      if (!ActionLog.validate(state.actions, state.lastActionNo, this.maxPlayers - 1)) {
        throw bad("the saved action list is not valid");
      }
    }
    return state;
  }

  /** Host: put a checked state back. Every saved guest holds its seat until it returns. */
  private restoreFromState(state: P2pHostState): void {
    this.gameStarted = state.gameStarted;
    if (state.invite) {
      this.lastInvite = { ...state.invite };
      this.activeTicket = state.invite.ticket;
      this.ticketExpires = state.invite.expiresAt;
    }
    for (const s of state.seats) {
      this.seatTable.restoreHeld(
        s.seat,
        { guestId: s.peerId, token: s.rejoinToken, displayName: s.displayName },
        Date.now() + this.limits.holdMs,
      );
      this.playersInternal.push({ peerId: s.peerId, displayName: s.displayName });
      this.holdTimers.set(
        s.seat,
        setTimeout(() => this.expireHold(s.seat, s.peerId), this.limits.holdMs),
      );
    }
    if (this.rules.wireType === "action") {
      // A state saved before the list existed loads with an incomplete, empty list.
      const saved =
        state.actions !== undefined
          ? (ActionLog.validate(state.actions, state.lastActionNo, this.maxPlayers - 1) ?? [])
          : [];
      this.actionLog.restore(saved, state.lastActionNo ?? 0, state.actionsComplete ?? false);
      for (const e of this.actionLog.all()) {
        if (e.aid !== null && e.seat > 0) this.rememberAid(e.seat, e.aid, e.n);
      }
      if (this.actionLog.all().length > 0) {
        this.events.onActionHistory?.({
          actions: this.publicCopy(this.actionLog.all()),
          complete: this.actionLog.complete,
        });
      }
    }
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
      // The transport reports "closed"; the session turns that into reconnecting.
      this.guestTransport?.killForTests();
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
    // The hint can change while the status does not (a group guest drops).
    this.refreshHint();
  }

  private teardown(): void {
    this.clearGuestTimers();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.unsubSignal?.();
    this.unsubSignal = null;
    for (const timer of this.holdTimers.values()) clearTimeout(timer);
    this.holdTimers.clear();
    for (const attempt of this.pendingAttempts.values()) {
      clearTimeout(attempt.timer);
      try {
        attempt.transport.close();
      } catch {
        /* ignore */
      }
    }
    this.pendingAttempts.clear();
    for (const res of this.reservations.values()) {
      clearTimeout(res.timer);
      res.transport.close();
    }
    this.reservations.clear();
    for (const link of this.links.values()) {
      if (link.checkTimer) clearTimeout(link.checkTimer);
      link.transport.close();
    }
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
        const seat = this.seatTable.seat(link.seat);
        if (seat.state !== "taken" || seat.link === "held") continue;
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
          this.linkLost(id);
        }
      }
      if (
        this.role === "guest" &&
        this.welcomed &&
        !this.failed &&
        !this.ended &&
        !this.episode &&
        this.guestTransport
      ) {
        try {
          this.sendRaw(this.guestTransport, {
            type: "ping",
            sessionId: this.sessionId,
            seq: this.seqOut.issue(),
            gameId: this.gameId,
            fromPeerId: this.peerId,
          });
        } catch {
          /* counted as a miss, below */
        }
        this.guestMissedPongs += 1;
        if (this.guestMissedPongs > this.limits.missLimit) {
          this.guestLinkLost();
        }
      }
    }, this.limits.pingMs);
  }

  /**
   * Host: a guest's link is gone (closed, failed, or too many missed pings).
   * The seat is held for that guest for `holdMs`; nobody else gets it. Old card
   * guests cannot rejoin, so they are released at once.
   */
  private linkLost(peerId: string): void {
    const link = this.links.get(peerId);
    if (!link || this.closed) return;
    if (link.checkTimer) clearTimeout(link.checkTimer);
    link.checkTimer = undefined;
    const seat = this.seatTable.seat(link.seat);
    if (seat.state !== "taken" || seat.link === "held") return;
    if (seat.legacy || seat.token === null) {
      this.dropPeer(peerId, "closed");
      return;
    }
    link.alive = false;
    this.seatTable.setLink(link.seat, "held", Date.now() + this.limits.holdMs);
    this.holdTimers.set(
      link.seat,
      setTimeout(() => this.expireHold(link.seat, peerId), this.limits.holdMs),
    );
    try {
      link.transport.close();
    } catch {
      /* ignore */
    }
    this.refreshStatus();
  }

  /** The hold ran out and the guest did not come back: the seat is free. */
  private expireHold(seatNo: number, peerId: string): void {
    this.holdTimers.delete(seatNo);
    if (this.closed) return;
    const seat = this.seatTable.seat(seatNo);
    if (seat.state !== "taken" || seat.link !== "held" || seat.guestId !== peerId) return;
    this.releaseSeat(seatNo, peerId, "hold-expired");
  }

  /**
   * Host: end the reconnect attempt waiting on a seat, if there is one. Hold
   * expiry and a bye call this before the seat is released, so a late hello
   * cannot take it back.
   */
  private cancelPendingAttempt(seat: number): void {
    const attempt = this.pendingAttempts.get(seat);
    if (!attempt) return;
    clearTimeout(attempt.timer);
    this.pendingAttempts.delete(seat);
    try {
      attempt.transport.close();
    } catch {
      /* ignore */
    }
  }

  /** Release a guest's seat now: bye, expired hold, or a guest that cannot rejoin. */
  private dropPeer(peerId: string, reason: string): void {
    const link = this.links.get(peerId);
    if (!link) return;
    this.releaseSeat(link.seat, peerId, reason);
  }

  /**
   * Release a seat and everything tied to it. The guest may have no link: a
   * seat restored after a restart is held with none.
   */
  private releaseSeat(seatNo: number, peerId: string, reason: string): void {
    const timer = this.holdTimers.get(seatNo);
    if (timer) clearTimeout(timer);
    this.holdTimers.delete(seatNo);
    this.cancelPendingAttempt(seatNo);
    const link = this.links.get(peerId);
    if (link) {
      if (link.checkTimer) clearTimeout(link.checkTimer);
      this.links.delete(peerId);
      link.alive = false;
      try {
        link.transport.close();
      } catch {
        /* ignore */
      }
    }
    this.seatTable.release(seatNo);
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
  /** Guest: the first transport, armed before the join-request goes out. */
  private armGuestTransport(): void {
    if (this.guestTransport || !this.hostPeerId) return;
    this.makeGuestTransport(this.requestId);
  }

  /** Guest: make a transport that waits for the host's offer for this request. */
  private makeGuestTransport(requestId: string): P2pTransport {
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
      legacyIds: this.legacyHost,
    });
    this.guestTransport = transport;
    transport.onMessage((raw) => {
      if (transport === this.guestTransport) this.onGuestChannelMessage(raw);
    });
    transport.onState((st) => this.onGuestTransportState(transport, st));
    transport.armGuest(this.hostPeerId!, { requestId });
    return transport;
  }

  private onGuestTransportState(transport: P2pTransport, st: P2pTransportState): void {
    if (this.failed || this.closed || this.ended || transport !== this.guestTransport) return;
    if (st === "connected") {
      if (this.episode) {
        this.onEpisodeChannelOpen(transport);
      } else if (!this.welcomed) {
        // The channel is open: say hello first. The host takes the seat only
        // after it has seen this.
        this.sendHello(transport);
      } else if (this.status === "reconnecting") {
        // WebRTC recovered from "disconnected" inside its grace period.
        this.setStatus("connected");
      }
      return;
    }
    if (st === "disconnected") {
      if (this.welcomed && !this.episode && this.status === "connected") {
        this.setStatus("reconnecting");
      }
      return;
    }
    if (st === "closed" || st === "failed") {
      if (this.episode) this.episodeReset();
      else if (!this.welcomed) {
        this.fail(new P2pError("direct-connect-failed", "could not connect directly"));
      } else {
        this.guestLinkLost();
      }
    }
  }

  /** Guest: the link to the host is gone (closed, failed, or too many missed pings). */
  private guestLinkLost(): void {
    if (this.failed || this.closed || this.ended || !this.welcomed || this.episode) return;
    const transport = this.guestTransport;
    this.guestTransport = null;
    this.guestMissedPongs = 0;
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = null;
    try {
      transport?.close();
    } catch {
      /* ignore */
    }
    if (!this.token) {
      // An old host gave no token: there is nothing to rejoin with.
      this.setStatus("paused");
      this.events.onPeerLeft?.();
      return;
    }
    this.startReconnect();
  }

  /**
   * Guest: start trying to get back in. One episode has one 120 s limit and
   * sends `reconnect` at once and every 3 s. Its request id changes only if a
   * connection opens and no welcome follows.
   */
  private startReconnect(): void {
    this.historyOpen = false;
    if (this.episode || this.failed || this.closed || this.ended) return;
    if (!this.token || !this.hostPeerId) return;
    if (this.status !== "reconnecting") this.setStatus("reconnecting");
    const ep: Episode = {
      requestId: randomHex(8),
      limitTimer: setTimeout(() => {
        ep.limitTimer = null;
        this.fail(new P2pError("host-unavailable", "The host did not come back"));
      }, this.limits.guestReconnectLimitMs),
      interval: setInterval(() => this.sendReconnect(), this.limits.reconnectRetryMs),
      welcomeTimer: null,
    };
    this.episode = ep;
    this.makeGuestTransport(ep.requestId);
    this.sendReconnect();
  }

  private sendReconnect(): void {
    const ep = this.episode;
    if (!ep || !this.token || !this.hostPeerId) return;
    try {
      const sent = this.signalling.sendSignal({
        kind: "reconnect",
        sessionId: this.sessionId,
        fromPeerId: this.peerId,
        toPeerId: this.hostPeerId,
        body: { token: this.token, requestId: ep.requestId },
      });
      void Promise.resolve(sent).catch(() => undefined);
    } catch {
      /* the next retry will try again */
    }
  }

  /** The channel opened: say hello, and give the welcome a few seconds to follow. */
  private onEpisodeChannelOpen(transport: P2pTransport): void {
    const ep = this.episode;
    if (!ep) return;
    // The host numbers from its own counter, which may have restarted.
    this.seqIn.clear();
    this.sendHello(transport);
    if (ep.welcomeTimer) clearTimeout(ep.welcomeTimer);
    ep.welcomeTimer = setTimeout(() => {
      ep.welcomeTimer = null;
      if (transport === this.guestTransport) this.episodeReset();
    }, this.limits.welcomeWaitMs);
  }

  /**
   * The welcome did not come (or the connection closed before it). The host
   * may already have swapped the link and now ignores this request id, and a
   * connected guest transport ignores new offers. So: close it, make a new
   * request id, arm a new transport, and carry on. The 120 s limit stays.
   */
  private episodeReset(): void {
    const ep = this.episode;
    if (!ep || this.failed || this.closed) return;
    if (ep.welcomeTimer) clearTimeout(ep.welcomeTimer);
    ep.welcomeTimer = null;
    const old = this.guestTransport;
    this.guestTransport = null;
    try {
      old?.close();
    } catch {
      /* ignore */
    }
    ep.requestId = randomHex(8);
    this.makeGuestTransport(ep.requestId);
    this.sendReconnect();
  }

  /** The welcome arrived: we are back. */
  private completeEpisode(): void {
    this.flushOutbox();
    this.clearGuestTimers(); // also ends the episode
    this.guestMissedPongs = 0;
    this.setStatus("connected");
    this.startPingLoop();
  }

  /** Guest: the hello. A numbered guest asks for history: missed entries if it was seated earlier in this process, otherwise the whole list. */
  private helloPayload(): Record<string, unknown> {
    if (!this.numbered) return { displayName: this.displayName };
    // Until one full answer has been applied, ask for the whole list: a reload that
    // lost its answer must not ask for "missed" entries (R23.6).
    const full = this.fullListPending || !this.seatedOnce;
    this.historyPendingMode = full ? "full" : "missed";
    this.dropHistory();
    const payload: Record<string, unknown> = { displayName: this.displayName, history: true };
    if (!full) {
      payload.lastN = this.lastNo;
      payload.sum = checksumOfList(this.guestLog);
    }
    return payload;
  }
  /** Guest, generic: one echo from the host. Its number decides what is new (R23.4). */
  private guestGenericEcho(env: P2pEnvelope): void {
    const payload = (env.payload ?? {}) as {
      action?: unknown;
      n?: unknown;
      aid?: unknown;
      transient?: unknown;
      stored?: unknown;
    };
    if (payload.transient === true) {
      // Not numbered. A guest does not hear its own transient action.
      if (env.fromPeerId !== this.peerId) {
        this.events.onPeerAction?.(payload.action, env.fromPeerId);
      }
      return;
    }
    if (!this.numbered || !Number.isSafeInteger(payload.n)) {
      // An old host sends no numbers: every echo is new, as before.
      this.histComplete = false;
      const r = this.rules.applyEcho(withoutFlags(env.payload));
      if (r.kind === "applied") {
        this.markStarted();
        this.emitRulesEvent(r.event, env.fromPeerId);
      }
      return;
    }
    const n = payload.n as number;
    const aid = typeof payload.aid === "string" ? payload.aid : null;
    if (n <= this.lastNo) {
      // A repeat of an echo we have. It clears the outbox, and is not reported again.
      this.clearOutbox(aid);
      return;
    }
    if (n === this.lastNo + 1) {
      const r = this.rules.applyEcho(withoutFlags(env.payload));
      if (r.kind !== "applied") {
        this.requestGap();
        return;
      }
      this.clearOutbox(aid);
      this.lastNo = n;
      if (payload.stored === false) {
        // The host numbered it but did not keep it. It is reported, not kept, and the list is incomplete.
        this.histComplete = false;
      } else {
        this.guestLog.push({
          n,
          fromPeerId: env.fromPeerId,
          action: r.event.type === "action" ? r.event.action : undefined,
        });
      }
      this.markStarted();
      // A live echo is reported once, whoever sent it (R23.4).
      this.emitRulesEvent(r.event, env.fromPeerId);
      return;
    }
    // A gap: ask for what was missed. The answer includes this entry.
    this.requestGap();
  }

  /** Guest: ask the host for the entries after our last number. One request at a time. */
  private requestGap(): void {
    if (this.historyOpen || this.failed || this.closed || this.ended) return;
    this.historyOpen = true;
    this.historyPendingMode = "missed";
    try {
      this.sendToHost({
        type: "history-request",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
        payload: { fromN: this.lastNo, sum: checksumOfList(this.guestLog) },
      });
    } catch {
      this.historyOpen = false;
    }
  }

  /** Guest: one part of a history answer. The part with done: true applies the answer. */
  private guestHistoryPart(env: P2pEnvelope): void {
    if (!this.numbered) return;
    const p = (env.payload ?? {}) as {
      actions?: unknown;
      last?: unknown;
      complete?: unknown;
      done?: unknown;
      reset?: unknown;
    };
    const actions = ActionLog.validate(p.actions, p.last, this.maxSeat);
    const room = ACTION_LOG_LIMITS.maxEntries - this.historyBuf.length;
    const addBytes = actions
      ? actions.reduce((sum, e) => sum + utf8ByteLength(JSON.stringify(e.action)), 0)
      : 0;
    const roomBytes = ACTION_LOG_LIMITS.maxBytes - this.historyBytes;
    if (
      !actions ||
      typeof p.complete !== "boolean" ||
      typeof p.done !== "boolean" ||
      (p.reset !== undefined && typeof p.reset !== "boolean") ||
      actions.length > room ||
      addBytes > roomBytes
    ) {
      this.dropHistory();
      this.reportError(new P2pError("protocol", "Bad history from the host"));
      return;
    }
    this.historyBuf.push(...actions);
    this.historyBytes += addBytes;
    this.historyLast = Math.max(this.historyLast, p.last as number);
    if (p.reset === true) this.historyReset = true;
    if (!p.complete) this.histComplete = false;
    if (!p.done) return;
    const entries = this.historyBuf;
    const last = this.historyLast;
    const reset = this.historyReset;
    const mode = this.historyPendingMode;
    this.dropHistory();
    if (mode === "full" || reset) this.fullListPending = false;
    if (reset) {
      // The host's list wins (R23.13): ours is replaced.
      this.guestLog = [];
      this.lastNo = 0;
    }
    for (const e of entries) {
      this.clearOutbox(e.aid);
      if (e.n <= this.lastNo) continue;
      this.lastNo = e.n;
      this.guestLog.push({ n: e.n, fromPeerId: e.fromPeerId, action: e.action });
      this.markStarted();
      // Missed entries from other players are reported. Our own are only added.
      if (mode === "missed" && !reset && e.fromPeerId !== this.peerId) {
        this.events.onPeerAction?.(e.action, e.fromPeerId);
      }
    }
    if (last > this.lastNo) this.lastNo = last;
    // A reload gets the list once; a replaced list is always announced (even empty).
    if (reset || (mode === "full" && this.guestLog.length > 0)) {
      this.events.onActionHistory?.({
        actions: this.publicCopy(this.guestLog),
        complete: this.histComplete,
      });
    }
    if (reset) this.flushOutbox();
  }
  private dropHistory(): void {
    this.historyBuf = [];
    this.historyBytes = 0;
    this.historyLast = 0;
    this.historyReset = false;
    this.historyOpen = false;
  }

  /** Guest: an echo with this ID arrived, so the action no longer needs resending. */
  private clearOutbox(aid: string | null): void {
    if (aid === null) return;
    this.outbox = this.outbox.filter((e) => e.aid !== aid);
  }

  private sendOutboxEntry(entry: { aid: string; wire: Record<string, unknown> }): void {
    this.sendToHost({
      type: "action",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
      payload: { ...entry.wire, aid: entry.aid },
    });
  }

  /** Guest: after a reconnect, resend every unechoed action in order, with its ID. */
  private flushOutbox(): void {
    for (const entry of [...this.outbox]) {
      try {
        this.sendOutboxEntry(entry);
      } catch {
        return; // the next welcome tries again
      }
    }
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
        payload: this.helloPayload(),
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
    if (this.failed || this.closed || this.ended) return;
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
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = null;
    if (this.waitTimer) clearTimeout(this.waitTimer);
    if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
    this.waitTimer = null;
    this.welcomeTimer = null;
    const ep = this.episode;
    if (ep) {
      if (ep.limitTimer) clearTimeout(ep.limitTimer);
      if (ep.interval) clearInterval(ep.interval);
      if (ep.welcomeTimer) clearTimeout(ep.welcomeTimer);
    }
    this.episode = null;
  }

  private armWaitTimer(ms: number): void {
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.waitTimer = setTimeout(() => {
      this.waitTimer = null;
      this.fail(new P2pError("host-unavailable", "The host did not answer"));
    }, ms);
  }

  /** Should the app keep listening for signals? Fired at the start, then on change. */
  private refreshHint(): void {
    const needed =
      this.role === "host"
        ? computeHostSignallingNeeded(this.seatTable.all(), this.closed)
        : !this.failed &&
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
    } else if (msg.kind === "reconnect") {
      try {
        this.handleReconnect(msg);
      } catch {
        this.events.onError?.(new P2pError("protocol", "Could not handle a reconnect"));
      }
    }
  }

  private onGuestSignal(msg: P2pSignalMessage): void {
    if (this.failed || this.closed || this.ended) return;
    if (msg.sessionId !== this.sessionId) return;
    if (msg.fromPeerId !== this.hostPeerId) return;
    const ep = this.episode;
    if (ep) {
      // While getting back in, the only reply that counts is a refusal of the
      // current request: the host does not know our token.
      if (msg.kind !== "join-reject") return;
      const refusal = msg.body as { requestId?: unknown; reason?: unknown } | null;
      if (typeof refusal !== "object" || refusal === null) return;
      if (refusal.requestId !== ep.requestId) return;
      this.fail(rejectError(refusal.reason));
      return;
    }
    if (this.welcomed) return;
    if (msg.kind !== "join-ok" && msg.kind !== "join-queued" && msg.kind !== "join-reject") {
      return;
    }
    // Only a reply to this guest's own, current request counts: the app's
    // mailbox may replay older replies.
    const body = msg.body as { requestId?: unknown; reason?: unknown } | null;
    if (typeof body !== "object" || body === null) return;
    // An old host sends no request id: its replies count, from the host only.
    if (body.requestId !== this.requestId && !(this.legacyHost && body.requestId === undefined)) {
      return;
    }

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
      // A full table (a held seat counts as taken) is session-full. An empty seat
      // is still there, but the match has started, so the join is game-started.
      const hasOpenSeat = this.seatTable.all().some((s) => s.state === "open");
      reject(hasOpenSeat ? "game-started" : "session-full");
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
    const transport = this.newHostTransport(guest.legacy === true);
    let resolveHello!: (h: HelloInfo) => void;
    let rejectHello!: (e: Error) => void;
    const helloPromise = new Promise<HelloInfo>((resolve, reject) => {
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
  private onAwaitingHello(res: Reservation | Attempt, raw: string): void {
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

  private completeReservation(res: Reservation, hello: HelloInfo): void {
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
    // An old guest cannot number or ID its actions, so the list is incomplete from now on (R23.9).
    if (guest.legacy === true) this.actionLog.markIncomplete();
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
    if (hello.history === true) {
      this.sendHistoryAnswer(res.transport, hello.lastN ?? null, hello.sum ?? null);
    }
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

  /** Host: a transport for one guest's connection, with the session's ICE settings. */
  private newHostTransport(legacy: boolean): P2pTransport {
    return createTransport({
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
      legacyIds: legacy,
    });
  }

  /**
   * Host: a guest asks to be let back in, with its rejoin token. The token is
   * the identity, so it works whether or not the host has noticed the drop.
   * A valid token is never answered with a join-reject.
   */
  private handleReconnect(msg: P2pSignalMessage): void {
    const guestId = msg.fromPeerId;
    if (typeof guestId !== "string" || guestId.length < 1 || guestId.length > 256) return;
    const body = parseReconnectBody(msg.body);
    if (!body) return;
    // A request that already produced a link is a replay.
    if (this.linkedRequestIds.has(body.requestId)) return;
    const seatNo = this.seatTable.findByToken(body.token);
    if (seatNo === null) {
      // Not our token. Say so, and change nothing.
      void this.sendReply("join-reject", guestId, { reason: "invite-rejected" }, body.requestId);
      return;
    }
    const running = this.pendingAttempts.get(seatNo);
    if (running && running.requestId === body.requestId) return; // a repeat
    // A newer request replaces the attempt that is still running.
    if (running) this.cancelPendingAttempt(seatNo);
    this.startReconnectAttempt(seatNo, guestId, body.requestId);
  }

  private startReconnectAttempt(seatNo: number, guestId: string, requestId: string): void {
    const transport = this.newHostTransport(false);
    let resolveHello!: (h: HelloInfo) => void;
    let rejectHello!: (e: Error) => void;
    const helloPromise = new Promise<HelloInfo>((resolve, reject) => {
      resolveHello = resolve;
      rejectHello = reject;
    });
    helloPromise.catch(() => undefined);
    const attempt: Attempt = {
      seat: seatNo,
      guest: { guestId },
      requestId,
      transport,
      timer: setTimeout(() => this.failAttempt(attempt), this.limits.reconnectAttemptMs),
      phase: "awaiting-hello",
      buffered: [],
      helloSeen: false,
      helloPromise,
      resolveHello,
      rejectHello,
    };
    transport.onMessage((raw) => {
      if (attempt.phase === "awaiting-hello") this.onAwaitingHello(attempt, raw);
      else this.onHostChannelMessage(attempt.guest.guestId, raw, transport);
    });
    transport.onState((st) => {
      if (attempt.phase === "awaiting-hello") {
        if (st === "closed" || st === "failed") {
          attempt.rejectHello(new P2pError("direct-connect-failed", "could not connect directly"));
        }
        return;
      }
      if (this.links.get(attempt.guest.guestId)?.transport === transport) {
        this.onLinkState(attempt.guest.guestId, st);
      }
    });
    this.pendingAttempts.set(seatNo, attempt);
    void this.runAttempt(attempt);
  }

  private async runAttempt(attempt: Attempt): Promise<void> {
    try {
      await attempt.transport.connectAsHost(attempt.guest.guestId, {
        attemptId: this.nextAttemptId(),
        requestId: attempt.requestId,
      });
      const hello = await attempt.helloPromise;
      this.swapLink(attempt, hello);
    } catch {
      this.failAttempt(attempt);
    }
  }

  /** An attempt that did not finish: nothing changes but the attempt itself. */
  private failAttempt(attempt: Attempt): void {
    if (this.pendingAttempts.get(attempt.seat) !== attempt) return;
    clearTimeout(attempt.timer);
    this.pendingAttempts.delete(attempt.seat);
    try {
      attempt.transport.close();
    } catch {
      /* ignore */
    }
  }

  /**
   * The returning guest's hello arrived on the new connection: this is the
   * moment it replaces the old one. The seat keeps its owner's token and name,
   * the peer id may change, and the guest gets the full state.
   */
  private swapLink(attempt: Attempt, hello: HelloInfo): void {
    const seatNo = attempt.seat;
    // The attempt may be over: the hold expired, a bye arrived, or a newer
    // request replaced it. Then this late hello must not touch the seat.
    if (this.closed || this.pendingAttempts.get(seatNo) !== attempt) {
      try {
        attempt.transport.close();
      } catch {
        /* ignore */
      }
      return;
    }
    const seat = this.seatTable.seat(seatNo);
    if (seat.state !== "taken" || seat.token === null) {
      this.failAttempt(attempt);
      return;
    }
    const oldId = seat.guestId;
    const newId = attempt.guest.guestId;
    const players = this.playersInternal.map((p) =>
      p.peerId === oldId ? { peerId: newId, displayName: p.displayName } : p,
    );
    // Tell the guest first: if the new channel cannot carry the welcome, the
    // old link and the seat stay exactly as they were.
    try {
      this.sendRaw(attempt.transport, {
        type: "welcome",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
        payload: {
          players,
          seat: seatNo,
          state: this.rules.snapshot(),
          rejoinToken: seat.token,
          v: P2P_PROTOCOL_VERSION,
          gameStarted: this.gameStarted,
        },
      });
    } catch {
      this.failAttempt(attempt);
      return;
    }

    clearTimeout(attempt.timer);
    this.pendingAttempts.delete(seatNo);
    const hold = this.holdTimers.get(seatNo);
    if (hold) clearTimeout(hold);
    this.holdTimers.delete(seatNo);
    const oldLink = this.links.get(oldId);
    this.links.delete(oldId);
    if (oldLink) {
      if (oldLink.checkTimer) clearTimeout(oldLink.checkTimer);
      oldLink.alive = false;
      try {
        oldLink.transport.close();
      } catch {
        /* ignore */
      }
    }
    // The returning guest may number from 1 again.
    this.seqIn.reset(oldId);
    this.seqIn.reset(newId);
    if (newId !== oldId) this.seatTable.rebind(seatNo, newId);
    this.playersInternal = players;
    this.links.set(newId, {
      peerId: newId,
      displayName: seat.displayName,
      transport: attempt.transport,
      seat: seatNo,
      missedPings: 0,
      alive: true,
    });
    this.seatTable.setLink(seatNo, "up", null);
    if (hello.history === true) {
      this.sendHistoryAnswer(attempt.transport, hello.lastN ?? null, hello.sum ?? null);
    }
    attempt.phase = "linked";
    this.linkedRequestIds.add(attempt.requestId);
    if (this.linkedRequestIds.size > MAX_LINKED_REQUEST_IDS) {
      this.linkedRequestIds.delete(this.linkedRequestIds.values().next().value as string);
    }
    for (const raw of attempt.buffered.splice(0)) {
      this.onHostChannelMessage(newId, raw, attempt.transport);
    }
    this.refreshStatus();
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
    const link = this.links.get(peerId);
    if (!link || this.closed) return;
    const seat = this.seatTable.seat(link.seat);
    if (seat.state !== "taken") return;
    if (st === "disconnected") {
      // WebRTC may recover: the seat is not at risk yet, but the app should know.
      if (seat.link === "up") {
        this.seatTable.setLink(link.seat, "degraded", null);
        this.refreshStatus();
      }
    } else if (st === "connected") {
      if (seat.link === "degraded") {
        this.seatTable.setLink(link.seat, "up", null);
        this.refreshStatus();
      }
    } else if (st === "closed" || st === "failed") {
      this.linkLost(peerId);
    }
  }
  /** Run a handler for a message from another device. It must never throw out. */
  private guarded(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.reportError(err);
    }
  }

  private reportError(err: unknown): void {
    const e = err instanceof Error ? err : new P2pError("protocol", "Could not handle a message");
    try {
      this.events.onError?.(e);
    } catch {
      /* the app's own handler failed: nothing more to do */
    }
  }

  /** Send, and ignore a link that is going away. */
  private trySendRaw(transport: P2pTransport, env: P2pEnvelope): void {
    try {
      this.sendRaw(transport, env);
    } catch {
      /* the link is closing: the ping loop and the transport state deal with it */
    }
  }

  private onHostChannelMessage(fromPeerId: string, raw: string, transport: P2pTransport): void {
    this.guarded(() => this.handleHostChannelMessage(fromPeerId, raw, transport));
  }

  private handleHostChannelMessage(
    fromPeerId: string,
    raw: string,
    transport: P2pTransport,
  ): void {
    const link = this.links.get(fromPeerId);
    if (!link || link.transport !== transport) return;
    let env: P2pEnvelope;
    try {
      env = decodeEnvelope(raw);
    } catch (err) {
      this.reportError(err);
      return;
    }
    if (env.sessionId !== this.sessionId || env.gameId !== this.gameId) return;
    // A guest speaks only for itself.
    if (env.fromPeerId !== fromPeerId) return;
    // Anything from the guest answers a checkConnection.
    if (link.checkTimer) clearTimeout(link.checkTimer);
    link.checkTimer = undefined;
    if (env.type !== "ping" && env.type !== "pong" && env.type !== "ack") {
      if (!this.seqIn.accept(fromPeerId, env.seq)) return;
    }
    if (env.type === "pong") {
      link.missedPings = 0;
      return;
    }
    if (env.type === "ping") {
      this.trySendRaw(transport, {
        type: "pong",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
      });
      return;
    }
    if (env.type === "history-request") {
      if (this.rules.wireType !== "action") return;
      const fromN = (env.payload as { fromN?: unknown } | null | undefined)?.fromN;
      if (Number.isSafeInteger(fromN) && (fromN as number) >= 0) {
        const sum = (env.payload as { sum?: unknown } | null | undefined)?.sum;
        this.sendHistoryAnswer(
          transport,
          fromN as number,
          typeof sum === "string" && /^[0-9a-f]{16}$/.test(sum) ? sum : null,
        );
      }
      return;
    }
    if (env.type === "history") return; // only hosts send history
    if (env.type === this.rules.wireType) {
      const parsed = this.rules.parse(
        this.rules.wireType === "action" ? withoutFlags(env.payload) : env.payload,
      );
      if (!parsed) {
        // Not a move at all: tell the sender, so its board can recover.
        if (this.rules.wireType === "move") this.rejectMove(link, "Invalid move");
        return;
      }
      try {
        if (this.rules.wireType === "action") {
          this.hostGenericAction(fromPeerId, parsed.action, env.payload);
        } else {
          this.hostApplyAndRelay(fromPeerId, parsed.action);
        }
      } catch (err) {
        if (this.rules.wireType === "move") {
          // The mover's app restores the host's position. Not an error here.
          this.rejectMove(link, rejectReason(err));
        } else {
          this.reportError(err);
        }
      }
      return;
    }
    if (env.type === "move") return;
    if (env.type === "action") {
      const action = (env.payload as { action?: unknown } | null | undefined)?.action;
      try {
        this.hostApplyAndRelayAction(fromPeerId, action);
      } catch (err) {
        this.reportError(err);
      }
      return;
    }
    if (env.type === "sync-request") {
      this.trySendRaw(transport, {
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
    if (env.type === "resign" || env.type === "draw-offer") {
      // Relayed without whatever payload the sender attached.
      this.relayToOthers(fromPeerId, { ...env, payload: undefined });
      return;
    }
    if (env.type === "draw-reply") {
      const accept = (env.payload as { accept?: unknown } | null | undefined)?.accept;
      if (typeof accept !== "boolean") return;
      this.relayToOthers(fromPeerId, { ...env, payload: { accept } });
    }
  }

  /** Host: refuse a move. Only the mover hears of it, with the host's position. */
  private rejectMove(link: PeerLink, reason: string): void {
    this.trySendRaw(link.transport, {
      type: "move-reject",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: this.peerId,
      payload: { reason, state: this.rules.snapshot() },
    });
  }

  private onGuestChannelMessage(raw: string): void {
    this.guarded(() => this.handleGuestChannelMessage(raw));
  }

  private handleGuestChannelMessage(raw: string): void {
    if (this.ended) return;
    let env: P2pEnvelope;
    try {
      env = decodeEnvelope(raw);
    } catch (err) {
      this.reportError(err);
      return;
    }
    if (env.sessionId !== this.sessionId || env.gameId !== this.gameId) return;
    this.guestMissedPongs = 0; // the host is there
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = null;
    if (env.type !== "ping" && env.type !== "pong" && env.type !== "ack") {
      if (!this.seqIn.accept(env.fromPeerId, env.seq)) return;
    }
    if (env.type === "ping") {
      if (this.guestTransport) {
        this.trySendRaw(this.guestTransport, {
          type: "pong",
          sessionId: this.sessionId,
          seq: this.seqOut.issue(),
          gameId: this.gameId,
          fromPeerId: this.peerId,
        });
      }
      return;
    }
    if (env.type === "welcome") {
      const welcome = parseWelcomePayload(env.payload);
      if (!welcome) {
        this.reportError(new P2pError("protocol", "Bad welcome from the host"));
        return;
      }
      this.rules.load(welcome.state);
      this.playersInternal = welcome.players;
      this.seatedOnce = true;
      if (welcome.gameStarted === true) this.markStarted();
      this.events.onSync?.(welcome.state);
      if (welcome.rejoinToken && welcome.rejoinToken !== this.token) {
        this.token = welcome.rejoinToken;
        this.events.onRejoinToken?.(welcome.rejoinToken);
      }
      if (this.episode) {
        // Back in: same seat, full state.
        this.completeEpisode();
      } else if (!this.welcomed) {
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
      const state = parseSyncState(env.payload);
      if (!state) {
        this.reportError(new P2pError("protocol", "Bad sync from the host"));
        return;
      }
      this.rules.load(state);
      this.events.onSync?.(state);
      return;
    }
    if (env.type === "match-started") {
      this.markStarted();
      return;
    }
    if (env.type === "history") {
      if (this.rules.wireType === "action") this.guestHistoryPart(env);
      return;
    }
    if (env.type === "action" && this.rules.wireType === "action") {
      this.guestGenericEcho(env);
      return;
    }
    if (env.type === this.rules.wireType) {
      const r = this.rules.applyEcho(env.payload);
      if (r.kind === "applied") {
        this.markStarted();
        // The mover already knows its own move: it is in the history, but the
        // app is not told about it as a peer's move.
        const own = r.event.type === "move" && env.fromPeerId === this.peerId;
        if (!own) this.emitRulesEvent(r.event, env.fromPeerId);
      } else if (r.kind === "gap") {
        this.requestSync();
      }
      return;
    }
    if (env.type === "move") return;
    if (env.type === "action") {
      const action = (env.payload as { action?: unknown } | null | undefined)?.action;
      this.markStarted();
      this.events.onPeerAction?.(action, env.fromPeerId);
      return;
    }
    if (env.type === "move-reject") {
      const reject = parseMoveReject(env.payload);
      if (!reject) {
        this.reportError(new P2pError("protocol", "Bad move-reject from the host"));
        return;
      }
      // Put the board back to the host's position, then tell the app.
      this.rules.load(reject.state);
      this.events.onMoveRejected?.(reject.reason, reject.state);
      return;
    }
    if (env.type === "error") {
      const p = (typeof env.payload === "object" && env.payload !== null
        ? env.payload
        : {}) as { message?: unknown; kind?: unknown };
      this.reportError(
        new P2pError(
          p.kind === "illegal-move" ? "illegal-move" : "protocol",
          typeof p.message === "string" ? p.message.slice(0, 200) : "Peer error",
        ),
      );
      return;
    }
    if (env.type === "bye") this.endMatch();
  }

  /**
   * Guest: the host said goodbye. The match is over, not interrupted: stop
   * everything that could start it again (ping, retries, token, transport), so
   * that the channel closing afterwards, a missed ping or a late signal cannot
   * turn this into a reconnect. close() still works.
   */
  private endMatch(): void {
    if (this.ended || this.failed || this.closed) return;
    this.ended = true;
    this.token = null;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.clearGuestTimers();
    const transport = this.guestTransport;
    this.guestTransport = null;
    try {
      transport?.close();
    } catch {
      /* ignore */
    }
    this.setStatus("paused");
    this.events.onPeerLeft?.();
    this.events.onError?.(new P2pError("host-left", "Host left; game ended"));
  }
  /**
   * Host: let the rules plug-in validate and apply an action, then echo the
   * result to every guest (including the sender), in host order.
   * Seat 0 is the host; a guest's seat comes from its link.
   */
  private hostApplyAndRelay(fromPeerId: string, action: unknown, meta: ActionMeta = NO_META): void {
    const seat =
      fromPeerId === this.peerId ? 0 : (this.links.get(fromPeerId)?.seat ?? -1);
    const res = this.rules.apply(action, seat);
    if (!res.ok) {
      throw new P2pError(res.kind ?? "illegal-move", res.reason);
    }
    // A transient action is a heartbeat, not a move: it must not close the seats.
    if (!meta.transient) this.markStarted();
    if (this.rules.wireType === "action") {
      this.relayGeneric(fromPeerId, seat, res, meta);
      return;
    }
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

  /**
   * Generic sessions, a guest's action. A repeated action ID from the same seat
   * is never applied again. The sender gets the original echo back, and nobody
   * else does. The seat comes from the link, never from the message.
   */
  private hostGenericAction(fromPeerId: string, input: unknown, payload: unknown): void {
    // The same send limit as the guest's: an oversized action is refused, not applied.
    const action = copyAction(input);
    const link = this.links.get(fromPeerId);
    const flags = (payload ?? {}) as { transient?: unknown; aid?: unknown };
    const transient = flags.transient === true;
    const aid = typeof flags.aid === "string" && AID_PATTERN.test(flags.aid) ? flags.aid : null;
    if (link && !transient && aid !== null) {
      const prior = this.seenAids.get(link.seat)?.get(aid);
      if (prior !== undefined) {
        this.resendOriginal(link.transport, prior, link.peerId, aid);
        return;
      }
    }
    this.hostApplyAndRelay(fromPeerId, action, { transient, aid });
  }

  /**
   * Host: answer with the entries after `fromN`, in parts. The last part has
   * done: true. An answer always has at least one part, even an empty one, so a
   * guest never waits for one that does not come.
   */
  private sendHistoryAnswer(
    transport: P2pTransport,
    fromN: number | null,
    sum: string | null,
  ): void {
    if (this.rules.wireType !== "action") return;
    // No number: the whole list (a first join, or a reload). A number needs the same
    // checksum at that number, or the whole list goes out marked reset (R23.13).
    let from = 0;
    let reset = false;
    if (fromN !== null) {
      from = fromN;
      if (fromN > this.actionLog.lastNo || sum === null || sum !== this.actionLog.checksumAt(fromN)) {
        from = 0;
        reset = true;
      }
    }
    const batches = this.actionLog.parts(from);
    const list: StoredAction[][] = batches.length > 0 ? batches : [[]];
    list.forEach((actions, i) => {
      this.trySendRaw(transport, {
        type: "history",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId: this.peerId,
        payload: {
          actions,
          last: this.actionLog.lastNo,
          complete: this.actionLog.complete,
          done: i === list.length - 1,
          ...(reset ? { reset: true } : {}),
        },
      });
    });
  }
  /**
   * Repeat the echo of an action already applied. If the action was not stored,
   * the reply carries only `n` and `aid`: the guest clears its outbox entry on
   * any echo it already has the number for (task 15b).
   */
  private resendOriginal(transport: P2pTransport, n: number, senderId: string, aid: string): void {
    const original = this.actionLog.since(n - 1).find((e) => e.n === n);
    this.trySendRaw(transport, {
      type: "action",
      sessionId: this.sessionId,
      seq: this.seqOut.issue(),
      gameId: this.gameId,
      fromPeerId: original ? original.fromPeerId : senderId,
      payload: original ? { action: original.action, n, aid } : { n, aid },
    });
  }

  /**
   * Generic sessions, after the rules accepted an action: number it, store it,
   * and relay the echo to everyone. A transient action is relayed only. The
   * host's own actions are seat 0 with no ID.
   */
  private relayGeneric(
    fromPeerId: string,
    seat: number,
    res: { echo: unknown; event: P2pRulesEvent },
    meta: ActionMeta,
  ): void {
    const isHost = fromPeerId === this.peerId;
    const echo =
      typeof res.echo === "object" && res.echo !== null
        ? (res.echo as Record<string, unknown>)
        : {};
    const action = (res.event as { action?: unknown }).action;
    if (meta.transient) {
      this.relayToAllGuests({
        type: "action",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId,
        payload: { ...echo, transient: true },
      });
    } else {
      const aid = isHost ? null : meta.aid;
      const { n, stored } = this.actionLog.append(fromPeerId, isHost ? 0 : seat, aid, action);
      if (aid !== null) this.rememberAid(seat, aid, n);
      this.relayToAllGuests({
        type: "action",
        sessionId: this.sessionId,
        seq: this.seqOut.issue(),
        gameId: this.gameId,
        fromPeerId,
        // `stored: false` tells the guests the host did not keep it (R23.8).
        payload: { ...echo, n, aid, ...(stored ? {} : { stored: false }) },
      });
    }
    if (!isHost) this.emitRulesEvent(res.event, fromPeerId);
  }

  /** Remember an applied action ID for one seat, up to `aidWindow` of them. */
  private rememberAid(seat: number, aid: string, n: number): void {
    let seen = this.seenAids.get(seat);
    if (!seen) {
      seen = new Map<string, number>();
      this.seenAids.set(seat, seen);
    }
    seen.set(aid, n);
    if (seen.size > ACTION_LOG_LIMITS.aidWindow) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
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
    // Generic games have no rules engine: the host accepts and relays in order.
    // Refuse empty joins after start is handled at join; actions mark started.
    if (action === undefined) {
      throw new P2pError("illegal-action", "Empty action");
    }
    this.markStarted();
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
