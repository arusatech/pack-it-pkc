/**
 * Seat table for the host ("tiny server"): which guest seats are open,
 * reserved or taken, the join queue, and the pure functions that turn the
 * table into a host status and a "keep listening for signals" hint.
 *
 * Pure logic. No timers, no I/O: the session owns the timers.
 */

import type { P2pStatus } from "./types.js";

/**
 * Link of a taken seat.
 * - up: transport connected
 * - degraded: transport reported "disconnected" (inside the grace period)
 * - held: transport closed or failed; the seat is held for the guest
 */
export type LinkState = "up" | "degraded" | "held";

export type Seat =
  | { state: "open" }
  | { state: "reserved"; guestId: string; deadline: number }
  | {
      state: "taken";
      guestId: string;
      /** Null only for old card guests, who cannot rejoin. */
      token: string | null;
      displayName: string;
      link: LinkState;
      /** Unix ms when a held seat is released; null unless link is "held". */
      holdUntil: number | null;
      legacy: boolean;
    };

export type SeatGuest = {
  guestId: string;
  displayName: string;
  requestId?: string;
  /** An old card guest: no ids, no rejoin token. */
  legacy?: boolean;
};

export type AdmitResult =
  | { kind: "reserved"; seat: number }
  | { kind: "queued"; position: number }
  /** Already reserved or queued. */
  | { kind: "ignored" }
  /** Already holds a taken seat. */
  | { kind: "seated" }
  | { kind: "full" };

export type TakeInfo = {
  token: string | null;
  displayName: string;
  legacy: boolean;
};

export type SeatTableOptions = {
  /** Guest seats only (the host is not a seat). Duel: 1. Group: up to 5. */
  guestSeats: number;
  queueMax: number;
};

/** Compare two strings without stopping at the first difference. */
function safeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/**
 * Seats are numbered from 1 (seat 0 is the host). Every method runs
 * synchronously, so two requests in the same tick cannot both get a seat.
 */
export class SeatTable {
  private seats: Seat[];
  private queue: SeatGuest[] = [];
  private queueMax: number;

  constructor(opts: SeatTableOptions) {
    this.seats = Array.from({ length: Math.max(1, opts.guestSeats) }, () => ({
      state: "open" as const,
    }));
    this.queueMax = opts.queueMax;
  }

  get queueLength(): number {
    return this.queue.length;
  }

  /** All seats, in order (index 0 is seat 1). */
  all(): readonly Seat[] {
    return this.seats;
  }

  seat(n: number): Seat {
    const s = this.seats[n - 1];
    if (!s) throw new RangeError(`No seat ${n}`);
    return s;
  }

  /** Taken seat owned by this guest, or null. */
  seatOf(guestId: string): number | null {
    for (let i = 0; i < this.seats.length; i++) {
      const s = this.seats[i]!;
      if (s.state === "taken" && s.guestId === guestId) return i + 1;
    }
    return null;
  }

  /** Decide what to do with a join request. `deadline` is used if it reserves. */
  admit(guest: SeatGuest, deadline: number): AdmitResult {
    if (this.seatOf(guest.guestId) !== null) return { kind: "seated" };
    for (const s of this.seats) {
      if (s.state === "reserved" && s.guestId === guest.guestId) {
        return { kind: "ignored" };
      }
    }
    if (this.queue.some((q) => q.guestId === guest.guestId)) {
      return { kind: "ignored" };
    }
    const open = this.seats.findIndex((s) => s.state === "open");
    if (open >= 0) {
      this.seats[open] = { state: "reserved", guestId: guest.guestId, deadline };
      return { kind: "reserved", seat: open + 1 };
    }
    const anyReserved = this.seats.some((s) => s.state === "reserved");
    if (anyReserved && this.queue.length < this.queueMax) {
      this.queue.push(guest);
      return { kind: "queued", position: this.queue.length };
    }
    return { kind: "full" };
  }

  /**
   * Reserved seat becomes taken. Returns the queued guests that must be
   * rejected with session-full: all of them, but only when no seat is open
   * or reserved. Otherwise the queue stays.
   */
  take(seat: number, info: TakeInfo): { drained: SeatGuest[] } {
    const s = this.seat(seat);
    if (s.state !== "reserved") {
      throw new Error(`Seat ${seat} is not reserved`);
    }
    this.seats[seat - 1] = {
      state: "taken",
      guestId: s.guestId,
      token: info.token,
      displayName: info.displayName,
      link: "up",
      holdUntil: null,
      legacy: info.legacy,
    };
    const stillFree = this.seats.some(
      (x) => x.state === "open" || x.state === "reserved",
    );
    if (stillFree) return { drained: [] };
    return { drained: this.queue.splice(0) };
  }

  /** A reserved or taken seat becomes open (failure, expiry or bye). */
  release(seat: number): void {
    this.seat(seat);
    this.seats[seat - 1] = { state: "open" };
  }

  /**
   * Give the oldest queued guest an open seat. Returns null when the queue is
   * empty or no seat is open.
   */
  promoteNext(deadline: number): { seat: number; guest: SeatGuest } | null {
    if (this.queue.length === 0) return null;
    const open = this.seats.findIndex((s) => s.state === "open");
    if (open < 0) return null;
    const guest = this.queue.shift()!;
    this.seats[open] = { state: "reserved", guestId: guest.guestId, deadline };
    return { seat: open + 1, guest };
  }

  /** Set the link of a taken seat. `holdUntil` is kept only for "held". */
  setLink(seat: number, link: LinkState, holdUntil: number | null): void {
    const s = this.seat(seat);
    if (s.state !== "taken") throw new Error(`Seat ${seat} is not taken`);
    this.seats[seat - 1] = {
      ...s,
      link,
      holdUntil: link === "held" ? holdUntil : null,
    };
  }

  /**
   * Restart: a saved guest takes its seat again, with no link. The seat is
   * held until `holdUntil`, so only the owner's token can get back in.
   */
  restoreHeld(
    seat: number,
    guest: { guestId: string; token: string; displayName: string },
    holdUntil: number,
  ): void {
    const s = this.seat(seat);
    if (s.state !== "open") throw new Error(`Seat ${seat} is not open`);
    this.seats[seat - 1] = {
      state: "taken",
      guestId: guest.guestId,
      token: guest.token,
      displayName: guest.displayName,
      link: "held",
      holdUntil,
      legacy: false,
    };
  }
  /** Seat whose rejoin token equals `token`, or null. Constant-time compare. */
  findByToken(token: string): number | null {
    let found: number | null = null;
    for (let i = 0; i < this.seats.length; i++) {
      const s = this.seats[i]!;
      if (s.state !== "taken" || s.token === null) continue;
      if (safeEqual(s.token, token) && found === null) found = i + 1;
    }
    return found;
  }

  /** A returning guest keeps the seat under a new peer ID. */
  rebind(seat: number, newGuestId: string): void {
    const s = this.seat(seat);
    if (s.state !== "taken") throw new Error(`Seat ${seat} is not taken`);
    this.seats[seat - 1] = { ...s, guestId: newGuestId };
  }
}

/**
 * Host status from the seat table. The one place that decides it.
 * - matchEnded: a duel lost its guest (hold expired or bye) and nobody has
 *   been reserved since.
 */
export function computeHostStatus(
  seats: readonly Seat[],
  flags: { closed: boolean; matchEnded: boolean },
): P2pStatus {
  if (flags.closed) return "closed";
  const taken = seats.filter(
    (s): s is Extract<Seat, { state: "taken" }> => s.state === "taken",
  );
  if (taken.some((s) => s.link === "up")) return "connected";
  if (taken.length > 0) return "reconnecting";
  if (seats.some((s) => s.state === "reserved")) return "connecting";
  if (flags.matchEnded) return "paused";
  return "waiting";
}

/**
 * True while the app must keep listening for signals: any seat is open,
 * reserved, degraded or held. False when every seat is taken with its link
 * up, and after close.
 */
export function computeHostSignallingNeeded(
  seats: readonly Seat[],
  closed: boolean,
): boolean {
  if (closed) return false;
  return seats.some((s) => s.state !== "taken" || s.link !== "up");
}
