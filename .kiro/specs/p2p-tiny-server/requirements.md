# Requirements: P2P tiny server (`src/p2p`)

Player A's device hosts the match. Guests join with a session ID. TypeScript over WebRTC data channels. No new dependencies. All new API fields are optional so existing callers keep working.

## 0. Findings from reading the code

I read all of `src/p2p` and `test/p2p`, plus `CLAUDE.md`. Where the code differs from the prompt, it is listed here. I did not guess.

1. **The earlier local P2P edits are now committed.** They are in `fa60022` on `feature/p2p-tiny-server` (pushed to `origin`). `f70949e` (`main`) has none of them: a search of `f70949e:src/p2p/transport.ts` finds none of `signalChain`, `enqueueSignal`, `offerBody`, `armGuest`, `pendingIce` or `remoteReady`. In `fa60022`, `transport.ts` adds `armGuest`, a repeating offer loop in `connectAsHost`, the ICE queue (`pendingIce`, `remoteReady`) and `signalChain`/`enqueueSignal`. `session.ts` adds `armGuestTransport`. `test/p2p/session.test.ts` adds a one-shot-offer test. The same commit also holds about 30 unrelated files and an earlier copy of these spec files. I treat `fa60022` as the baseline and leave the unrelated files alone.
1a. **Baseline on `fa60022`, as you reported:** 260 tests pass, `tsc --noEmit` has no errors, and the build succeeds. I have not confirmed this myself yet. Task 1 does it, and reports any difference before any code change.
2. **The offer repeat loop resends about every 400 ms** (a 400 ms wait between sends, for up to 30 s). Each send is a server request in the app. It must be at most one resend every 3 s (R4.12).
3. **Bug 6 is partly fixed in the working tree.** Candidates that arrive before the remote description are queued in `WebRtcTransport`. Remaining gaps: the queue is not cleared per attempt, and candidates carry no attempt ID. The failing-first test targets those gaps.
4. **Existing tests contradict the new behaviour.** Two tests in `test/p2p/session.test.ts` encode the old rules:
   - "drop channel mid-game, reconnect, sync boards" has the guest leave, then a *new* guest with a *new* ID join on a fresh invite. Under L4 the seat is held for the old guest for 120 s and everyone else gets `session-full`. It is replaced by AC-a, AC-b and AC-c (section 2a), which keep all of its checks.
   - "rejects illegal guest move" waits for `onError`. L3 says the mover gets `onMoveRejected`. The test will be extended, not loosened.
5. **No existing fake-timer tests.** `MemoryTransport` and `waitUntil` use real `setTimeout`/`Date.now`. They work under Vitest fake timers.
6. **`reconnect` signal kind exists but nothing uses it.** Confirmed.
7. **Chess hosts are forced to `maxPlayers = 2`.** Chess therefore has one guest seat. Group mode (cards) has up to 5 guest seats.
8. **`ready: true` probes.** The memory transport sends `join-request` with `{ ready: true }` and no ticket as a probe, every 25 ms. The host ignores these today. They must never count as a queued request. They are also server requests, so they follow the 3 s limit (R4.12).
9. **`SeqTracker` is keyed by `fromPeerId`, but the host numbers relayed messages with its own counter.** A guest therefore tracks its own echoed moves under its own peer ID, using the host's counter. After a host restart the host counter restarts at 1, so the guest's own echoed moves would be dropped (R4.7).
10. `resign()` sets `gameStarted = true`, and `close()` fires `onPeerLeft` on the host. I keep both. Today `dropPeer` fires `onPeerLeft` only in duel mode. I keep that (R1.10).
11. `CHANGELOG.md` has a `1.5.0` section for the P2P layer. I add a new section above it. I will not bump the version unless you ask.
12. **The other repo and "prompt 2" are not available to me.** I cannot check that the shared interface is identical in both repos. I implement it exactly as written in your prompt.

## 1. Decisions (answered)

| # | Decision |
|---|----------|
| Q1 | Add `"join-queued"` to `P2pSignalKind`. The guest accepts it only from the invite's `hostPeerId`. It extends the wait to 60 s in total from the first `join-request`. Repeated messages must not extend it further. |
| Q2 | New guests send `v: 2` in the `join-request` body. A chess `join-request` without `v` is refused with `version-mismatch`. That refusal must not reserve the seat or join the queue. Card games still accept guests without `v`. |
| Q3 | `P2pErrorKind` gains `host-unavailable` and `version-mismatch`. The guest maps the `join-reject` reason to the matching kind. |
| Q4 | Replace the old drop-and-rejoin test with the three acceptance criteria in section 2a. |
| Q5 | One rejoin token per guest seat, never shared. |
| Q6 | `P2pHostState` shape approved, with `packId`, `game`, `maxPlayers` and `gameStarted` added (R5.1). |
| Q7 | The host rebinds a seat's peer ID on reconnect, but only after the new link opens (R4.13). |
| Q8 | The guest gives up reconnecting after 120 s with `host-unavailable` (R4.16). |

## 2. Requirements

Each requirement uses "WHEN / IF … THE SYSTEM SHALL …". IDs are used by `design.md` and `tasks.md`.

### 2a. Acceptance criteria that replace the old "drop channel, reconnect" test

The old test checked: both players present, 2 moves restored, same FEN on both sides, and a new guest receiving the current position. These three criteria keep all of that. Each is a separate test.

- **AC-a (token rejoin).** GIVEN a connected duel with 2 moves played, WHEN the guest's link drops and the same guest returns with its token during the 120 s hold, THEN both players are present, 2 moves are restored, and the FEN is the same on both sides. THEN each side plays one more move, and both sides show 4 moves with the same FEN.
- **AC-b (hold refuses others).** GIVEN the same drop, WHILE the hold is active, a different guest's `join-request` is refused with `session-full`, AND `createInvite()` on the host throws a `P2pError` of kind `session-full`.
- **AC-c (after the hold).** GIVEN the same drop, WHEN 120 s pass without a rejoin, THEN the host fires `onPeerLeft` once and sets `paused`, `createInvite()` succeeds, and a different guest can join and receive the current position (2 moves, same FEN as the host).

### R1. Seats (L1)

- **R1.1** The host SHALL keep an explicit seat state per guest seat: `open`, `reserved` (guest ID and deadline) or `taken`.
- **R1.2** WHEN the first valid `join-request` arrives for an `open` seat, THE host SHALL reserve it for at most 20 s while WebRTC connects.
- **R1.3** WHILE a seat is `reserved`, THE host SHALL queue further valid requests in arrival order, at most 5. THE host SHALL reject the rest with `session-full`.
- **R1.4** IF the reserved guest fails or times out, THEN THE host SHALL free the seat, return the host status to what R1.9 gives, and offer the seat to the next queued guest.
- **R1.5** WHEN a guest connects and the seat becomes `taken`, THE host SHALL reject the queued guests with `session-full` only if no seat is `open` or `reserved`. Otherwise the queued guests SHALL stay queued.
- **R1.6** THE ticket SHALL stay valid until the seat is `taken` or the invite expires. AFTER the seat is taken, THE host SHALL answer `session-full`, not `invite-rejected`. After the invite expires, it answers `invite-expired`, as today.
- **R1.7** THE host SHALL ignore a repeated `join-request` from a guest that is already reserved or queued. WHEN a guest that already holds a `taken` seat sends a `join-request` with a `requestId` (for example, a reloaded guest that lost its token), THE host SHALL answer `join-reject` with `session-full` and echo the `requestId`. This is safe, because a guest ignores replies to any `requestId` that is not its current one. A `join-request` with no `requestId` from a seated guest SHALL be ignored.
- **R1.8** Group games (up to 6 players) SHALL apply R1.1 to R1.7 to each guest seat.
- **R1.9** THE host status SHALL be computed by one function from the seat table and link states, and set only through it:
  1. `closed` once the session is closed.
  2. `connected` if any `taken` seat has a link that is up.
  3. Else `reconnecting` if any `taken` seat has a link that is degraded or held.
  4. Else `connecting` if any seat is `reserved`.
  5. Else `paused` if a duel ended (hold expired or `bye`) and no new guest has joined since.
  6. Else `waiting`.
- **R1.10** In a group game, WHEN one guest drops, leaves or expires while another guest has a link that is up, THE host status SHALL NOT change, and `sendAction` SHALL keep working for the remaining guests. `onPlayerLeft` fires for the leaver. `onPeerLeft` stays duel-only, as today.

### R2. Clear failures (L2)

- **R2.1** THE session SHALL set the status before it calls `onError`, so the specific reason is the last event. This applies on the guest (`join-reject`, connect failure) and on the host.
- **R2.2** IF a guest gets no answer to its `join-request` in 45 s, THEN it SHALL fail with `host-unavailable`.
- **R2.3** WHEN a guest receives `join-queued` from the invite's `hostPeerId` (and with its current `requestId`), THE guest SHALL extend its wait to 60 s in total, counted from its first `join-request`. THE guest SHALL ignore `join-queued` from any other peer. A repeated `join-queued` SHALL NOT extend the wait further. IF no `join-ok` or `join-reject` arrives within that 60 s, THEN the guest SHALL fail with `host-unavailable`.
- **R2.4** THE host SHALL send `join-queued` once to a guest when it enters the queue.
- **R2.5** WHEN a guest fails for any reason (`session-full`, `invite-expired`, `invite-rejected`, `game-started`, `version-mismatch`, `host-unavailable`, `direct-connect-failed`, or a timeout), THE guest SHALL close its armed transport and stop its timers. Today a refused guest leaves an unused `RTCPeerConnection` open. Closing SHALL NOT fire extra events: the order is status `error`, then close, then `onError` last (R2.1).
- **R2.6** IF a first-join guest has not received `welcome` 30 s (`joinWelcomeMs`) after `join-ok`, THEN it SHALL fail with `direct-connect-failed`.

### R3. Checked moves (L3)

- **R3.1** THE host SHALL check every chess move with `ChessSyncEngine`, and number it by its position in the move list (`ply`, first move = 1).
- **R3.2** THE host SHALL accept `{ from, to, promotion? }` as well as SAN. `sendMove` SHALL accept both.
- **R3.3** THE host SHALL echo each accepted move to its sender. `onPeerMove` SHALL NOT fire on a player's own move. The guest's own history SHALL still include it. `onPeerMove(san, fromPeerId, detail?)` receives `detail = { from, to, promotion?, ply }`.
- **R3.4** IF a move is illegal or out of turn, THEN THE host SHALL refuse it, leave the position unchanged, and call `onMoveRejected(reason, state)` on the sender's device with the host's current state.
- **R3.5** `P2pChessSyncState.squares` SHALL list the same moves as `moves`, in order.

### R4. Reconnect (L4)

- **R4.1** WHEN a guest is seated, THE host SHALL put a random rejoin token (at least 128 bits, from `crypto.getRandomValues`) in the `welcome` message. THE guest SHALL surface it through `onRejoinToken`.
- **R4.2** WHEN a transport reports `disconnected`, THE session SHALL set status `reconnecting` at once (host: per R1.9), so the app can restart signal polling. IF the transport recovers, THEN the status SHALL return to `connected`. The 30 s grace still decides when the link is closed and the 120 s hold starts. A `failed` transport SHALL count as a drop at once.
- **R4.3** AFTER a drop (`closed` or `failed`), THE host SHALL hold the seat for that guest for 120 s and refuse every other guest with `session-full`.
- **R4.4** WHILE reconnecting, THE guest SHALL retry about every 3 s with a `reconnect` signal that carries its token and a `requestId`. All retries in one reconnect SHALL use the same `requestId`, with one exception: R4.17 (welcome did not arrive), which is the only case where an episode uses a second `requestId`.
- **R4.5** A valid token SHALL work whether or not the seat is on hold, because a reloaded guest often returns before the host notices the drop. THE host SHALL start a new connection attempt and replace the old link only when the new link is confirmed by the guest's `hello` (R18). Then it sends the full move list. THE host SHALL NEVER answer a valid token with `join-reject`.
- **R4.6** IF the token is wrong, THEN THE host SHALL answer `join-reject` (echoing the `requestId`) and SHALL NOT disturb the seat or its link.
- **R4.7** WHEN a new link is confirmed for a seat, THE host SHALL reset the `SeqTracker` entry for that guest (old and new peer ID). The confirming `hello` is handled outside the old link's sequence tracking, so a reloaded guest whose numbering restarts at 1 is accepted. WHEN a new host link opens on a guest, THE guest SHALL clear the **whole** `SeqTracker`, not only the host's entry. Reason: the host numbers relayed messages with its own counter but keeps the original `fromPeerId`.
- **R4.8** EVERY connection attempt SHALL have an ID, carried in `offer`, `answer` and `ice`. THE receiver SHALL ignore messages from older attempts, because the app's mailbox can replay signals up to 10 minutes old.
- **R4.9** THE transport SHALL queue ICE candidates until the remote description is set, and clear that queue per attempt.
- **R4.10** AFTER 120 s without a rejoin, THE host SHALL release the seat, fire `onPlayerLeft`, set the status through R1.9, and in a duel fire `onPeerLeft` once.
- **R4.11** A deliberate `bye` SHALL end the match at once, with no waiting period.
- **R4.12** THE host SHALL resend an unanswered `offer` at most once every 3 s. THE memory transport's `join-request {ready:true}` probe SHALL follow the same limit. The first send is immediate.
- **R4.13** THE host SHALL rebind a seat's peer ID to the reconnecting guest's peer ID only after the new link is confirmed by `hello`, and SHALL update `players` at the same moment.
- **R4.14** AFTER a `welcome` that follows a reconnect, THE guest SHALL fire `onSync` with the full state.
- **R4.15** A reconnect SHALL NOT start a second ping timer on either side.
- **R4.16** THE guest SHALL give up reconnecting after 120 s with status `error` and then `host-unavailable`.
- **R4.17** IF `welcome` does not arrive within `welcomeWaitMs` (5 s) of the guest's channel opening, or that channel closes first, THEN THE guest SHALL close that transport, make a new `requestId`, arm a new transport and keep retrying. THE original 120 s limit keeps running and SHALL NOT restart. Reason: the host may already have swapped the link, and it then ignores that `requestId`; and a guest transport that is `connected` ignores new offers.
- **R4.18** WHEN the 120 s hold expires, or a `bye` arrives, THE host SHALL cancel any pending reconnect attempt for that seat and close its transport. A `hello` that arrives later SHALL NOT call `swapLink()` on a released seat: the seat stays open and that transport is closed.

### R5. Host restart (L5)

- **R5.1** `exportHostState()` SHALL return JSON-safe data on a host and `null` on a guest: `v`, `sessionId`, `peerId`, `invite`, `moves`, `seats` (each with seat number, peer ID, display name, rejoin token), plus `packId`, `game`, `maxPlayers` and `gameStarted`. Old card guests have no rejoin token, so `seats` SHALL leave them out (R21).
- **R5.2** `createP2pHost({ resume })` SHALL rebuild the host with the same session ID, peer ID, seats, tokens, moves and `gameStarted`. It SHALL start in `reconnecting` and wait for that guest (with no saved seat it starts in `waiting`). IF `packId`, `game` or `maxPlayers` in the state differ from the options, THEN it SHALL throw `P2pError("protocol")`. The `maxPlayers` comparison uses the effective value (chess is always 2).
- **R5.3** `createP2pHost({ sessionId })` SHALL use the given ID. Without it the random ID stays.
- **R5.4** `checkConnection()` SHALL ping at once. IF no reply arrives in 5 s, THEN it SHALL start reconnecting.
- **R5.5** `JoinP2pSessionOptions.rejoinToken` SHALL let a reloaded guest rejoin through the `reconnect` path.

### R6. Safety (L6)

- **R6.1** THE session SHALL check the type, shape and size of every message from another device before use. A bad message SHALL NOT crash the session. This covers envelopes, signals (`body` fields), and move and welcome payloads.
- **R6.2** THE library SHALL NOT log tickets or tokens.

### R7. Version check

- **R7.1** `P2pInvite.v` SHALL be `2` in this release. A missing value means an old version.
- **R7.2** THE host SHALL refuse an old chess guest with `version-mismatch`. A new guest SHALL refuse an old chess host with `version-mismatch`.
- **R7.3** New guests SHALL send `v: 2` in the `join-request` body. A chess `join-request` without `v` SHALL be refused with `version-mismatch`. THE refusal SHALL NOT reserve the seat and SHALL NOT join the queue.
- **R7.4** Card games SHALL still accept guests whose `join-request` has no `v`.
- **R7.5** Old card peers send no `attemptId` and no `requestId`. THE host SHALL accept messages without these IDs only from a peer whose `join-request` had no `v`. THE guest SHALL do the same only toward a cards host whose invite has no `v`. Every other peer SHALL be held to the ID rules.
- **R7.6** Old card peers get no rejoin token, no hold and no `reconnect`. A drop frees the seat at once, as today.

### R8. Shared interface

All of these SHALL be added exactly as in your prompt (plus the `"join-queued"` signal kind from Q1, the `"disconnected"` transport state, and `onSignallingNeeded?` from R20): `sessionId?`, `resume?`, `rejoinToken?`, `getIceServers?` (called per new connection, falls back to `iceServers`), `iceTransportPolicy?`, `sendMove(string | object)`, `exportHostState()`, `checkConnection()`, `squares?`, `onPeerMove` detail, `onMoveRejected?`, `onRejoinToken?`, status `"reconnecting"`, error kinds `"host-unavailable"` and `"version-mismatch"`, and `P2pInvite.v?`. `P2pHostState` is a new exported type.

### R9. Known bugs (each gets a failing test first)

| Bug | Requirement |
|-----|-------------|
| 1. "Match full" overwritten by a general error | R2.1 |
| 2. No rejoin after drop (`invite-rejected`) | R4.1, R4.3, R4.4 |
| 3. Failed connection burns the seat | R1.4, R1.6 |
| 4. Guest can wait forever | R2.2 |
| 5. `disconnected` treated as final | R4.2 |
| 6. ICE candidates lost | R4.8, R4.9 |

### R10. Tests and delivery

- **R10.1** Tests SHALL use the in-memory transport, a fake `RTCPeerConnection` for transport tests, and fake timers. They SHALL cover every bug and these scenarios: two guests join together (one seated, the other ends with `session-full` as the last event); first guest fails and the next gets the seat; guest drops after 5 moves and rejoins; reloaded guest with numbering from 1; stranger cannot take a held seat; castling, en passant and promotion with squares; host export, restart, resume and guest reconnect; old-attempt signals ignored; old-version chess guest refused with `version-mismatch`.
- **R10.2** `npm test`, `tsc --noEmit` and `npm run build` SHALL pass at the end of every task. Baseline on `fa60022` (as you reported): 260 tests pass, no `tsc` errors, build succeeds. Task 1 confirms this before any code change. I will report any existing failure.
- **R10.3** I SHALL NOT weaken or delete tests. I SHALL NOT add dependencies, merge or publish. I SHALL update `CHANGELOG.md`.
- **R10.4** At the end I SHALL list every exported type or function added or changed.
- **R10.5** Every item in sections R11 to R22 and the "also" items (R4.12 to R4.16) SHALL have its own failing-first test, listed in `design.md` section 12.

### R11. Replayed signals (request IDs)

The app's mailbox can replay up to 10 minutes of messages after a reload.

- **R11.1** THE guest SHALL put a random `requestId` (at least 64 bits, `crypto.getRandomValues`) in every `join-request` and `reconnect`. THE host SHALL echo it in `join-ok`, `join-queued` and `join-reject`. THE host SHALL also put it in the `offer` it sends for that request.
- **R11.2** THE guest SHALL ignore a reply (`join-ok`, `join-queued`, `join-reject`, `offer`) whose `requestId` is not its current one.
- **R11.3** All retries within one reconnect SHALL use the same `requestId`, except after a lost `welcome` (R4.17), where the guest makes a new one. A new reconnect episode (after another drop) SHALL also use a new one.
- **R11.4** THE host SHALL ignore a `requestId` that already produced a link. WHILE an attempt for a `requestId` is in progress, repeats of that same `requestId` SHALL be ignored. A failed attempt does not block the same `requestId` from trying again. (A different, newer `requestId` replaces the attempt: R19.)
- **R11.5** A guest that is `connected` SHALL ignore every `offer`. A `join-request` from a seated guest is handled by R1.7.

### R12. Old card peers

See R7.5 and R7.6. A full v1-style cards connection (no `v`, no `attemptId`, no `requestId`) SHALL connect, exchange `sendAction` both ways, and a drop SHALL free the seat.

### R13. Group status

See R1.9 and R1.10.

### R14. Queue

See R1.5.

### R15. Host state

See R5.1 and R5.2.

### R16. Live-link reconnect and `disconnected`

See R4.2 and R4.5.

### R17. Guest sequence reset

See R4.7. Test: restart the host after 10 moves, then play 4 more, and compare moves and FEN on both sides.

### R18. Confirm both sides before taking a seat

An open channel on the host does not prove that the guest's side opened.

- **R18.1** WHEN its channel opens, THE guest SHALL send `hello` first. This applies to a first join and to a reconnect.
- **R18.2** THE host SHALL call `take()` (first join) or `swapLink()` (reconnect) only after that `hello` arrives on the new link, inside the existing 20 s (reservation) or 15 s (reconnect attempt) limit. Then it sends `welcome`.
- **R18.3** THE host SHALL handle this `hello` outside the old link's sequence tracking (R4.7).
- **R18.4** THE guest SHALL keep its 3 s retry and 120 s timers until `welcome` arrives, not only until the channel opens. THE guest status becomes `connected` when `welcome` arrives. The wait for `welcome` is bounded by R4.17 (reconnect) and R2.6 (first join).
- **R18.5** Old card guests already send `hello` after connecting, so the same rule applies to them.

### R19. One reconnect attempt per seat

- **R19.1** WHEN a `reconnect` with a valid token and a **newer** `requestId` arrives for a seat that already has an attempt in progress, THE host SHALL close the older attempt and start the new one.
- **R19.2** A repeat of the same `requestId` SHALL still be ignored while its attempt is running (R11.4).

### R20. Signalling hint

- **R20.1** New optional event `onSignallingNeeded?(needed: boolean)`. THE session SHALL fire it once at the start, and after that only when the value changes.
- **R20.2** Host: `true` while any seat is `open`, `reserved`, degraded or held. `false` when every seat is `taken` with its link up, and after close.
- **R20.3** Guest: `true` until connected, and again while reconnecting. `false` after a failure, after a host `bye`, and after close.
- **R20.4** Reason: in a full group game the host correctly stays `connected` when one guest drops (R1.10), so the app cannot tell from the status that it must listen for the rejoin.

### R21. Old card guests in saved host data

- **R21.1** `exportHostState()` SHALL leave out old card guests, because they have no rejoin token.
- **R21.2** THE JSDoc SHALL say that for cards, `resume` restores seats only, not game actions.

### R22. Generic core

Internal structure only. The shared public interface does not change.

- **R22.1** THE core (session ID, seats, queue, signalling, reconnect, host export and resume, message delivery) SHALL NOT import `chess.js` or contain chess rules.
- **R22.2** AN internal rules plug-in SHALL validate and apply an action (from which seat, to which state), take a snapshot, and load a snapshot. Chess is one plug-in and uses `ChessSyncEngine`. Cards use a pass-through plug-in that accepts actions as they do today.
- **R22.3** All time limits and the queue size SHALL live in one defaults object that can be overridden internally and in tests.
- **R22.4** THE plug-in interface SHALL NOT be exported from `index.ts`. No ride, payment or other new features are added.

### R23. Generic sessions
Source: `generic-sessions.md`. Its rules 1 to 10 are the acceptance criteria below. A P2P session starts as soon as a player invites or challenges someone, for any game. Single player never uses P2P.
- **R23.1** Nothing SHALL run until `createP2pHost` or `joinP2pSession` is called. Importing the module, or opening a game, SHALL create no session, timer, signalling call or WebRTC object. A test SHALL check this with fake timers and a counting signalling adapter.
- **R23.2** `CreateP2pHostOptions.game` SHALL be optional. Unset means a generic session. `"chess"` adds move checking on top. Generic sessions keep the wire and invite value `"cards"`. The JSDoc SHALL say that `"cards"` means any game without built-in rules. No game-specific code is added.
- **R23.3** A generic host SHALL keep an ordered action list. Each entry has `n` (1, 2, 3 and so on), `fromPeerId` and `action`. The host's echo SHALL carry `n` in `payload.n`, next to `payload.action`, so released guests still read `payload.action`. A guest that sees `n` jump ahead SHALL ask for the missing entries. The seat is the sender's guest seat, or 0 for the host. The host sets it from the link the action arrived on, and never reads a seat from a guest's message. An entry with seat 0 (the host) SHALL have `aid` null.
- **R23.4** Echo reporting (approved, and the same as today's behaviour). A guest also receives its own actions, and the rules are:
  - A live echo of the guest's own action is reported once through `onPeerAction`.
  - An action resent from the outbox and applied for the first time is a live echo, so it is reported once.
  - The guest's own entries inside a history part are added to the list, and are not reported.
  - A repeated echo with a number the guest already has clears the outbox entry for its `aid`, and is not reported again.
  - After a short drop, the guest receives through `onPeerAction` only the entries it missed from other players, in order, with no duplicates.
  `onPeerAction`'s JSDoc SHALL say that a guest also receives its own actions, and that apps compare `fromPeerId` with their own peer ID to skip them.
- **R23.5** Each guest action SHALL carry an ID (`aid`, 16 hex characters). Actions the host has not echoed SHALL stay in an outbox, at most 100 entries (approved), and be resent in order after a reconnect. The echo carries `aid`. The host SHALL NOT apply an `aid` it already has for that seat a second time. For a repeated `aid`, it SHALL send the original echo (same `n` and `aid`) to that guest only. Every action is applied exactly once. The guest SHALL clear its outbox entry for every echo with that `aid`, including an echo it ignores as a duplicate.
- **R23.6** A rejoining guest (page reloaded, token only) and a resumed host SHALL receive the whole list through `onActionHistory({ actions, complete })`. On a first join with an empty list, `onActionHistory` SHALL NOT fire. Both roles SHALL have `getActions()`, which returns a copy of the public entries (`n`, `fromPeerId`, `action`). `exportHostState()` SHALL include three optional fields: `actions`, `actionsComplete` and `lastActionNo`. Each saved entry SHALL also carry its seat and `aid`, so that a resumed host can still ignore a resend of an action it already applied. State saved by the current version, without these fields, SHALL still load, with `actionsComplete` false.
- **R23.7** `sendAction(action, { transient: true })` SHALL be relayed and delivered through `onPeerAction`, but SHALL NOT be numbered, stored or resent. A transient action is not reported back to the guest that sent it. Apps use it for heartbeats and buzzes.
- **R23.8** Limits: at most 2,000 stored entries and 512 KB of stored action JSON. A single stored action is at most 16 KiB. One send limit applies from `sendAction` to the host, to the echo and to every resend: an action's JSON is at most 32 KiB (task 15b). An action between 16 KiB and 32 KiB is numbered and echoed, but not stored, so `complete` becomes false.
- **R23.16** Checked before anything else (task 15b). `sendAction` checks the action first, in every state, on host and guest. An action that is not JSON-safe throws `illegal-action`. One that is too large throws `oversized-message`. Nothing is numbered, applied, queued or sent. The action is copied when `sendAction` is called, so a later change to the caller's object does not change what is sent. The host applies the same send limit to actions from guests.
- **R23.18** Match start (task 23). The host can start the match with `startMatch()`. It sets `gameStarted`, so no new player can join, and seated players can still return. A second call does nothing. A guest calling it gets `protocol`. `onMatchStarted` fires once on every device, whether the start came from `startMatch()` or from the first action that is not transient. Old guests are never sent the new `match-started` message.
- **R23.17** A repeated action ID is always answered with the same number and ID (task 15b). If the original was not stored, the reply carries only ``n`` and ``aid``. The sender then clears its outbox entry. Past a limit, play continues and new entries are still relayed and numbered, but not stored. `complete` then becomes false for good. History SHALL travel in parts of at most 32 KiB of JSON each, below the 64 KiB message limit. Every history part, and every saved state, is untrusted. It SHALL be checked for type, count, size, order (`n` strictly increasing and never above `lastActionNo`) and `fromPeerId` length. A batch that fails is discarded and reported through `onError` with kind `protocol`. The session keeps going. Once any entry is not stored, `complete` stays false for good, and the guest's history request is answered once, so a guest that returns after the limit does not loop.
- **R23.9** Old peers. An old guest cannot send `transient`, `aid`, `lastN` or `history`. Its entries are stored like any other. A generic session with an old guest keeps working as it does today. A new guest on an old host plays, but its list is not complete (`complete: false`), because the old host sends no numbers and no history.
- **R23.10** Unchanged: chess behaviour, which peers receive each echo today, and all existing tests.
- **R23.11** Two comments in `session-core.ts` have a dash saved in the wrong encoding (near `hashTicketSeed` and near `hostApplyAndRelayAction`). Fix both. The comment at `hostApplyAndRelayAction` also says "v1 cards: no rules engine yet", which is stale. Correct it.
- **R23.12** Actions during a short drop (review fix 5). While a numbered generic guest is `reconnecting`, `sendAction` SHALL NOT throw. It SHALL put the action in the outbox and send it after the return. A transient action is dropped silently. A numbered generic host SHALL accept `sendAction` while `connected`, `paused` or `reconnecting`: it numbers, stores and applies the action, and returning guests receive it as history. Chess, an old host, and every other status still throw `not-connected` as today.
- **R23.13** A host that is behind a guest (review fix 3). When the guest's `lastN` or `fromN` is above the host's last number (for example, a host restored from a save one action old), the host SHALL send its whole list marked `reset: true`. The guest SHALL replace its list and last number with the host's, fire `onActionHistory`, and resend the outbox entries whose `aid` is not in the host's list. The host's list wins.
- **R23.14** Gap handling (review fix 4). After the last part of a history answer, the guest SHALL set its last number to the host's `last`, even when some numbers were never stored, and `complete` becomes false. The guest SHALL have at most one `history-request` open at a time.
- **R23.15** Tests: the scenarios in `generic-review.md` ("Tests to add") are acceptance criteria. Each one is a test in the task named in `tasks.md`.


## 3. Out of scope

Rust, WASM, Go or another networking library. TURN servers. A rules engine for cards. UI. Changes outside this repo.
