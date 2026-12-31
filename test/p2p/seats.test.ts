import { describe, expect, it } from "vitest";
import {
  SeatTable,
  computeHostSignallingNeeded,
  computeHostStatus,
} from "../../src/p2p/seats.js";

const TOKEN_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function guest(id: string, requestId?: string) {
  return { guestId: id, displayName: id.toUpperCase(), requestId };
}

function takeSeat(t: SeatTable, seat: number, token: string | null = TOKEN_A) {
  return t.take(seat, { token, displayName: "x", legacy: token === null });
}

describe("SeatTable.admit", () => {
  it("two guests in the same tick: one reserved, one queued", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    const a = t.admit(guest("g1"), 1000);
    const b = t.admit(guest("g2"), 1000);
    expect(a).toEqual({ kind: "reserved", seat: 1 });
    expect(b).toEqual({ kind: "queued", position: 1 });
  });

  it("stores the reservation deadline", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    t.admit(guest("g1"), 20_000);
    expect(t.seat(1)).toEqual({ state: "reserved", guestId: "g1", deadline: 20_000 });
  });

  it("queues at most 5 and rejects the sixth", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    expect(t.admit(guest("g0"), 1).kind).toBe("reserved");
    for (let i = 1; i <= 5; i++) {
      expect(t.admit(guest(`q${i}`), 1)).toEqual({ kind: "queued", position: i });
    }
    expect(t.admit(guest("late"), 1)).toEqual({ kind: "full" });
    expect(t.queueLength).toBe(5);
  });

  it("honours a smaller queueMax", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 1 });
    t.admit(guest("g0"), 1);
    expect(t.admit(guest("q1"), 1).kind).toBe("queued");
    expect(t.admit(guest("q2"), 1).kind).toBe("full");
  });

  it("ignores a repeated request from a reserved or queued guest", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    t.admit(guest("g1"), 1);
    t.admit(guest("g2"), 1);
    expect(t.admit(guest("g1"), 1)).toEqual({ kind: "ignored" });
    expect(t.admit(guest("g2"), 1)).toEqual({ kind: "ignored" });
    expect(t.queueLength).toBe(1);
  });

  it("reports a guest that holds a taken seat as seated, others as full", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    t.admit(guest("g1"), 1);
    takeSeat(t, 1);
    expect(t.admit(guest("g1"), 1)).toEqual({ kind: "seated" });
    expect(t.admit(guest("g2"), 1)).toEqual({ kind: "full" });
  });

  it("group seats are independent: each guest gets the next open seat", () => {
    const t = new SeatTable({ guestSeats: 3, queueMax: 5 });
    expect(t.admit(guest("g1"), 1)).toEqual({ kind: "reserved", seat: 1 });
    expect(t.admit(guest("g2"), 1)).toEqual({ kind: "reserved", seat: 2 });
    expect(t.admit(guest("g3"), 1)).toEqual({ kind: "reserved", seat: 3 });
    expect(t.admit(guest("g4"), 1)).toEqual({ kind: "queued", position: 1 });
  });

  it("a taken seat on hold or degraded is never available", () => {
    for (const link of ["held", "degraded"] as const) {
      const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
      t.admit(guest("g1"), 1);
      takeSeat(t, 1);
      t.setLink(1, link, link === "held" ? 120_000 : null);
      expect(t.admit(guest("stranger"), 1)).toEqual({ kind: "full" });
    }
  });
});

describe("SeatTable.take and the queue", () => {
  it("drains the queue only when no seat is open or reserved", () => {
    const t = new SeatTable({ guestSeats: 3, queueMax: 5 });
    t.admit(guest("g1"), 1);
    t.admit(guest("g2"), 1);
    t.admit(guest("g3"), 1);
    t.admit(guest("g4"), 1);
    expect(takeSeat(t, 1).drained).toEqual([]);
    expect(takeSeat(t, 2).drained).toEqual([]);
    expect(takeSeat(t, 3).drained.map((g) => g.guestId)).toEqual(["g4"]);
    expect(t.queueLength).toBe(0);
  });

  it("keeps the queue while a seat is open", () => {
    const t = new SeatTable({ guestSeats: 2, queueMax: 5 });
    t.admit(guest("g1"), 1);
    t.admit(guest("g2"), 1);
    t.admit(guest("g3"), 1); // queued
    t.release(2); // g2 failed: seat 2 is open, g3 not yet promoted
    expect(takeSeat(t, 1).drained).toEqual([]);
    expect(t.queueLength).toBe(1);
    expect(t.promoteNext(5000)).toEqual({
      seat: 2,
      guest: guest("g3"),
    });
  });

  it("release then promoteNext pops the queue in arrival order", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    t.admit(guest("g1"), 1);
    t.admit(guest("g2"), 1);
    t.admit(guest("g3"), 1);
    t.release(1);
    expect(t.promoteNext(10)).toEqual({ seat: 1, guest: guest("g2") });
    expect(t.seat(1)).toEqual({ state: "reserved", guestId: "g2", deadline: 10 });
    expect(t.promoteNext(10)).toBeNull(); // no open seat
    t.release(1);
    expect(t.promoteNext(20)?.guest.guestId).toBe("g3");
    t.release(1);
    expect(t.promoteNext(30)).toBeNull(); // queue empty
  });

  it("a freed taken seat becomes open again", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    t.admit(guest("g1"), 1);
    takeSeat(t, 1);
    t.release(1);
    expect(t.seat(1)).toEqual({ state: "open" });
    expect(t.admit(guest("g2"), 1)).toEqual({ kind: "reserved", seat: 1 });
  });

  it("take requires a reserved seat", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    expect(() => takeSeat(t, 1)).toThrow();
  });

  it("take records the token, name, legacy flag and an up link", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    t.admit(guest("g1"), 1);
    t.take(1, { token: TOKEN_A, displayName: "Ann", legacy: false });
    expect(t.seat(1)).toEqual({
      state: "taken",
      guestId: "g1",
      token: TOKEN_A,
      displayName: "Ann",
      link: "up",
      holdUntil: null,
      legacy: false,
    });
  });
});

describe("SeatTable links, tokens and rebinding", () => {
  it("setLink held stores the hold deadline, up clears it", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    t.admit(guest("g1"), 1);
    takeSeat(t, 1);
    t.setLink(1, "held", 123_000);
    expect(t.seat(1)).toMatchObject({ link: "held", holdUntil: 123_000 });
    t.setLink(1, "up", null);
    expect(t.seat(1)).toMatchObject({ link: "up", holdUntil: null });
  });

  it("findByToken accepts only the exact token", () => {
    const t = new SeatTable({ guestSeats: 2, queueMax: 5 });
    t.admit(guest("g1"), 1);
    t.admit(guest("g2"), 1);
    takeSeat(t, 1, TOKEN_A);
    takeSeat(t, 2, TOKEN_B);
    expect(t.findByToken(TOKEN_A)).toBe(1);
    expect(t.findByToken(TOKEN_B)).toBe(2);
    expect(t.findByToken(TOKEN_A.slice(0, 31))).toBeNull();
    expect(t.findByToken(TOKEN_A + "a")).toBeNull();
    expect(t.findByToken("c".repeat(32))).toBeNull();
    expect(t.findByToken("")).toBeNull();
  });

  it("legacy seats have no token and never match", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    t.admit(guest("g1"), 1);
    takeSeat(t, 1, null);
    expect(t.findByToken("")).toBeNull();
    expect(t.findByToken(TOKEN_A)).toBeNull();
  });

  it("seatOf finds the taken seat of a guest", () => {
    const t = new SeatTable({ guestSeats: 2, queueMax: 5 });
    t.admit(guest("g1"), 1);
    t.admit(guest("g2"), 1);
    takeSeat(t, 2);
    expect(t.seatOf("g2")).toBe(2);
    expect(t.seatOf("g1")).toBeNull(); // only reserved
  });

  it("rebind changes the owner of a taken seat", () => {
    const t = new SeatTable({ guestSeats: 1, queueMax: 5 });
    t.admit(guest("g1"), 1);
    takeSeat(t, 1);
    t.rebind(1, "g1-new");
    expect(t.seatOf("g1-new")).toBe(1);
    expect(t.seatOf("g1")).toBeNull();
    expect(t.admit(guest("g1-new"), 1)).toEqual({ kind: "seated" });
  });
});

describe("computeHostStatus", () => {
  function table(seats: number) {
    return new SeatTable({ guestSeats: seats, queueMax: 5 });
  }
  function seat(t: SeatTable, id: string, link: "up" | "degraded" | "held" = "up") {
    const r = t.admit(guest(id), 1);
    if (r.kind !== "reserved") throw new Error("not reserved");
    takeSeat(t, r.seat);
    if (link !== "up") t.setLink(r.seat, link, link === "held" ? 9 : null);
    return r.seat;
  }
  const flags = { closed: false, matchEnded: false };

  it("closed wins over everything", () => {
    const t = table(1);
    seat(t, "g1");
    expect(computeHostStatus(t.all(), { closed: true, matchEnded: false })).toBe("closed");
  });

  it("all seats open is waiting", () => {
    expect(computeHostStatus(table(2).all(), flags)).toBe("waiting");
  });

  it("a reservation alone is connecting", () => {
    const t = table(1);
    t.admit(guest("g1"), 1);
    expect(computeHostStatus(t.all(), flags)).toBe("connecting");
  });

  it("a taken seat with its link up is connected", () => {
    const t = table(1);
    seat(t, "g1");
    expect(computeHostStatus(t.all(), flags)).toBe("connected");
  });

  it("duel: degraded or held link is reconnecting", () => {
    for (const link of ["degraded", "held"] as const) {
      const t = table(1);
      seat(t, "g1", link);
      expect(computeHostStatus(t.all(), flags)).toBe("reconnecting");
    }
  });

  it("reconnecting wins over a reservation when no link is up", () => {
    const t = table(2);
    seat(t, "g1", "held");
    t.admit(guest("g2"), 1);
    expect(computeHostStatus(t.all(), flags)).toBe("reconnecting");
  });

  it("group: one guest lost while another link is up stays connected", () => {
    const t = table(3);
    seat(t, "g1");
    const s2 = seat(t, "g2");
    seat(t, "g3");
    t.setLink(s2, "held", 99);
    expect(computeHostStatus(t.all(), flags)).toBe("connected");
    t.release(s2); // hold expired or bye
    expect(computeHostStatus(t.all(), flags)).toBe("connected");
  });

  it("group: a degraded guest does not change connected while another is up", () => {
    const t = table(2);
    const a = seat(t, "g1");
    seat(t, "g2");
    t.setLink(a, "degraded", null);
    expect(computeHostStatus(t.all(), flags)).toBe("connected");
  });

  it("group: the last guest lost with no match ended gives waiting", () => {
    const t = table(2);
    const a = seat(t, "g1");
    t.release(a);
    expect(computeHostStatus(t.all(), flags)).toBe("waiting");
  });

  it("duel: a lost seat with matchEnded is paused until a new reservation", () => {
    const t = table(1);
    const a = seat(t, "g1");
    t.release(a);
    expect(computeHostStatus(t.all(), { closed: false, matchEnded: true })).toBe("paused");
    t.admit(guest("g2"), 1);
    expect(computeHostStatus(t.all(), { closed: false, matchEnded: true })).toBe("connecting");
  });
});

describe("computeHostSignallingNeeded", () => {
  function table(seats: number) {
    return new SeatTable({ guestSeats: seats, queueMax: 5 });
  }
  function fill(t: SeatTable, id: string) {
    const r = t.admit(guest(id), 1);
    if (r.kind !== "reserved") throw new Error("not reserved");
    takeSeat(t, r.seat);
    return r.seat;
  }

  it("true while a seat is open", () => {
    expect(computeHostSignallingNeeded(table(1).all(), false)).toBe(true);
  });

  it("true while a seat is reserved", () => {
    const t = table(1);
    t.admit(guest("g1"), 1);
    expect(computeHostSignallingNeeded(t.all(), false)).toBe(true);
  });

  it("false when every seat is taken with its link up", () => {
    const t = table(2);
    fill(t, "g1");
    fill(t, "g2");
    expect(computeHostSignallingNeeded(t.all(), false)).toBe(false);
  });

  it("true when one taken seat is degraded or held", () => {
    for (const link of ["degraded", "held"] as const) {
      const t = table(2);
      const a = fill(t, "g1");
      fill(t, "g2");
      t.setLink(a, link, link === "held" ? 9 : null);
      expect(computeHostSignallingNeeded(t.all(), false)).toBe(true);
    }
  });

  it("false after close", () => {
    const t = table(1);
    expect(computeHostSignallingNeeded(t.all(), true)).toBe(false);
  });
});
