# Review changes for the P2P tiny server plan

Apply every change below to `requirements.md` and `design.md`. Give each one a failing-first test in `design.md` section 12. Then write `tasks.md` and stop for approval. Do not write code yet.

Fix G (close the transport when a guest fails) is already in the plan and approved. The `requestId` in the `offer` is also approved.

## Update the notes

- The code that the plan calls "uncommitted" is now committed and pushed in `fa60022` on `feature/p2p-tiny-server`. Update `requirements.md` section 0 and `design.md` section 8.2.
- Baseline on that commit: 260 tests pass, `tsc --noEmit` has no errors, and the build succeeds. Confirm this yourself in the first task.

## A. Confirm both sides before taking a seat

An open channel on the host does not prove that the guest's side opened.

- When its channel opens, the guest sends `hello` first. This applies to a first join and to a reconnect.
- The host calls `take()` or `swapLink()` only after that `hello` arrives on the new link, inside the existing 20 s or 15 s limit. Then it sends `welcome`.
- Handle this `hello` outside the old link's sequence tracking.
- The guest keeps its 3 s retry and 120 s timers until `welcome` arrives, not only until the channel opens.
- Old card guests already send `hello`, so the same rule works for them.
- This changes `design.md` 4, 8.5 and 8.6.

Test: the host side opens but the guest side never does. The seat is not taken, and the next queued guest gets it. Repeat for a reconnect: the seat stays held and a later retry succeeds.

## B. One reconnect attempt per seat

- A newer `requestId` with a valid token replaces an attempt that is already in progress for that seat. Close the older attempt.
- A repeat of the same `requestId` is still ignored while its attempt is running.

Test: two reconnects with different `requestId`s for one seat. Only the newer one completes, and the older transport is closed.

## C. Seated guest that lost its token

- Answer its `join-request` with `session-full` and echo its `requestId`.
- This replaces the silent ignore in R1.7, R11.5 and `design.md` sections 3 and 4, and removes the last risk in section 13. It is safe, because a guest ignores replies to old `requestId`s.
- Still ignore a `join-request` with no `requestId` from a seated guest.
- A guest that is only reserved or queued is still ignored, as now.
- Update test 2c to match.

## D. New optional event: `onSignallingNeeded?(needed: boolean)`

- Fire it once at the start, and then only when the value changes.
- Host: `true` while any seat is open, reserved, degraded or held. `false` when every seat is taken with its link up, or after close.
- Guest: `true` until connected, and again while reconnecting. `false` after a failure or close.
- Reason: in a full group game the host correctly stays `connected` when one guest drops, so the app cannot tell from the status that it must listen for the rejoin.
- This is an addition to the shared interface (R8). The other repo's prompt already has it.

Test: full group game, one guest drops. The host status stays `connected`, the event fires `true`, the guest rejoins, and the event fires `false`.

## E. Old card guests in saved host data

- `exportHostState()` leaves out old card guests, because they have no rejoin token.
- Document in the JSDoc that for cards, `resume` restores seats only, not game actions.

Test: export with one old and one new card guest. Only the new one is saved, and `resume` accepts the result.

## F. Generic core

Internal structure only. The shared public interface does not change.

- The core has the session ID, seats, queue, signalling, reconnect, host export and resume, and message delivery. It must not import `chess.js` or contain chess rules.
- An internal rules plug-in validates and applies an action (from which seat, to which state), takes a snapshot, and loads a snapshot.
- Chess is one plug-in and uses `ChessSyncEngine`. Cards use a pass-through plug-in that accepts actions as they do today.
- Keep all time limits and the queue size in one defaults object that can be overridden internally and in tests.
- Do not export the plug-in interface. Do not add ride, payment or other new features.

Test: a test-only shared-counter plug-in works through join, action, reconnect and resume without chess.

## Order for `tasks.md`

Use small tasks. Each one ends with all tests passing, and I will commit after each.

1. Baseline test and build run
2. Types and message parsers
3. Seats
4. Rules plug-in
5. Transport
6. Join flow
7. Moves
8. Reconnect
9. Host restart
10. Old card guests
11. Changelog, and the final list of exported changes

In `tasks.md`, name the requirement IDs and tests that each task covers. Every test in `design.md` section 12 must belong to a task.
