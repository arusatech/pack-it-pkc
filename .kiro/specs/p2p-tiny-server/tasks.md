# Tasks: P2P tiny server

Rules for every task:

- Write the listed tests first. Run them and see them fail for the stated reason. Then make the change.
- A task ends with `npm test`, `npx tsc --noEmit` and `npm run build` all passing. You commit after each task. I do not commit.
- No weakened or deleted tests, except the replacement approved in Q4 (tasks 8a and 8b).
- No new dependencies. Branch `feature/p2p-tiny-server`.
- Requirement IDs are in `requirements.md`. Test IDs are the rows in `design.md` section 12.
- Tasks 6 and 8 are split (6a/6b, 8a/8b) to keep each one small. The order you gave is unchanged.

## Task 1. Baseline test and build run

No code changes.

- Run `npm test`, `npx tsc --noEmit` and `npm run build` on `fa60022`.
- Confirm 260 tests pass, no `tsc` errors, and the build succeeds. Report any difference.
- Confirm that Vitest fake timers drive the memory transport (one throwaway check, not committed).

Covers: R10.2. Tests: none added.

## Task 2. Types, defaults and message parsers

Files: `types.ts`, `errors.ts`, `signalling.ts`, `messages.ts`, `defaults.ts` (new), `index.ts`.

- Add the shared interface types (R8): options, events including `onSignallingNeeded?`, `P2pHostState`, `P2pMoveSquares`, `P2pMoveDetail`, `P2pStatus` `"reconnecting"`, the two error kinds, `P2pInvite.v?`, `P2pChessSyncState.squares?`, and the `"join-queued"` signal kind.
- Add the `move-reject` message type, the body parsers from design section 7 (`join-request`, `reconnect`, `hello`, `offer`/`answer`, `ice`, `move`, `welcome`/`sync-state`, `move-reject`, host state), `SeqTracker.reset` and `SeqTracker.clear`.
- Add `defaults.ts` with `P2P_DEFAULTS` and `P2pLimits`.
- Export the new public types from `index.ts`. Behaviour of the session does not change.

Requirements: R6.1, R8, R4.7 (tracker), R22.3.
Failing-first tests (`messages.test.ts`, new `defaults` check): each parser accepts a valid body and returns `null` for wrong type, missing field, over-limit length and oversized bodies; non-integer or zero `seq` rejected; `SeqTracker.reset(peer)` lets `seq` 1 through again for that peer only; `SeqTracker.clear()` resets all; `P2P_DEFAULTS` holds the values in design 14.3, including `welcomeWaitMs: 5_000` and `joinWelcomeMs: 30_000`.
Section 12 rows: part of L6 (parsers).

## Task 3. Seats

Files: `seats.ts` (new), `test/p2p/seats.test.ts` (new). No session change.

- `SeatTable` with `admit` (`reserved`, `queued`, `ignored`, `seated`, `full`), `release`, `take`, `setLink`, `findByToken`, queue of `queueMax`.
- `computeHostStatus()` and `computeHostSignallingNeeded()`.

Requirements: R1.1 to R1.10, R4.3, R20.2.
Failing-first tests: two guests admitted in the same tick: one `reserved`, one `queued`; queue of 5 and the 6th is `full`; a repeated guest is `ignored`; a guest with a `taken` seat is `seated`; `take()` drains the queue only when no seat is `open` or `reserved` (row 6); `release()` pops FIFO; group seats are independent; held or degraded seats are never available; status table (group guest lost while another is up stays `connected`, duel hold expiry gives `paused`, row 5 pure part); signalling-needed table (RV-D1 pure part); `findByToken` accepts only the exact token.
Section 12 rows: 6 (pure part), 5 (pure part), L1 (pure part), RV-D1 (pure part).

## Task 4. Rules plug-in

Files: `rules.ts`, `rules-chess.ts`, `rules-cards.ts`, `session-core.ts` (new), `session.ts`, `chess-sync.ts`, `test/p2p/rules.test.ts` (new).

- Add `applyMove` and `squares` to `ChessSyncEngine`.
- Move `P2pSessionImpl` into `session-core.ts` and make it use a `P2pRules` plug-in. `session.ts` keeps the public factories, picks the plug-in, and adds an internal factory taking a plug-in and limits. Move the session's constants into `P2P_DEFAULTS`.
- Behaviour does not change. All existing tests pass unchanged.

Requirements: R22.1 to R22.4, R3.2 (engine part), R3.5 (engine part).
Failing-first tests: `chess-sync.test.ts`: `applyMove` by squares, castling, en passant, promotion, bad promotion letter, `ply` numbering, `squares` kept in order and rebuilt by `loadState`. `rules.test.ts`: RV-F1 (counter plug-in through join and action; reconnect and resume added later), RV-F2 (static check on `session-core.ts`), RV-F4 (cards plug-in keeps today's behaviour; existing group test unchanged).
Section 12 rows: RV-F1 (part), RV-F2, RV-F4, L3 (engine part).

## Task 4b. Input fixes after task 4

Done after review of task 4, before task 5. Each fix has a failing-first test.

1. The player's own `displayName` is trimmed and cut to 64 in the session constructor (host and guest), so `parsePlayers()` can accept it.
2. `createP2pHost()` throws `P2pError("protocol")` if `packId`, `peerId` or `sessionId` is empty or too long (256, 256, 128).
3. `parseHostState()` returns `null` for duplicate seat numbers, peer IDs or rejoin tokens.
4. `ChessSyncEngine.loadState()` throws `P2pError` for a bad FEN and keeps the current position.

## Task 5. Transport

Files: `transport.ts`, `test/p2p/transport.test.ts` (new, fake `RTCPeerConnection`). Session call sites adapt to the new option objects only.

- Attempt IDs and `requestId` in `offer`; `answer` and `ice` carry `attemptId`. Per-attempt ICE queue. Ignore older attempts. Guest ignores an `offer` with another `requestId`, and ignores offers while connected.
- `getIceServers` (per new connection, falls back to `iceServers`), `iceTransportPolicy`.
- `disconnected` state with the 30 s grace, `failed` is a drop at once, data channel close.
- Offer resend at most every 3 s (memory probe too). Connect loops stop when closed. One memory pipe per attempt. `legacyIds`.

Requirements: R4.2 (transport part), R4.8, R4.9, R4.12, R11.2 and R11.5 (transport part), R7.5 (transport part), R8.
Failing-first tests: bug 5 (`disconnected` then recover within 30 s stays connected; stays 30 s gives `closed`; `failed` drops at once); bug 6 (ICE before the offer is queued and applied after `setRemoteDescription`; stale-attempt ICE dropped); old-attempt `offer`/`answer`/`ice` ignored; same-attempt offer re-sends the stored answer; E4 (at most 1 offer in 3 s, at most 11 in 30 s, memory probe too); `getIceServers` called once per connection, falls back on error or empty; `iceTransportPolicy` reaches the config; guest ignores offers while connected and offers with another `requestId`; `legacyIds` accepts ID-less messages and a non-legacy transport does not.
Section 12 rows: Bug 5 (transport part), Bug 6, 1b (transport part), E4, 2c (transport part), L4 (old attempts, transport part).

## Task 6a. Join flow, host side

Files: `session-core.ts`, `seats` wiring.

- Seat reservation (20 s), queue and `join-queued`, requestId echo, `hello`-before-`take()` (`waitHello`, design 4.1), failure frees the seat and rejects the guest with `direct-connect-failed`, the ticket stays valid, chess version check before `admit`, signals validated.
- Host status through `refreshStatus()` only.
- **Invites carry `v: 2`**, and the guest sends `v: 2` and its `requestId` in `join-request`. Without this the host's version check would break the existing chess tests before task 6b.

Requirements: R1.1 to R1.8, R1.9 (join part), R2.4, R7.1, R7.3, R7.4, R11.1, R11.4, R18.2, R18.3, R6.1 (signals), R22.3.
Failing-first tests: bug 3 (first guest never answers: seat open after 20 s, host `waiting`, next guest connects); RV-A1 (host side opens, guest never says `hello`: seat not taken, next queued guest gets it); L1 (two guests together, last event `session-full`; queue 5 plus 1; repeated request ignored; `ready` probes never queue); row 6 session level (group queue stays queued while a seat is reserved); Version (chess without `v` gets `version-mismatch` and does not block the next guest; cards without `v` accepted); 2a host side (`join-ok`/`join-queued`/`join-reject` echo the `requestId`); 2b join part (a `requestId` that produced a link is ignored); RV-C1 host side (seated guest with `requestId` gets `session-full`); RV-C2 (no `requestId`, reserved or queued: no reply); RV-F3 (`reservationMs: 1000` and `queueMax: 1` through the internal factory); L6 signals (garbage bodies do not crash or change state); RV-J1 (`createInvite().v === 2`, the guest's `join-request` carries `v: 2` and a `requestId`, and the existing duel tests still pass with the version check on).
Section 12 rows: Bug 3, RV-A1, L1, 6, Version, 2a (host), 2b (join), RV-C1 (host), RV-C2, RV-F3, L6 (signals), RV-J1.

## Task 6b. Join flow, guest side

Files: `session-core.ts`.

- Guest `requestId`, `hello` first when the channel opens, status `connected` on `welcome`, 45 s and 60 s wait (`join-queued` only from `hostPeerId`, only once), `fail()` that sets status, then closes the armed transport, then calls `onError`, ignores replies to another `requestId`, maps reject reasons, `version-mismatch` from the invite.
- First-join welcome limit: if `welcome` has not arrived 30 s (`joinWelcomeMs`) after `join-ok`, fail with `direct-connect-failed`.

Requirements: R2.1, R2.2, R2.3, R2.5, R2.6, R11.2, R18.1, R18.4 (first join), R7.2 (guest), R20.3 (start and failure part).
Failing-first tests: bug 1 (last event is `onError(session-full)`, status `error` first); bug 4 (host never answers: `host-unavailable` at 45 s); L2 (`join-queued` from a stranger ignored; repeated `join-queued` does not move the limit; 60 s total); G (fake pc closed after `session-full`, `invite-expired`, `version-mismatch`, `invite-rejected` and the 45 s timeout; pc already closed when `onError` fires; no `onPeerLeft`; memory transport `closed`); 2a guest side (reply with another `requestId` ignored); RV-A4 first-join part (first message on an opened channel is `hello`; guest `connected` on `welcome`); RV-C1 guest side (a connected guest ignores a `session-full` reply to an old `requestId`); RV-D2 start and failure part (`true` at start, `false` after `fail()` and `close()`); RV-H2 (`join-ok` arrives and the channel opens but `welcome` never does: the guest fails at 30 s with `direct-connect-failed`, status `error` first, transport closed).
Section 12 rows: Bug 1, Bug 4, L2, G, 2a (guest), RV-A4 (part), RV-C1 (guest), RV-D2 (part), RV-H2.

## Task 7. Moves

Files: `session-core.ts`, `rules-chess.ts`, `rules-cards.ts`.

- `sendMove(string | squares)`, host echo with `ply`, `onPeerMove` detail and own-move rule, `move-reject` and `onMoveRejected`, `squares` in `welcome` and `sync-state`, guest `ply` gap gives `requestSync()`, payload validation on the channel.

Requirements: R3.1 to R3.5, R6.1 (channel).
Failing-first tests: L3 (own move not in `onPeerMove` but in history; illegal and out-of-turn moves give `onMoveRejected` with the host state and nothing changes; `ply` numbering; castling, en passant and promotion by squares through two sessions; bad promotion letter rejected; host's own illegal move calls `onMoveRejected` and throws); the existing "rejects illegal guest move" test is extended to wait for `onMoveRejected` and keeps all its checks; L6 channel (garbage envelopes, wrong-shape `move`, `welcome` and `sync-state` payloads, and oversized messages do not crash or change state).
Section 12 rows: L3, L6 (channel).

## Task 8a. Link states, hold, status, group and signalling hint

Files: `session-core.ts`, `seats.ts` wiring, `killPeerChannelForTests`.

- Link states `up`/`degraded`/`held`, `disconnected` gives `reconnecting`, recovery returns, `closed`/`failed` starts the 120 s hold, expiry releases the seat, `bye` ends at once, `createInvite()` throws `session-full` during the hold, one `computeHostStatus()` through `refreshStatus()`, `onSignallingNeeded` for host and guest, ping-miss drop on both sides.
- The test helper `killPeerChannelForTests` sets the guest status `reconnecting` instead of `paused`.
- The old "drop channel mid-game, reconnect, sync boards" test is replaced here by AC-b and AC-c (approved in Q4). AC-a follows in task 8b, because it needs the reconnect.

Requirements: R1.9, R1.10, R4.2 (session part), R4.3, R4.10, R4.11, R20.1 to R20.3.
Failing-first tests: 1b session part (`disconnected` gives `reconnecting` at once on host and guest, recover returns to `connected` with no hold, 30 s gives `closed` and the hold starts); AC-b; AC-c; row 5 (host + 3 guests: one drops, leaves with `bye`, or expires: host stays `connected`, `sendAction` reaches the other two, no `onPeerLeft`; last guest lost follows the status table; a duel fires `onPeerLeft` once); L4 (`bye` ends at once, `onPeerLeft` once); RV-D1 (group of 3: `true` first, `false` when full, `true` on a drop with the status still `connected`, `false` after the rejoin, never the same value twice, `false` on close); RV-D2 reconnecting part (`true` while reconnecting).
Section 12 rows: 1b, AC-b, AC-c, 5, L4 (bye, `onPeerLeft`), RV-D1 (rejoin step is completed in 8b), RV-D2 (part).

## Task 8b. Reconnect

Files: `session-core.ts`, `transport.ts` (if needed).

- `reconnect` signal on host and guest, episodes with one `requestId`, 3 s retries, 120 s limit, `hello`-before-`swapLink` (`waitHello`), one pending attempt per seat (a newer `requestId` replaces), token works with a live link, never `join-reject` for a valid token, wrong token refused with no change, rebind and `players` update at `swapLink`, tracker reset on the host and `clear()` on the guest, `welcome` with the full state and `onSync`, `onRejoinToken`, single ping timer.
- Lost-`welcome` recovery on the guest: 5 s (`welcomeWaitMs`) after the channel opens, or when it closes first, close that transport, make a new `requestId`, arm a new transport, keep retrying; the 120 s limit does not restart.
- Hold expiry and `bye` call `cancelPendingAttempt(seat)`; `swapLink()` refuses a released seat or a superseded attempt and closes the late transport.

Requirements: R4.1, R4.4 to R4.7, R4.13 to R4.18, R11.3, R11.4, R18.1 to R18.4, R19, R5.5 (rejoin token path).
Failing-first tests: AC-a (rejoin during the hold, 2 moves restored, same FEN, one more move each, 4 moves); bug 2; L4 (5 moves, drop, rejoin: same seat, same position, play continues; reloaded guest numbering from 1 can play; stranger with a wrong token gets `join-reject` and the seat is untouched; old-attempt signals ignored at session level); 1a; 2b reconnect part (replayed `reconnect` ignored, retries share one `requestId`, a second drop makes a new one); RV-A2; RV-A3; RV-A4 reconnect part; RV-B1; RV-B2; E1; E2; E3; E5; RV-D1 rejoin step; RV-F1 reconnect step (counter plug-in); L6 secrets (no ticket or token in any reported error message); RV-H1 (the host swaps the link but `welcome` is lost: the guest gets back in within the same 120 s without restarting it; also when the channel closes before `welcome`); RV-I1 (the hold expires, or the guest sends `bye`, while an attempt waits for `hello`; the `hello` then arrives: the seat stays open, no `welcome`, the transport is closed).
Section 12 rows: Bug 2, AC-a, L4, 1a, 2b, RV-A2, RV-A3, RV-A4, RV-B1, RV-B2, E1, E2, E3, E5, RV-D1, RV-F1 (reconnect), L6 (secrets), RV-H1, RV-I1.

## Task 9. Host restart

Files: `session-core.ts`, `types.ts` JSDoc.

- `exportHostState()`, `resume` (validation, same IDs, seats `held`, `gameStarted`, ticket), `sessionId` option, `checkConnection()` on host and guest.

Requirements: R5.1 to R5.4, R15, R17.
Failing-first tests: 3 (10 moves, restart with `resume`, guest reconnects, 4 more moves, moves and FEN match on both sides, own echoed moves not dropped); 7 (`exportHostState()` fields; mismatched `packId`, `game` or `maxPlayers` throws `protocol`; `gameStarted` survives a group restart); L5 (export, restart, resume, reconnect, same position; `checkConnection` starts reconnecting after 5 s without a reply and stays quiet with a reply); `sessionId` option; guest `exportHostState()` is `null`; export is JSON-safe (round trip through `JSON.stringify`); RV-F1 resume step.
Section 12 rows: 3, 7, L5, RV-F1 (resume).

## Task 10. Old card guests

Files: `session-core.ts`, `test/p2p/legacy.test.ts` (new).

- `legacy` seats (no `v`), `legacyIds` transports, no token and no hold, drop frees the seat, new cards guest toward an invite without `v`, export leaves legacy guests out.

Requirements: R7.4 to R7.6, R12, R21.
Failing-first tests: row 4 (full v1-style cards connection with the stripping harness: connect, `hello`, `sendAction` both ways, drop frees the seat; chess guest without IDs refused; `v: 2` cards guest that omits `attemptId` ignored; new cards guest connects to an invite without `v`); RV-E1 (export with one old and one new card guest saves only the new one, `resume` accepts it); RV-A5 (the old guest's `hello` is accepted by `waitHello`).
Section 12 rows: 4, RV-E1.

## Task 11. Changelog and final list of exported changes

Files: `CHANGELOG.md`, `index.ts` (check only).

- New section above `1.5.0` listing the new options, events, statuses, error kinds, signal kind, and the `"disconnected"` transport state.
- Run `npm test`, `npx tsc --noEmit`, `npm run build`. Report the counts.
- List every exported type or function added or changed, checked against `src/p2p/index.ts` and the built `dist/p2p.d.ts`.

Requirements: R10.2, R10.3, R10.4.
Tests: none new. A last check that `P2pRules`, `SeatTable`, `P2P_DEFAULTS` and the internal factories (`createHostWithRules`, `joinWithRules`) are not in the export list of `dist/p2p.d.ts` or `src/p2p/index.ts` (R22.4). Check the `export { … }` list, not a text search of the file: unexported declarations appear in `dist/p2p.d.ts` because `asTestSession` is public.

## Task 12. Cleanup and "nothing runs until asked"
Files: `session-core.ts`, `session.ts`, `index.ts` (check only), `test/p2p/generic.test.ts` (new).
- Fix the two garbled comments and the stale "v1 cards" note (R23.11).
- `game` becomes optional in `CreateP2pHostOptions`. Unset gives the generic plug-in. No behaviour change for `"chess"` or `"cards"` (R23.2).
- Failing-first tests: importing the module creates no timer and no signalling call (fake timers, counting adapter). `createP2pHost` without `game` gives `invite.game === "cards"` and works. All existing tests pass unchanged.
Requirements: R23.1, R23.2, R23.10, R23.11.

## Task 13. Action log module
Files: `action-log.ts` (new, not exported), `test/p2p/action-log.test.ts` (new).
- Test change (approved): the task 13 case that refused seat 0 now accepts seat 0 with `aid` null, because seat 0 is the host. Seat 0 with an `aid` is refused, and seat 5 and fractional seats are still refused.
- Failing-first unit tests: numbering continues past a refused entry; `complete` stays false once set; `since`, `all` (copy) and `parts` (each batch at most 32 KiB of JSON).
- `validate` refuses: a non-integer `n`, `n` out of order, a duplicate `n`, `n` above `lastNo`, a seat outside 0 to `maxSeat`, seat 0 with an `aid` (the host has none), an `aid` that is not 16 hex characters or null, more than 2,000 entries, more than 512 KB, an empty or overlong `fromPeerId`, a non-JSON action, and one action above 16 KiB.
Requirements: R23.3 (log), R23.6 (validation), R23.8.

## Task 14. Host numbering, echo, transient and in-flight dedupe
Files: `session-core.ts`, `types.ts` (`sendAction` options), `test/p2p/generic.test.ts`.
- Failing-first tests, generic duel and 4-seat group: every echo carries `n` and `aid`, and every device applies the same order. A `transient` action is relayed but absent from `getActions()`. A repeated `aid` from the same seat is not applied again, and the guest that sent it gets the original echo back (same `n`, same `aid`) and nobody else does. The same `aid` from another seat is applied. An old guest (legacy harness, no `aid`) plays, and its entries are stored with `aid` null.
- Seat: the host sets the seat from the link. A guest message that claims another seat is ignored for the seat. The host's own actions are stored with seat 0 and `aid` null.
- Own echoes (R23.4): a guest's live echo is reported once through `onPeerAction`. A repeated echo is not reported again.
- JSDoc of `onPeerAction`: a guest also receives its own actions, and apps compare `fromPeerId` with their own peer ID.
- Public change: `sendAction(action, { transient? })`.
Requirements: R23.3 (host), R23.5 (host), R23.7, R23.9 (host).

## Task 15. Guest: gaps, short drop, outbox, and actions during a drop
Files: `session-core.ts`, `messages.ts` (`hello` fields, `history-request` and `history` parsers), `types.ts` (`P2pMessageType` values), `test/p2p/generic.test.ts`.
- Conflict check first: no existing test expects `sendAction` to throw while `reconnecting` (checked). If a test is found that does, stop and say which one. Do not change the test.
- Failing-first tests:
  - A gap in `n` sends one `history-request` and fills in. A duplicate `n` is ignored.
  - A history answer with nothing new (first join on an empty list) fires no `onActionHistory`. A `missed` answer fires `onPeerAction` for other players' entries only.
  - A guest action whose send throws leaves no outbox entry, and the error reaches the app.
  - A host's own action during a guest's drop: the guest receives it in the answer after its return. The host's `sendAction` is accepted while the host is `reconnecting` (R23.12, host side).
  - A short drop delivers the missed entries through `onPeerAction` in order, with no duplicates.
  - A 4-seat group: one guest drops, the others act, it returns, and every device has the same list in the same order.
  - Both sides act during a drop: after the return, both lists match.
  - An action applied by the host just before a link drop, whose echo never arrives: applied once, the outbox is empty after the return.
  - A guest action during `reconnecting`: `sendAction` does not throw, the action is sent after the return, and it is applied once.
  - A transient action during `reconnecting` is dropped silently.
  - An old host: no numbers, no history, `complete` false, and play works. `sendAction` still throws `not-connected` while reconnecting.
  - Own echoes (R23.4): a live echo of the guest's own action is reported once. An action resent from the outbox and applied for the first time is reported once. A repeated echo is not reported and clears its outbox entry. Own entries in a history part are added, not reported. A guest's own transient action is not reported back.
  - A full outbox (100 entries) throws `protocol`.
Requirements: R23.3 (guest), R23.4, R23.5 (guest), R23.9 (guest), R23.12.

## Task 15b. Review fixes for task 15
Files: `session-core.ts`, `action-log.ts` (`sendBytes`, `copyAction`), `test/p2p/generic.test.ts`.
- Tests first:
  - A circular action throws `illegal-action` on host and guest, and nothing is numbered, queued or sent. The same during a drop.
  - An action of 70,000 characters, and one of 65,400 characters, throw `oversized-message`. Nothing is queued, and the next action still reaches the host after the return.
  - An action of the largest allowed size (32 KiB of JSON) is echoed intact to the other guests.
  - The action is copied at the call: changing the object afterwards changes nothing sent, on host and guest.
  - A 20,000-character action, whose echo is lost, then a reconnect: the outbox is empty afterwards. The host replies with `{ n, aid }` because the action was not stored.
- Code: `copyAction` checks before anything else, and `resendOriginal` replies `{ n, aid }` when the entry was not stored. The host checks the send limit on guest actions.
- Transient actions do not set `gameStarted`, on host or guest. Test: 4 seats, a transient action from the host and from a guest after the first join, then two more guests join (both connected), and a fifth player gets `session-full`. A normal action still starts the game, so a later join gets `game-started`.
Requirements: R23.8, R23.16, R23.17.

## Task 16. Reload, host restart and saved history
Files: `session-core.ts`, `messages.ts` (`parseHostState` optional fields, `history` reset), `test/p2p/generic-restart.test.ts` (new).
- Failing-first tests:
  - A reloaded guest gets the whole list through `onActionHistory`, and no `onPeerAction` for it. On a first join with an empty list, `onActionHistory` does not fire.
  - A resumed host restores the list and `lastActionNo`, and its next number is `lastActionNo + 1`. It fires `onActionHistory` once.
  - Guest reload and host restart together restore the full list.
  - A host restart between an applied action and the guest's resend: applied once (the saved `aid` and seat stop the second apply).
  - A host resumes from a save one action older than the guest's list: the host sends `reset: true`, both end with the same list, the guest's unechoed action is resent, and the next action arrives.
  - A state saved by the current version (no new fields) loads with `actionsComplete` false.
  - A forged, oversized or out-of-order saved list is refused with `protocol`.
  - `getActions()` returns a copy on both sides, without `seat` and `aid`.
- Decided while implementing: `onActionHistory` is never fired for an empty list, on resume or on reload. A replaced list (reset) is always announced, even when empty. Saved lists are checked in `checkResume` (the session knows the seat count and limits). `parseHostState` checks only the shapes of the new fields.
Requirements: R23.6, R23.8 (storage part), R23.13.

## Task 17. Limits and large history
Files: `session-core.ts`, `action-log.ts`, `test/p2p/generic.test.ts`.
- Failing-first tests:
  - Past 2,000 entries, or 512 KB, play continues, numbering continues, and `complete` is false.
  - A guest that drops and returns after the 2,000 limit sends one `history-request`, gets one answer, and play continues with no loop.
  - A history over 64 KiB (for example 600 entries of about 200 bytes) arrives whole, in parts, with `onActionHistory` fired once.
  - A history batch over the limits from a peer is refused with `protocol`.
  - An action over 16 KiB is not stored, and takes a number.
  - Echo of an entry the host did not store: the echo carries `stored: false`. The guest reports it, moves its last number on, marks its list incomplete, and does not keep it. Without this, a guest would keep more entries than the host.
  - The guest keeps no more than the host stores (2,000 entries, 512 KB): checked against `getActions()` on both sides.
Requirements: R23.8, R23.14.

## Task 18. Old peers in generic sessions
Files: `test/p2p/generic.test.ts` or `legacy.test.ts`, `session-core.ts` only if a test fails.
- Failing-first tests: a new guest on an old host plays, reports `complete: false`, and sends no `history-request`. A new host with an old guest plays, and the old guest's heartbeat (no `transient`) is stored. Once an old guest holds a seat, `complete` is false for good. The existing legacy tests pass unchanged.
Requirements: R23.9.

## Task 19. Chess unchanged, changelog and exported-changes list
Files: `CHANGELOG.md`.
- Prove chess is unchanged: `git diff` on every existing chess and card test file is empty, and the full suite passes.
- Extend the `Unreleased` section with the generic work. Add to the exported-changes list: `game` optional, `sendAction` options, `exportHostState` optional fields, `P2pInvite.features?`, `onActionHistory`, `getActions`, the type `P2pAction`, and the new `P2pMessageType` values. `ActionLog` stays internal (R22.4).
- Run `npm test`, `npx tsc --noEmit` and `npm run build`. Report the counts.
Requirements: R23.10, R22.4.

## Task 22. Final check for the generic work
- Run `npm test`, `npx tsc --noEmit` and `npm run build`. Report the counts.
- Check `dist/p2p.d.ts` and `src/p2p/index.ts` again for R22.4 (`P2pRules`, `SeatTable`, `P2P_DEFAULTS`, `ActionLog`, internal factories absent). Check the new exports listed in Task 19.
- The online chess detection and `expectGame` are not in this repo (review, Q1 to Q3). Tasks 20 and 21 are removed. The numbering stays, so Task 22 is still the last task.
Requirements: R22.4, R23.10.

## Task 23. Review fixes: history checksums, interrupted reload, match start
Files: `session-core.ts`, `action-log.ts` (checksums), `messages.ts` (`hello` and `history-request` fields, `match-started` type), `types.ts` (`startMatch`, `onMatchStarted`), `index.ts` (check), `CHANGELOG.md`, `test/p2p/generic-sync.test.ts` (new).
- Split history (R23.13). Each device keeps a running checksum of its stored list. The guest sends `sum` with `lastN` in `hello`, and with `fromN` in `history-request`. If the host's checksum at that number does not match, the host sends the whole list with `reset: true`. A missing checksum also means a reset. Entries not stored are left out on both sides. Test: host saves at 8, the guest gets 9 and 10, the host restarts from the save and plays its own 9 and 10, then the guest returns: both lists end the same. A history request with the right checksum gets no reset. A missing one gets a reset.
- Interrupted reload (R23.6). A reloaded guest keeps asking for the full list until one full answer has been applied. Test: the history parts are lost after the welcome, the link drops, and the next answer is the full list: `onActionHistory` fires once, and no other player's action is reported as missed.
- Match start (R23.18). `startMatch()` (host only) sets `gameStarted`. Seated players can still return, and new players are refused with `game-started`. A second call does nothing. A guest calling it gets `protocol`. `onMatchStarted` fires once on each device: on `startMatch()`, on the first non-transient action, on a welcome that says the game started, and on a resume from a started state. The host tells each non-old guest with the new type `match-started`; old guests are never sent it. `exportHostState()` keeps `gameStarted`.
- Tests: a history request with the right checksum gets no reset, one without gets a reset. A legacy guest never receives `match-started`. `startMatch` on a guest throws `protocol`. Every device fires `onMatchStarted` once.
- CHANGELOG: fix the two headings that lost their line break ("### Changed- **Chess", "### Security- Rejoin"). Add these items.
Requirements: R23.6, R23.13, R23.18.

## Coverage: every test in design section 12 belongs to a task

| Section 12 row | Task |
|----------------|------|
| 1a Live-link reconnect | 8b |
| 1b `disconnected` | 5 (transport), 8a (session) |
| 2a Request ID echo | 6a (host), 6b (guest) |
| 2b Replay | 6a (join), 8b (reconnect) |
| 2c Offers and seated guests | 5 (offers), 6a/6b (seated guest) |
| 3 Seq reset | 9 |
| 4 Legacy cards | 10 |
| 5 Group status | 3 (pure), 8a |
| 6 Queue | 3 (pure), 6a |
| 7 Host state | 9 |
| E1 Rebind, E2 `onSync`, E3 one ping timer, E5 guest limit | 8b |
| E4 Offer resend | 5 |
| G Close on failure | 6b |
| Bug 1, Bug 4 | 6b |
| Bug 2 | 8b |
| Bug 3 | 6a |
| Bug 5 | 5 (transport), 8a |
| Bug 6 | 5 |
| L1 | 3, 6a |
| L2 | 6b |
| L3 | 4 (engine), 7 |
| L4 | 5 (old attempts), 8a (`bye`), 8b |
| L5 | 9 |
| L6 | 2 (parsers), 6a (signals), 7 (channel), 8b (secrets) |
| Version | 6a, 6b |
| AC-a | 8b |
| AC-b, AC-c | 8a |
| RV-A1 | 6a |
| RV-A2, RV-A3 | 8b |
| RV-A4 | 6b (first join), 8b (reconnect) |
| RV-A5 | 10 |
| RV-H1 | 8b |
| RV-H2 | 6b |
| RV-I1 | 8b |
| RV-J1 | 6a |
| RV-B1, RV-B2 | 8b |
| RV-C1 | 6a (host), 6b (guest) |
| RV-C2 | 6a |
| RV-D1 | 3 (pure), 8a, 8b (rejoin step) |
| RV-D2 | 6b (start, failure), 8a (reconnecting), 8b (`welcome`) |
| RV-E1 | 10 |
| RV-F1 | 4, 8b, 9 |
| RV-F2, RV-F4 | 4 |
| RV-F3 | 6a |
| R23 generic sessions | 12 (R23.1, R23.2), 13 (log), 14 (host), 15 (guest), 16 (restart), 17 (limits), 18 (old peers), 19 (chess unchanged) |
| R23 review fixes | 15 (outbox, drops), 16 (restart, reset), 17 (limit loop), 14 (resend of an applied action) |
