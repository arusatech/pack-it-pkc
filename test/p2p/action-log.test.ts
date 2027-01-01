import { describe, expect, it } from "vitest";
import { ActionLog, ACTION_LOG_LIMITS } from "../../src/p2p/action-log.js";
import { utf8ByteLength } from "../../src/p2p/messages.js";

const AID = "0123456789abcdef";
const big = (chars: number) => "x".repeat(chars);

function logWith(count: number, make: (i: number) => unknown = (i) => ({ i })): ActionLog {
  const log = new ActionLog();
  for (let i = 0; i < count; i++) log.append("g1", 1, AID, make(i));
  return log;
}

describe("numbering and storage", () => {
  it("numbers from 1, stores each entry, and since() returns the stored ones after n", () => {
    const log = new ActionLog();
    expect(log.append("g1", 1, AID, { a: 1 })).toEqual({ n: 1, stored: true });
    expect(log.append("g2", 2, null, { a: 2 })).toEqual({ n: 2, stored: true });
    expect(log.append("g1", 1, AID, { a: 3 })).toEqual({ n: 3, stored: true });
    expect(log.lastNo).toBe(3);
    expect(log.since(1).map((e) => e.n)).toEqual([2, 3]);
    expect(log.since(3)).toEqual([]);
    expect(log.since(99)).toEqual([]);
    expect(log.all()[1]).toEqual({ n: 2, fromPeerId: "g2", seat: 2, aid: null, action: { a: 2 } });
  });

  it("keeps numbering after an entry that was not stored, and complete goes false for good", () => {
    const log = new ActionLog();
    log.append("g1", 1, AID, { ok: true });
    const refused = log.append("g1", 1, AID, big(ACTION_LOG_LIMITS.maxActionBytes + 10));
    expect(refused).toEqual({ n: 2, stored: false });
    expect(log.complete).toBe(false);
    expect(log.append("g1", 1, AID, { ok: true })).toEqual({ n: 3, stored: true });
    expect(log.lastNo).toBe(3);
    expect(log.complete).toBe(false);
    expect(log.all().map((e) => e.n)).toEqual([1, 3]);
  });

  it("refuses the 2,001st entry but still numbers it", () => {
    const log = logWith(ACTION_LOG_LIMITS.maxEntries);
    expect(log.complete).toBe(true);
    expect(log.append("g1", 1, AID, { over: 1 })).toEqual({
      n: ACTION_LOG_LIMITS.maxEntries + 1,
      stored: false,
    });
    expect(log.all()).toHaveLength(ACTION_LOG_LIMITS.maxEntries);
    expect(log.complete).toBe(false);
  });

  it("refuses an entry that would pass 512 KB, and keeps the stored bytes under it", () => {
    const log = logWith(100, () => big(10_000));
    const stored = log.all();
    const bytes = stored.reduce((sum, e) => sum + utf8ByteLength(JSON.stringify(e.action)), 0);
    expect(stored.length).toBeLessThan(100);
    expect(bytes).toBeLessThanOrEqual(ACTION_LOG_LIMITS.maxBytes);
    expect(log.complete).toBe(false);
  });

  it("all() and since() return copies: changing them does not change the log", () => {
    const log = logWith(2, (i) => ({ value: i }));
    const copy = log.all();
    (copy[0]!.action as { value: number }).value = 999;
    copy.length = 0;
    expect(log.all()[0]!.action).toEqual({ value: 0 });
    expect(log.all()).toHaveLength(2);
  });

  it("stores a JSON copy of the action, so later changes to the caller's object do not show", () => {
    const log = new ActionLog();
    const action = { tags: ["a"] };
    log.append("g1", 1, AID, action);
    action.tags.push("b");
    expect(log.all()[0]!.action).toEqual({ tags: ["a"] });
  });
});

describe("parts", () => {
  it("splits a long list into batches of at most 32 KiB of JSON, in order, with nothing lost", () => {
    const log = logWith(600, (i) => ({ i, text: big(200) }));
    const parts = log.parts(0);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(utf8ByteLength(JSON.stringify(part))).toBeLessThanOrEqual(
        ACTION_LOG_LIMITS.partBytes,
      );
    }
    const flat = parts.flat();
    expect(flat).toEqual(log.since(0));
    expect(flat.map((e) => e.n)).toEqual(Array.from({ length: 600 }, (_, i) => i + 1));
  });

  it("starts after fromN, and is empty when fromN is already the last number", () => {
    const log = logWith(5);
    expect(log.parts(3).flat().map((e) => e.n)).toEqual([4, 5]);
    expect(log.parts(5)).toEqual([]);
  });
});

describe("validate: a list from a peer or from storage", () => {
  const good = () => [
    { n: 1, fromPeerId: "g1", seat: 1, aid: AID, action: { a: 1 } },
    { n: 3, fromPeerId: "g2", seat: 2, aid: null, action: { a: 2 } },
  ];

  it("accepts a valid list with gaps, and returns copies", () => {
    const list = good();
    const out = ActionLog.validate(list, 3, 4);
    expect(out).toEqual(list);
    expect(out).not.toBe(list);
  });

  it("accepts an empty list", () => {
    expect(ActionLog.validate([], 0, 4)).toEqual([]);
  });

  it("refuses a list that is not an array", () => {
    expect(ActionLog.validate({ 0: good()[0] }, 3, 4)).toBeNull();
    expect(ActionLog.validate("list", 3, 4)).toBeNull();
  });

  it.each([
    ["a fractional n", { n: 1.5 }],
    ["a string n", { n: "1" }],
    ["NaN", { n: Number.NaN }],
    ["zero", { n: 0 }],
  ])("refuses %s", (_name, patch) => {
    const list = [{ ...good()[0]!, ...patch }];
    expect(ActionLog.validate(list, 3, 4)).toBeNull();
  });

  it("refuses numbers out of order, and a duplicate number", () => {
    const backwards = [good()[1]!, good()[0]!];
    expect(ActionLog.validate(backwards, 3, 4)).toBeNull();
    const dup = [good()[0]!, { ...good()[0]! }];
    expect(ActionLog.validate(dup, 3, 4)).toBeNull();
  });

  it("refuses a number above lastNo, and a lastNo that is not a whole number", () => {
    expect(ActionLog.validate(good(), 2, 4)).toBeNull();
    expect(ActionLog.validate(good(), 2.5, 4)).toBeNull();
    expect(ActionLog.validate(good(), "3", 4)).toBeNull();
  });

  it.each([
    ["seat above the maximum", { seat: 5 }],
    ["a fractional seat", { seat: 1.5 }],
    ["a negative seat", { seat: -1 }],
  ])("refuses %s", (_name, patch) => {
    const list = [{ ...good()[0]!, ...patch }];
    expect(ActionLog.validate(list, 3, 4)).toBeNull();
  });

  it("accepts seat 0 (the host) when its aid is null", () => {
    const list = [{ ...good()[0]!, seat: 0, aid: null }];
    expect(ActionLog.validate(list, 3, 4)).toEqual([
      { n: 1, fromPeerId: "g1", seat: 0, aid: null, action: { a: 1 } },
    ]);
  });

  it("refuses seat 0 with an action ID: the host has none", () => {
    const list = [{ ...good()[0]!, seat: 0, aid: AID }];
    expect(ActionLog.validate(list, 3, 4)).toBeNull();
  });

  it.each([
    ["an aid that is too short", "abc"],
    ["an aid with upper case", "0123456789ABCDEF"],
    ["an aid that is not hex", "0123456789abcdeg"],
    ["an aid that is a number", 12345],
  ])("refuses %s", (_name, aid) => {
    const list = [{ ...good()[0]!, aid }];
    expect(ActionLog.validate(list, 3, 4)).toBeNull();
  });

  it("refuses an empty or overlong fromPeerId", () => {
    expect(ActionLog.validate([{ ...good()[0]!, fromPeerId: "" }], 3, 4)).toBeNull();
    expect(ActionLog.validate([{ ...good()[0]!, fromPeerId: "x".repeat(257) }], 3, 4)).toBeNull();
    expect(ActionLog.validate([{ ...good()[0]!, fromPeerId: 7 }], 3, 4)).toBeNull();
  });

  it("refuses an action that is not JSON-safe", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(ActionLog.validate([{ ...good()[0]!, action: cyclic }], 3, 4)).toBeNull();
    expect(ActionLog.validate([{ ...good()[0]!, action: 10n }], 3, 4)).toBeNull();
    const { action: _drop, ...noAction } = good()[0]!;
    expect(ActionLog.validate([noAction], 3, 4)).toBeNull();
  });

  it("refuses one action above 16 KiB", () => {
    const list = [{ ...good()[0]!, action: big(ACTION_LOG_LIMITS.maxActionBytes + 10) }];
    expect(ActionLog.validate(list, 3, 4)).toBeNull();
  });

  it("refuses more than 2,000 entries", () => {
    const list = Array.from({ length: ACTION_LOG_LIMITS.maxEntries + 1 }, (_, i) => ({
      n: i + 1,
      fromPeerId: "g1",
      seat: 1,
      aid: null,
      action: 0,
    }));
    expect(ActionLog.validate(list, list.length, 4)).toBeNull();
  });

  it("refuses a list that passes 512 KB in total", () => {
    const list = Array.from({ length: 60 }, (_, i) => ({
      n: i + 1,
      fromPeerId: "g1",
      seat: 1,
      aid: null,
      action: big(10_000),
    }));
    expect(ActionLog.validate(list, 60, 4)).toBeNull();
  });
});
