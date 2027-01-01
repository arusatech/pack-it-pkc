/**
 * The ordered action list of a generic session (R23). Pure: no timers, no I/O.
 * Internal: not exported from `index.ts`.
 *
 * Every numbered action takes the next number, even one that is not stored.
 * Numbers never restart, so a later echo never reuses one. Once anything is not
 * stored, `complete` stays false for good.
 */
import { P2pError } from "./errors.js";
import { utf8ByteLength } from "./messages.js";
import type { P2pAction } from "./types.js";

export type { P2pAction };

/** A stored entry: a public entry plus the seat and action ID the host needs. */
export type StoredAction = P2pAction & { seat: number; aid: string | null };

export const ACTION_LOG_LIMITS = {
  maxEntries: 2000,
  maxBytes: 512 * 1024,
  maxActionBytes: 16 * 1024,
  /** One limit on an action's JSON, from sendAction to the host, the echo and resends (task 15b). */
  sendBytes: 32 * 1024,
  partBytes: 32 * 1024,
  maxOutbox: 100,
  aidWindow: 256,
} as const;

/** Same limit as `MAX_ID_LENGTH` in messages.ts. */
const MAX_PEER_ID = 256;
const AID = /^[0-9a-f]{16}$/;

type Rec = {
  n: number;
  fromPeerId: string;
  seat: number;
  aid: string | null;
  /** The action as JSON text, so callers get a fresh copy each time. */
  json: string;
  bytes: number;
  /** Running checksum of the stored list up to and including this entry (R23.13). */
  sum: string;
};

/**
 * Copy an action at the call, and check it: JSON-safe, and within `sendBytes`.
 * Throws `illegal-action` or `oversized-message`. The copy is what gets sent.
 */
export function copyAction(action: unknown): unknown {
  let json: string | undefined;
  try {
    json = JSON.stringify(action);
  } catch {
    throw new P2pError("illegal-action", "The action is not JSON-safe");
  }
  if (json === undefined) throw new P2pError("illegal-action", "Empty action");
  if (utf8ByteLength(json) > ACTION_LOG_LIMITS.sendBytes) {
    throw new P2pError("oversized-message", "The action is too large");
  }
  return JSON.parse(json);
}

/** The checksum of an empty list. */
export const GENESIS_SUM = "0000000000000000";

/** 32-bit FNV-1a, as 8 hex characters. Not a security hash: it only shows a list has changed. */
function fnvHex(text: string, seed: number): string {
  let h = seed;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** The checksum after one more stored entry. `json` is the action as JSON text. */
function sumStep(prev: string, n: number, fromPeerId: string, json: string): string {
  const text = JSON.stringify([prev, n, fromPeerId, json]);
  return fnvHex(text, 0x811c9dc5) + fnvHex(text, 0x9747b28c);
}

/** The checksum of a whole list of stored entries (as `getActions()` returns them). */
export function checksumOfList(list: { n: number; fromPeerId: string; action: unknown }[]): string {
  let sum = GENESIS_SUM;
  for (const e of list) {
    sum = sumStep(sum, e.n, e.fromPeerId, safeJson(e.action) ?? "null");
  }
  return sum;
}

/** JSON text of a value, or null when the value is not JSON-safe. */
function safeJson(value: unknown): string | null {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? null : text;
  } catch {
    return null;
  }
}

export class ActionLog {
  private entries: Rec[] = [];
  private totalBytes = 0;
  private last = 0;
  private full = false;

  /** Number the entry, and store it unless a limit says no. */
  append(
    fromPeerId: string,
    seat: number,
    aid: string | null,
    action: unknown,
  ): { n: number; stored: boolean } {
    this.last += 1;
    const n = this.last;
    const json = safeJson(action);
    const bytes = json === null ? 0 : utf8ByteLength(json);
    const fits =
      json !== null &&
      bytes <= ACTION_LOG_LIMITS.maxActionBytes &&
      this.entries.length < ACTION_LOG_LIMITS.maxEntries &&
      this.totalBytes + bytes <= ACTION_LOG_LIMITS.maxBytes;
    if (!fits || json === null) {
      this.full = true;
      return { n, stored: false };
    }
    const sum = sumStep(this.lastSum(), n, fromPeerId, json);
    this.entries.push({ n, fromPeerId, seat, aid, json, bytes, sum });
    this.totalBytes += bytes;
    return { n, stored: true };
  }

  /** Restore a saved list into an empty log (a resumed host). The entries must be validated already. */
  restore(entries: StoredAction[], lastNo: number, complete: boolean): void {
    let sum = GENESIS_SUM;
    this.entries = entries.map((e) => {
      const json = safeJson(e.action) ?? "null";
      sum = sumStep(sum, e.n, e.fromPeerId, json);
      return {
        n: e.n,
        fromPeerId: e.fromPeerId,
        seat: e.seat,
        aid: e.aid,
        json,
        bytes: utf8ByteLength(json),
        sum,
      };
    });
    this.totalBytes = this.entries.reduce((sum, e) => sum + e.bytes, 0);
    this.last = lastNo;
    this.full = !complete;
  }

  /**
   * The checksum of the stored entries up to number `n`: the checksum after the
   * last stored entry at or below `n`, or the empty list's checksum.
   */
  checksumAt(n: number): string {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]!.n <= n) return this.entries[i]!.sum;
    }
    return GENESIS_SUM;
  }

  private lastSum(): string {
    const last = this.entries[this.entries.length - 1];
    return last ? last.sum : GENESIS_SUM;
  }

  /** Stored entries with a number above `n`. Copies. */
  since(n: number): StoredAction[] {
    return this.entries.filter((e) => e.n > n).map((e) => this.toStored(e));
  }

  /** Every stored entry. Copies. */
  all(): StoredAction[] {
    return this.entries.map((e) => this.toStored(e));
  }

  /** The list can no longer be complete (for example, an old guest joined). Sticky. */
  markIncomplete(): void {
    this.full = true;
  }

  /** False once any entry was not stored. Sticky. */
  get complete(): boolean {
    return !this.full;
  }

  /** The last number given, stored or not. */
  get lastNo(): number {
    return this.last;
  }

  /**
   * Stored entries after `fromN`, in batches. Each batch's JSON is at most
   * `partBytes`. Concatenated, the batches are `since(fromN)`.
   */
  parts(fromN: number): StoredAction[][] {
    const out: StoredAction[][] = [];
    let current: StoredAction[] = [];
    let bytes = 2; // the two brackets of the array
    for (const e of this.entries) {
      if (e.n <= fromN) continue;
      const item = this.toStored(e);
      const size = utf8ByteLength(JSON.stringify(item));
      const comma = current.length > 0 ? 1 : 0;
      if (current.length > 0 && bytes + comma + size > ACTION_LOG_LIMITS.partBytes) {
        out.push(current);
        current = [];
        bytes = 2;
      }
      bytes += (current.length > 0 ? 1 : 0) + size;
      current.push(item);
    }
    if (current.length > 0) out.push(current);
    return out;
  }

  /**
   * Check a list from a peer or from storage. Returns fresh copies, or null when
   * anything is wrong. `lastNo` is the last number the list may reach; `maxSeat`
   * is the highest guest seat.
   */
  static validate(list: unknown, lastNo: unknown, maxSeat: number): StoredAction[] | null {
    if (!Number.isSafeInteger(lastNo) || (lastNo as number) < 0) return null;
    const last = lastNo as number;
    if (!Array.isArray(list) || list.length > ACTION_LOG_LIMITS.maxEntries) return null;
    const out: StoredAction[] = [];
    let prev = 0;
    let total = 0;
    for (const raw of list) {
      if (typeof raw !== "object" || raw === null) return null;
      const e = raw as Record<string, unknown>;
      const n = e.n;
      if (!Number.isSafeInteger(n) || (n as number) < 1 || (n as number) <= prev) return null;
      if ((n as number) > last) return null;
      if (typeof e.fromPeerId !== "string" || e.fromPeerId.length < 1) return null;
      if (e.fromPeerId.length > MAX_PEER_ID) return null;
      if (!Number.isSafeInteger(e.seat) || (e.seat as number) < 0 || (e.seat as number) > maxSeat) {
        return null;
      }
      // Seat 0 is the host, which has no action ID.
      if (e.seat === 0 && e.aid !== null && e.aid !== undefined) return null;
      if (e.aid !== null && (typeof e.aid !== "string" || !AID.test(e.aid))) return null;
      if (!("action" in e)) return null;
      const json = safeJson(e.action);
      if (json === null) return null;
      const bytes = utf8ByteLength(json);
      if (bytes > ACTION_LOG_LIMITS.maxActionBytes) return null;
      total += bytes;
      if (total > ACTION_LOG_LIMITS.maxBytes) return null;
      prev = n as number;
      out.push({
        n: n as number,
        fromPeerId: e.fromPeerId,
        seat: e.seat as number,
        aid: (e.aid as string | null) ?? null,
        action: JSON.parse(json),
      });
    }
    return out;
  }

  private toStored(e: Rec): StoredAction {
    return {
      n: e.n,
      fromPeerId: e.fromPeerId,
      seat: e.seat,
      aid: e.aid,
      action: JSON.parse(e.json),
    };
  }
}
