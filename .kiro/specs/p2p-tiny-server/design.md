# Design: P2P tiny server (`src/p2p`)

Extends the existing files. New small internal files: `seats.ts` (seat table), `defaults.ts` (limits), `rules.ts`, `rules-chess.ts`, `rules-cards.ts` (rules plug-ins) and `session-core.ts` (the generic session). Requirement IDs (R1.1 …) refer to `requirements.md`.

## 1. Files and changes

| File | Change |
|------|--------|
| `types.ts` | New options and events from the shared interface, including `onSignallingNeeded?`. New types `P2pHostState`, `P2pMoveSquares`, `P2pMoveDetail`. `P2pStatus` gains `"reconnecting"`. `P2pInvite.v?`. |
| `errors.ts` | `P2pErrorKind` gains `"host-unavailable"`, `"version-mismatch"`. |
| `signalling.ts` | `P2pSignalKind` gains `"join-queued"`. |
| `messages.ts` | New message type `move-reject`. Payload parsers (section 7). `SeqTracker.reset(peerId)` and `SeqTracker.clear()`. |
| `defaults.ts` (new) | `P2P_DEFAULTS`: every time limit and the queue size (section 14.3). Internal, not exported from `index.ts`. |
| `seats.ts` (new) | `SeatTable`, `computeHostStatus()`, `computeHostSignallingNeeded()`. Pure logic, no timers, no I/O. The session owns the timers. |
| `rules.ts` (new) | The internal `P2pRules` plug-in interface (section 14.1). Not exported from `index.ts`. |
| `rules-chess.ts` (new) | Chess plug-in. The only session-side file that imports `ChessSyncEngine`. |
| `rules-cards.ts` (new) | Cards pass-through plug-in. |
| `chess-sync.ts` | `applyMove(san \| squares)` returns `{ san, from, to, promotion?, ply }`. The engine keeps `squares`. `snapshot()` and `loadState()` handle `squares`. |
| `session-core.ts` (new) | The generic `P2pSessionImpl`, moved out of `session.ts`. Takes a rules plug-in and a limits object. No `chess.js`, no chess rules. |
| `session.ts` | Keeps `createP2pHost`, `joinP2pSession`, `asTestSession`. Picks the plug-in by `game`. Also an internal factory that takes a plug-in and limits (used by tests only; not exported from `index.ts`). |
| `transport.ts` | `P2pTransportState` gains `"disconnected"`. Attempt IDs, request IDs, per-attempt ICE queue, `getIceServers`, `iceTransportPolicy`, 30 s `disconnected` grace, `failed` is a drop at once, offer resend at most every 3 s, connect loops stop when closed, one memory pipe per attempt. |
| `index.ts` | Export the new public types. Internal files stay unexported. |
| `CHANGELOG.md` | New section above `1.5.0` listing the options. |

## 2. Types (additions only)

```ts
export type P2pMoveSquares = { from: string; to: string; promotion?: string };
export type P2pMoveDetail = P2pMoveSquares & { ply: number };

export interface P2pHostState {
  v: 1;
  sessionId: string;
  peerId: string;                 // host peer ID
  packId: string;
  game: P2pGameKind;
  maxPlayers: number;             // effective value (chess = 2)
  gameStarted: boolean;
  invite: P2pInvite | null;       // last invite (ticket, expiry)
  moves: string[];                // SAN, in order
  seats: { seat: number; peerId: string; displayName: string; rejoinToken: string }[];
}

export type P2pTransportState =
  "idle" | "connecting" | "connected" | "disconnected" | "closed" | "failed";

// P2pSessionEvents gains:
onSignallingNeeded?(needed: boolean): void;   // section 15
```

`seats` is an array so group games fit. For a duel it has 0 or 1 entry; that entry is the seat owner. Old card guests are left out because they have no token (R21.1). `exportHostState()` contains the ticket and the rejoin tokens. The JSDoc will say two things: store it like a credential, and for cards `resume` restores seats only, not game actions (R21.2). The library never logs it (R6.2).

Options: `CreateP2pHostOptions` gains `sessionId?`, `resume?`, `getIceServers?`, `iceTransportPolicy?`. `JoinP2pSessionOptions` gains `rejoinToken?`, `getIceServers?`, `iceTransportPolicy?`. Events gain `onMoveRejected?`, `onRejoinToken?`, `onSignallingNeeded?`, and `onPeerMove(move, fromPeerId, detail?)`. `P2pChessSyncState` gains `squares?`.

`CreateTransportOptions` gains `getIceServers?`, `iceTransportPolicy?`, `legacyIds?` (section 11), and the internal tuning fields `disconnectGraceMs?`, `offerResendMs?`, `connectTimeoutMs?`. Transport methods take an options object: `connectAsHost(remote, { attemptId, requestId? })`, `armGuest(remote, { requestId? })`.

## 3. Seat table, link states and host status (R1, R1.9)

```ts
type LinkState = "up" | "degraded" | "held";
//  up        transport connected
//  degraded  transport reported "disconnected" (inside the 30 s grace)
//  held      transport closed/failed; seat held for 120 s

type Seat =
  | { state: "open" }
  | { state: "reserved"; guestId: string; deadline: number }
  | { state: "taken"; guestId: string; token: string | null; displayName: string;
      link: LinkState; holdUntil: number | null; legacy: boolean };
```

- One entry per guest seat (duel: 1, group: `maxPlayers - 1`). The host is not a seat. `token` is `null` only for legacy peers.
- `admit(guestId, now)` runs synchronously and returns `reserved`, `queued`, `ignored`, `seated` or `full`. Everything is decided before any `await`, so two guests arriving together cannot both get the seat.
  - `ignored`: the guest is already reserved or queued (R1.7).
  - `seated`: the guest already holds a `taken` seat. The host answers `session-full` if the request has a `requestId`, and ignores it otherwise (R1.7).
  - Open seat exists: reserve it. Else if any seat is `reserved` and the queue has fewer than `queueMax` (5): queue. Else `full`. A `taken` seat, held or not, is never available (R4.3).
- `release(seat)`: seat becomes `open`, and the caller pops the queue FIFO (R1.4).
- `take(seat, …)`: seat becomes `taken`. **R1.5:** the queue is drained with `session-full` only if no seat is `open` or `reserved`. Otherwise it stays queued.
- `setLink(seat, state)`, `findByToken(token)` (constant-time compare, R4.5).
- Queue entries hold `{ guestId, displayName, requestId }`. `ready: true` probes are filtered before `admit`.

### 3.1 One status function

All host status changes go through `refreshStatus()`, which calls `computeHostStatus()` (in `seats.ts`, pure) and `setStatus()` only if the value changed. No other code sets the host status. `refreshStatus()` also calls the signalling-hint check (section 15).

```
computeHostStatus(seats, flags):
  if closed                                  -> "closed"
  if any taken seat with link "up"           -> "connected"
  if any taken seat with link degraded/held  -> "reconnecting"
  if any seat reserved                       -> "connecting"
  if matchEnded (duel only)                  -> "paused"
  else                                       -> "waiting"
```

`matchEnded` is set when a duel's seat is lost to hold expiry or `bye`, and cleared when a new guest is reserved. Because rule 2 comes first, in a group game a guest that drops, leaves or expires does not change the status while another guest's link is up (R1.10). `refreshStatus()` runs after every seat or link change, and after a reservation starts, ends or fails. `sendAction` and `sendMove` require status `connected` or `paused`, as today. `sendAction` relays to each link inside its own `try/catch`, so a dead link does not stop the others. `onPeerLeft` is fired only when `mode === "duel"` (plus the existing `close()` call).

The guest has no seat table. Its status is set by its own link: `connecting` → `connected` (on `welcome`) → `reconnecting` → `connected`, or `error` / `paused` / `closed`.

## 4. Join flow (host)

`handleJoinRequest(msg)`:

1. Parse the body with `parseJoinRequestBody` (type, length, shape), including `requestId` and `v`. Invalid body: `join-reject invite-rejected`. Ignore `ready` probes.
2. If the `requestId` already produced a link or is in progress, ignore (R11.4). (Legacy requests have no `requestId`; they skip this check.)
3. Ticket check. Missing or different from `activeTicket`: `invite-rejected`. Expired: `invite-expired`. Group game started: `game-started`.
4. **Version check (chess only).** `v !== 2` → `join-reject version-mismatch`. This is before `admit`, so it never reserves or queues (R7.3). Cards skip the check and mark the guest `legacy` when `v` is missing (R7.4, R7.5).
5. `admit()`:
   - `ignored`: do nothing.
   - `seated`: `join-reject session-full` echoing the `requestId`; with no `requestId`, do nothing (R1.7).
   - `full`: `join-reject session-full`.
   - `queued`: send `join-queued` once (R2.4).
   - `reserved`: `startReservation(seat, guestId)`.

Every `join-ok`, `join-queued` and `join-reject` includes the guest's `requestId` when it sent one (R11.1). `createInvite()` sets `v: 2` in every invite (R7.1), and the guest sends `v: 2` and its `requestId` in `join-request`, from the same task that adds the host's version check.

`activeTicket` is **not cleared** after a join (fixes bug 3). It stays until `createInvite()` replaces it. When no seat can take the guest, a matching ticket gets `session-full` through `admit` (R1.6). An expired invite still answers `invite-expired`.

`startReservation(seat, guestId)`:

1. `matchEnded = false`. Send `join-ok`. Create a transport and an `attemptId`. Start the 20 s reservation timer. `refreshStatus()` (gives `connecting` if nothing else is up).
2. `await transport.connectAsHost(guestId, { attemptId, requestId })`, then `await waitHello(...)` (section 4.1). Both are bounded by the reservation timer, which closes the transport on expiry.
3. After `hello`: `take()`. Mint the token with `crypto.getRandomValues` (16 bytes, hex) unless the guest is legacy. Install the normal link handler and reset the guest's `SeqTracker` entry. Send `welcome` with `{ players, seat, state, rejoinToken, v: 2, gameStarted }`. Clear the timer, remember the `requestId` as having produced a link, fire `onPlayerJoined`, `refreshStatus()`, apply R1.5.
4. Failure or timeout, including "channel open but no `hello`": close the transport, `release(seat)`, send `join-reject direct-connect-failed` to that guest, `refreshStatus()` (no `error` on the host). Then `admit` the next queued guest and call `startReservation` for them.

A `reservationId` counter makes late results from a cancelled reservation harmless.

### 4.1 Waiting for `hello` (R18)

An open data channel on the host does not prove the guest's side opened. `waitHello(transport, guestId)` is the one place that checks it, for both a first join and a reconnect:

- Each transport has one `onMessage` handler that dispatches on a phase: `awaiting-hello`, then `linked`.
- In `awaiting-hello` the handler accepts only a `hello` envelope that decodes, has the right `sessionId` and `gameId`, and whose `fromPeerId` is the expected guest. `hello` payload: `{ displayName }`, parsed and truncated like `join-request`. Every other message is dropped, except that up to 16 well-formed messages that arrive straight after `hello` are buffered and replayed once the link handler is installed.
- **`hello` bypasses `seqIn`.** A reloaded guest numbers from 1 while the old tracker entry may be high. After the swap the guest's tracker entry is reset to 0, so the guest's next messages (numbered above `hello`) are accepted.
- The host waits for `hello` with no timer of its own. The reservation timer (20 s) or the reconnect attempt limit (15 s) ends the wait by closing the transport.

## 5. Guest flow and timers

- At construction the guest makes one `requestId` and arms a transport with it. It checks `invite.v`. Missing for chess: fail with `version-mismatch`. It sends `join-request` with `{ ticket, displayName, fingerprint, v: 2, requestId }`.
- **When the channel opens** (transport `connected`), the guest sends `hello` first, for a first join and for a reconnect (R18.1). It sends nothing else except `pong` until `welcome` arrives. It no longer calls `requestSync()` after connecting: `welcome` carries the state.
- **First-join welcome limit (R2.6).** On `join-ok` the guest starts a `joinWelcomeMs` (30 s) timer. `welcome` clears it. On expiry: `fail(direct-connect-failed)`. The 45 s and 60 s wait timers end at `join-ok` as before; this timer takes over.
- **Wait timer.** `t0` is the time of the first `join-request`. The deadline is `t0 + 45 s`. On the first `join-queued` from `invite.hostPeerId` with the current `requestId`, the deadline becomes `t0 + 60 s`. A flag `queuedSeen` makes later `join-queued` messages do nothing (R2.3). A `join-ok` or `join-reject` clears the timer. On expiry: `fail(host-unavailable)`.
- All reply handlers check `msg.fromPeerId === invite.hostPeerId` and `msg.sessionId`, and ignore a reply whose `requestId` is not the current one (R11.2). A legacy host (section 11) sends none; replies without `requestId` are then accepted from `hostPeerId` only.
- `join-reject` handling: map `reason` to a `P2pErrorKind` (`session-full`, `game-started`, `invite-expired`, `version-mismatch`, `host-unavailable`, `direct-connect-failed`, default `invite-rejected`). One helper `fail(err)` does, in this order (bug 1, R2.1, R2.5):
  1. Set a `failed` flag, so the transport state handler and the timers ignore anything that follows.
  2. `setStatus("error")`, and the signalling hint becomes `false`.
  3. Clear the wait timer and the reconnect interval and timer, and call `close()` on the armed guest transport (this closes its `RTCPeerConnection` and data channel) and set `guestTransport = null`.
  4. `onError(err)` last, so the specific reason is the final event.

  Every guest failure path calls `fail()`: `join-reject`, the 45 s and 60 s timeouts, `version-mismatch` from the invite, an expired invite, a failed `connectAsGuest`, and the 120 s reconnect limit. Closing the transport in step 3 emits `closed`, which the `failed` flag swallows, so it fires no `onPeerLeft` and no second status.
- `rejoinToken` option: skip `join-request` and start a reconnect episode at once (section 8.6).

## 6. Moves (R3)

Chess behaviour lives in the chess plug-in (section 14); the wire format and the rules below are unchanged by that split.

- `ChessSyncEngine.applyMove(input)`: a string goes through the SAN path. An object is checked first (`from`/`to` match `/^[a-h][1-8]$/`, `promotion` one of `q r b n`), then passed to chess.js as `{ from, to, promotion }`. Both return `{ san, from, to, promotion?, ply }`, where `ply` is the new length of the move list. Failure throws `P2pError("illegal-move")`.
- `sendMove(move)`:
  - Guest: sends `move` with `{ san }` or `{ from, to, promotion? }`. It does not apply the move locally.
  - Host: applies and relays. On failure it calls `onMoveRejected(reason, snapshot)` and then throws the `P2pError`, as it does today.
- Host receiving a guest move: validate the payload, check turn (existing seat/colour rule), apply, echo to every guest including the sender with `{ san, from, to, promotion?, ply }`. `onPeerMove` fires on the host only when the sender is not the host.
- Illegal or out of turn: `move-reject { reason, state }` goes only to the sender. Nothing changes. The host does not fire `onError` for a guest's bad move. The guest fires `onMoveRejected(reason, state)` and loads `state`.
- Guest receiving an echoed `move`: if `ply === moves.length + 1`, apply it. For its own move it does not fire `onPeerMove`; for another player's it does, with `detail`. If `ply <= moves.length`, ignore. If `ply > moves.length + 1`, call `requestSync()`.
- `squares` in `sync-state` and `welcome` are derived from the SAN replay on load, so `moves` and `squares` cannot disagree.

## 7. Validation (R6.1)

All parsers return a typed value or `null`; `null` means "drop and, where useful, reject". None throw out of an event handler. Every channel and signal handler is wrapped in `try/catch` that reports through `onError` without touching session state.

| Input | Limits |
|-------|--------|
| Envelope | Existing 64 KB check, plus `seq` is an integer ≥ 1. `fromPeerId` must equal the link's peer (host side). `gameId` must equal ours. |
| `join-request` body | `ticket` string ≤ 128; `displayName` string, trimmed, cut to 64; `v` integer or absent; `fingerprint` string ≤ 128; `requestId` hex string 16 to 64 chars or absent (absent allowed only for cards). |
| `reconnect` body | `token` exactly 32 hex chars; `requestId` as above (required). |
| `hello` payload | `displayName` string, trimmed, cut to 64. |
| `offer` / `answer` body | `attemptId` positive safe integer (absent allowed only for legacy peers); `requestId` as above; `sdp` string ≤ 32 KB. |
| `ice` body | `attemptId`; `candidate` object whose JSON is ≤ 4 KB. |
| `move` payload | Exactly one of `san` (string ≤ 16) or `{from,to,promotion?}`. |
| `welcome` / `sync-state` | `players` array ≤ 6 of `{peerId,displayName}` strings; `moves` array ≤ 1000 SAN strings; `fen` string ≤ 100; `squares` optional. `rejoinToken` 32 hex chars. |
| `move-reject` | `reason` string ≤ 200, `state` as `sync-state`. |
| Resume state | Same checks on `P2pHostState`. A bad state throws `P2pError("protocol")` from `createP2pHost`. |

Tickets and tokens never appear in error messages or logs. The library has no logger. It only passes `Error` objects with fixed messages to `onError`.

## 8. Reconnect (R4)

### 8.1 Attempt IDs and request IDs

`attemptId` is a number the host issues per `connectAsHost`: `max(lastAttempt + 1, Date.now())`. It is monotonic across a host restart. It is in the body of `offer`, `answer` and `ice`. The `offer` also carries the guest's `requestId` (confirmed in review).

- Host transport: ignores `answer`/`ice` whose `attemptId` is not its own.
- Guest transport (armed with a `requestId`):
  - An `offer` whose `requestId` differs from the armed one is ignored. This stops a replayed old offer from a previous page load: a freshly reloaded guest has no attempt memory, but it does have a new `requestId`.
  - While the transport is `connected` it ignores every `offer` (R11.5).
  - An `offer` with a **higher** `attemptId` replaces the peer connection (new `RTCPeerConnection`, ICE queue cleared) and becomes current. The same `attemptId` is a repeat from the host's resend loop: resend the stored answer, do not call `setRemoteDescription` again. A **lower** id is ignored.
  - `ice` with a lower id is dropped, the current id is applied or queued, a higher id is held in a bounded buffer (64) until that offer arrives.
- Legacy peers (section 11) are the only ones exempt from the ID checks (R7.5).
- Test transport exception: the memory guest counts as `connected` as soon as it answers (there is no ICE step), so it re-answers a repeat of the **same** attempt even when connected. Any other offer is ignored while connected. WebRTC has no exception: a connected guest ignores every offer.
- `connectAsHost(remote, opts?)` and `armGuest(remote, opts?)` take their options object as optional, so existing callers of the exported `createTransport` keep working. `attemptId` defaults to `Date.now()`.

### 8.2 ICE queue

Per attempt: `pendingIce` is filled until `setRemoteDescription` resolves, then flushed in order. It is cleared when the attempt changes (R4.9). The existing `signalChain` keeps SDP and ICE handling serial. `signalChain`, the ICE queue and the offer loop were added in `fa60022` (now committed), and are the baseline this design extends.

### 8.3 Offer resend

`connectAsHost` sends the offer at once, then at most once every 3 s (`offerResendMs`) until connected, failed, closed or the 30 s limit (R4.12). It replaces the current 400 ms cycle in `fa60022`. On the memory transport the same 3 s limit applies to the offer and to the `join-request {ready:true}` probe. A host that receives a probe re-sends the offer at most once per 3 s. The guest arms its transport before it sends the `join-request`, so the first offer is not missed, and the one-shot-offer test still passes.

### 8.4 Transport state (R4.2)

`pc.connectionState`:

- `disconnected` while `connected`: the transport sets `"disconnected"` and starts a 30 s timer. If the state returns to `connected` it clears the timer and sets `"connected"`. On expiry it sets `"closed"`.
- `failed` while `connected`: `setState("failed")` at once. (Before: `closed`.)
- `failed` while `connecting`: `failed`, as today.
- Data channel `onclose`: `closed`.

`getIceServers` is called inside an async init each time a peer connection is created. If it throws or returns nothing, the transport uses `iceServers`. `iceTransportPolicy` goes into the `RTCPeerConnection` config.

Session reaction to transport state, for a link that was up:

| Transport state | Link state | Effect |
|-----------------|-----------|--------|
| `disconnected` | `degraded` | `refreshStatus()` gives `reconnecting` if no other link is up. Guest: status `reconnecting`. |
| back to `connected` | `up` | Status returns through `refreshStatus()` (guest: `connected`). |
| `closed` / `failed` | `held` | Host: close the transport, start the 120 s hold timer (once), `refreshStatus()`. Guest: start a reconnect episode (8.6). |

Ping misses (3) take the same path as `closed`. `sendMove` still requires `connected` or `paused`, so a move attempted while `reconnecting` throws `not-connected`.

### 8.5 Reconnect on the host (R4.5, R11, R18, R19)

`handleReconnect(msg)`:

1. Parse the body (`token`, `requestId`). Invalid: ignore.
2. If `requestId` already produced a link: ignore (R11.4). If an attempt for the **same** `requestId` is in progress: ignore (R19.2).
3. `findByToken(token)`. No match: send `join-reject` (echoing `requestId`) and **change nothing** (R4.6).
4. Match: **whatever the link state** (`up`, `degraded` or `held`). Each seat has at most one pending attempt (`pendingAttempts: Map<seat, Attempt>`). If one exists for a **different** `requestId`, close its transport, clear its timer, and replace it (R19.1). Then start the new attempt: new transport, new `attemptId`, `connectAsHost(msg.fromPeerId, { attemptId, requestId })`, then `waitHello` (4.1), all inside the 15 s limit. The old link stays in place and keeps working. **No `join-reject` is ever sent for a valid token.** If the attempt fails, nothing changes: the hold timer, if any, keeps running.

When `hello` arrives on the new transport, `swapLink(seat, newTransport, newPeerId)` first checks that the seat is still `taken` and that this attempt is still the seat's pending attempt. If not (the hold expired, a `bye` arrived, or a newer attempt replaced it), it closes the new transport and does nothing else (R4.18). Otherwise it runs synchronously:

1. Close the old transport. Its handlers check `links.get(id)?.transport === transport` and ignore it from now on, so a late message cannot reach the session.
2. `seqIn.reset(oldPeerId)` and `seqIn.reset(newPeerId)` (R4.7).
3. Rebind the seat's `guestId` to `newPeerId`, re-key `links`, and replace the entry in `players`, all in this one step (R4.13).
4. Set the link to `up`, clear the hold timer, remember the `requestId` as having produced a link, clear the pending attempt.
5. Send `welcome` with the full move list and squares, then `refreshStatus()`. No `onPlayerJoined`, no `onPlayerLeft`.

A peer-ID change before step 3 never happens: nothing reads the new ID until `hello` has confirmed the link.

A replayed `reconnect` with an old, never-linked `requestId` can supersede a running attempt once. The guest's next 3 s retry carries its current `requestId` and supersedes it again, so this converges. Superseded IDs are not blacklisted, because that would lock out the guest's own retries.

The memory transport keeps one pipe per attempt (the key includes `attemptId`), so closing the old transport cannot close the new pipe. This is a test-transport change only.

### 8.6 Reconnect on the guest

A reconnect **episode** starts on a drop of an up link, on `checkConnection` finding no reply, or at construction with `rejoinToken`. It has one `requestId`, one armed transport, one 3 s interval and one 120 s timer (R4.16).

- Every 3 s, and once immediately: send `reconnect { token, requestId }`. Retries use the current `requestId`, which changes only in the lost-`welcome` case below (R4.4, R11.3, R4.17).
- Failed or closed events from the episode's own transport do not start a new episode. Only an up link going down does.
- When the episode's transport opens: send `hello` (R18.1), `seqIn.clear()` (the **whole** tracker, R4.7), and start the `welcomeWaitMs` (5 s) timer. **The interval and the 120 s timer keep running** until `welcome` arrives (R18.4).
- **Lost `welcome` (R4.17).** If `welcome` has not arrived 5 s after the channel opened, or that channel closes or fails first: close that transport, make a **new** `requestId`, arm a new transport with it, send `reconnect` at once, and carry on with the 3 s retries. The 120 s timer is not restarted. Why a new `requestId`: the host may already have swapped the link, and it then ignores the old `requestId` (R11.4). And a guest transport that is `connected` ignores every new offer (R11.5), so the old transport cannot be reused. This is the only case where one episode uses a second `requestId`. `seqIn.clear()` runs again when the next channel opens.
- On `welcome`: make the episode transport current, close the old one, stop the interval and the 120 s timer, load the full state (`loadState` with squares), set status `connected`, fire `onSync` (R4.14). `onRejoinToken` fires only if the token changed.
- After 120 s: `fail(host-unavailable)`.
- `bye` from the host: status `paused`, `onPeerLeft`, then `onError(host-left)`, no retries.
- **Ping timer.** One `pingTimer` per session. `startPingLoop()` returns at once if it already exists, so a reconnect never starts a second one (R4.15). The guest counts missed pongs and treats 3 as a drop. For the guest, the timer starts at the first `welcome`.

### 8.7 Drop and expiry on the host

- Hold timer expiry: `release(seat)`, remove the player, fire `onPlayerLeft`. In a duel set `matchEnded`, fire `onPeerLeft` once, then `refreshStatus()` gives `paused` (R4.10, AC-c). In a group, fire only `onPlayerLeft`, and the status follows `computeHostStatus()` (R1.10). After that `createInvite()` works and a new guest receives the current position through `welcome`.
- During the hold the guest stays in `players`, so `createInvite()` throws `session-full` (AC-b).
- `bye` from a guest: no hold. Release at once and do the same steps as expiry (R4.11).
- **Hold expiry and `bye` call `cancelPendingAttempt(seat)` first** (R4.18): it clears the attempt's 15 s timer, closes its transport and removes it from `pendingAttempts`. If a `hello` still reaches that transport, the guard in `swapLink` (8.5) closes it and the seat stays open. Until the attempt code exists (task 8b) this call is a no-op.
- Legacy peers: no hold. A drop releases the seat at once and fires `onPlayerLeft` (and in a duel `onPeerLeft`), as today.

## 9. Host restart (R5)

- `exportHostState()`: the host returns `P2pHostState`, copied, with **legacy guests left out** (R21.1). A guest returns `null`.
- `createP2pHost({ resume })`: validate (section 7). `sessionId` and `peerId` come from `resume`. If `opts.sessionId` or `opts.peerId` is also set and differs, throw `P2pError("protocol")`. If `packId`, `game` or the effective `maxPlayers` differ from the options, throw `P2pError("protocol")`. Replay `moves` through the rules plug-in's `load`, restore `gameStarted`, `activeTicket` and `ticketExpires`. Each saved seat becomes `taken` with link `held`, hold 120 s from now. With no saved seat the status is `waiting`. Otherwise `refreshStatus()` gives `reconnecting`.
- `sessionId` option: used instead of `randomId("sess")`. Non-empty string, at most 128 chars.
- `checkConnection()`: pings every up link now (host) or the host link (guest). A 5 s timer starts. Any pong or inbound message since the ping cancels it. At expiry the link is treated as a drop (8.4). Calling it while `reconnecting` does nothing.
- After a restart the host's `SeqIssuer` starts at 1. The guest clears its whole tracker when the new host link opens (8.6), so its own echoed moves are not dropped (R4.7, R17).

## 10. Timers

All limits live in `P2P_DEFAULTS` (section 14.3). All timers use `setTimeout`/`setInterval` and `Date.now()`, so Vitest fake timers drive them. All are cleared in `teardown()`.

| Timer | Where | Default |
|-------|-------|---------|
| Seat reservation (covers connect plus `hello`) | host, per seat | 20 s |
| Guest wait for answer | guest | 45 s, 60 s from the first request after `join-queued` |
| Ping | both, one timer each | 15 s, 3 misses = drop |
| `disconnected` grace | transport | 30 s |
| Hold | host, per seat | 120 s |
| Offer resend | host transport | first at once, then at most every 3 s |
| Reconnect retry | guest | 3 s |
| Guest reconnect limit | guest | 120 s, never restarted |
| Welcome wait after the channel opens (reconnect) | guest | 5 s (`welcomeWaitMs`) |
| Welcome wait after `join-ok` (first join) | guest | 30 s (`joinWelcomeMs`) |
| Reconnect attempt (covers connect plus `hello`) | host | 15 s |
| `checkConnection` reply | both | 5 s |

The memory transport's connect loop changes from 40 × 25 ms to "until connected, closed, or 30 s". The 20 s reservation timer, not the transport, decides the timeout. The loop also exits when closed.

## 11. Old card peers (R7.5, R7.6, R12)

- Host: a cards `join-request` without `v` marks that seat `legacy`. For that guest only, the host's transport is created with `legacyIds: true`: `answer` and `ice` without `attemptId` are accepted. The host still sends `attemptId` in its `offer`; old guests ignore unknown fields. Replies carry no `requestId` because none was sent. The seat has no token and no hold. Old guests already send `hello` after connecting (`{ displayName }`), so `waitHello` works for them unchanged (R18.5).
- Guest: toward a cards host whose invite has no `v`, the transport is armed with `legacyIds: true`. Offers without `attemptId` or `requestId` are accepted from `hostPeerId` only, and replies without `requestId` are accepted from `hostPeerId` only.
- The legacy exemption is by peer, never global. A chess peer or a `v: 2` cards peer that omits an ID is ignored.
- Correction: the legacy rules above cover card packs only. An old app that hosts a chess pack does so as `"cards"`, with no move checks. A chess guest must refuse such an invite with `version-mismatch` and must never join it as cards. A new chess host refuses old guests that send no `v` (R7.1).
- Legacy test harness: a signalling wrapper strips `v`, `requestId` and `attemptId` from the guest's outgoing and incoming bodies, and the guest is given an invite without `v`. This behaves like a v1 guest.

## 12. Test plan

Test files: `test/p2p/seats.test.ts` (pure), `test/p2p/transport.test.ts` (fake `RTCPeerConnection` assigned to `globalThis`, fake timers), `test/p2p/session.test.ts` (memory transport, fake timers where timing matters), `test/p2p/legacy.test.ts` (v1-style cards), `test/p2p/rules.test.ts` (plug-in and counter plug-in), plus `chess-sync.test.ts` and `messages.test.ts` extended. Existing tests stay, except where noted in `requirements.md` section 0. Each test below is written first and must fail on the current code before the change is made.

### 12.1 Items 1 to 7 from the first review, and the extra items

| Item | Failing-first test |
|------|--------------------|
| 1a. Live-link reconnect | Guest A is connected and the host has not noticed any drop. A new guest instance with A's token and a new `requestId` sends `reconnect`. The host never sends `join-reject` to it. The old link keeps working until the new one is confirmed by `hello`. After that: one link, welcome with all moves, the old transport is closed. A further move from the new link works. Today `reconnect` is ignored. |
| 1b. `disconnected` status | Fake pc goes `disconnected` while connected. Status becomes `reconnecting` at once on host and guest. The pc returns to `connected` within 30 s: status back to `connected`, no hold. The pc stays `disconnected` 30 s: link `closed`, 120 s hold starts. Today the transport treats it as closed immediately. |
| 2a. Request ID echo | `join-ok`, `join-queued` and `join-reject` carry the guest's `requestId`. Reply with another `requestId` is ignored: no status change, no `onError`, 45 s timer unchanged. |
| 2b. Replay | Host ignores a `requestId` that already produced a link (a replayed `join-request` and a replayed `reconnect`). Repeats of an in-progress `requestId` start no second attempt. All retries in one reconnect carry one `requestId`; a second drop makes a new one. |
| 2c. Offers and seated guests | A connected guest ignores an `offer`. An `offer` with another `requestId` is ignored by a freshly reloaded guest. A `join-request` from the seated guest with a `requestId` gets `join-reject session-full` echoing it. One with no `requestId` gets no reply (see RV-C1, RV-C2). |
| 3. Seq reset | 10 moves, `exportHostState()`, close the host, `createP2pHost({ resume })`. The guest reconnects. Play 4 more moves, both sides. Moves and FEN match on both sides, and the guest's own echoed moves are not dropped. Today these are dropped because the guest tracker keeps the old counter. |
| 4. Legacy cards | A v1-style cards guest (no `v`, no IDs) connects, sends and receives `sendAction`, and a drop frees its seat. A chess guest without IDs is refused. A `v: 2` cards guest that omits `attemptId` is ignored. A new cards guest connects to an invite without `v`. |
| 5. Group status | Host + 3 guests connected. One guest drops: host status stays `connected`, `sendAction` reaches the other two, `onPeerLeft` is not fired. The same when one guest sends `bye` and when one hold expires. When the last guest is lost the status follows `computeHostStatus()`. A duel still fires `onPeerLeft` once. |
| 6. Queue | Group, 2 seats open, 3 guests arrive. The first two reserve, the third queues. When the first connects, the third stays queued while the second seat is still reserved. If the second connects and nothing is open or reserved, the third gets `session-full`. A seat freed later admits the queued guest. |
| 7. Host state | `exportHostState()` includes `packId`, `game`, `maxPlayers`, `gameStarted`. `resume` with a different `packId`, `game` or `maxPlayers` throws `P2pError("protocol")`. `gameStarted` survives a restart in a group game (a late join gets `game-started`). |
| E1. Rebind | A guest returns with a different peer ID. `players` and the seat owner keep the old ID until the new link is confirmed by `hello`, then switch together. If the attempt fails, nothing changes. |
| E2. `onSync` | After a reconnect the guest's `onSync` fires once with the full state. |
| E3. One ping timer | After a reconnect, `vi.getTimerCount()` is the same as before, and the guest sends one ping per 15 s. |
| E4. Offer resend | With fake timers and a guest that never answers, the host sends at most 1 offer in the first 3 s, and at most 11 in 30 s. The memory probe follows the same limit. |
| E5. Guest limit | After a drop with no host, the guest fails with `host-unavailable` at 120 s, status `error` first. |
| G. Close on failure | With the fake `RTCPeerConnection` and `transportKind: "webrtc"`, a guest refused with `session-full` has its fake pc `close()` called and its data channel closed. At the time `onError` fires, the pc is already closed and status is `error`. No `onPeerLeft` fires. The same check for `invite-expired`, `version-mismatch`, `invite-rejected` and the 45 s timeout. With the memory transport, the guest transport state is `closed`. Today the pc stays open. |

### 12.2 Core tests

| Item | Test |
|------|------|
| Bug 1 | Guest told `session-full` ends with `onError(session-full)` as the last event, and `status === "error"` when `onError` runs. |
| Bug 2 | Guest rejoins with its token (AC-a), instead of `invite-rejected`. |
| Bug 3 | First guest never answers. After 20 s the seat is open, the host is `waiting` (not `error`), and the next guest connects. |
| Bug 4 | Host never answers: `host-unavailable` at 45 s. |
| Bug 5 | See 1b. `failed` drops at once. |
| Bug 6 | ICE before the offer is queued and applied after `setRemoteDescription`. Stale-attempt ICE is dropped. |
| L1 | Two guests join together: one seated, the other's last event is `session-full`. Queue of 5 plus 1 rejected. Repeated request ignored. `ready` probes never queue. Group: each seat independent. |
| L2 | `join-queued` from a stranger is ignored. A repeated `join-queued` does not move the 60 s limit. The limit is 60 s in total. |
| L3 | Own move not delivered to `onPeerMove` but in history. Illegal and out-of-turn moves give `onMoveRejected` with the host state. `ply` numbering. Castling, en passant and promotion by squares. Bad promotion letter rejected. |
| L4 | AC-a, AC-b, AC-c. 5 moves, drop, rejoin. Reloaded guest numbering from 1. Wrong token: seat untouched, `join-reject` sent. Old-attempt `offer`/`answer`/`ice` ignored. `bye` ends at once. `onPeerLeft` once. |
| L5 | Export, restart with `resume`, guest reconnects, same position. `checkConnection` reconnects after 5 s without a reply. |
| L6 | Garbage envelopes, wrong-shape payloads and oversized bodies do not crash or change state. A scan of reported error messages shows no ticket or token. |
| Version | A chess `join-request` without `v` gets `version-mismatch`, and a following valid guest still gets the seat (no reservation, no queue entry). A new guest refuses an invite without `v` for chess. |

### 12.3 Second review (changes A to F)

| ID | Failing-first test |
|----|--------------------|
| RV-A1 | First join: the host side opens but the guest never sends `hello`. The seat is not taken, no `welcome` is sent, and the host is `waiting`. After the reservation ends, the next queued guest gets the seat. |
| RV-A2 | Reconnect: the host side opens but the guest never sends `hello`. The old link and the seat stay as they were (held if the hold was running), and a later retry from the same episode succeeds. |
| RV-A3 | A reloaded guest whose first message is `hello` with `seq` 1 is accepted by a host whose tracker entry for that guest is high. Its next messages (`seq` 2, 3) are accepted. |
| RV-A4 | The guest's first message on an opened channel is `hello`, for a first join and for a reconnect. During a reconnect, a channel that opened without `welcome` does not stop the 3 s retries or the 120 s timer. When `welcome` arrives the guest status becomes `connected`. |
| RV-A5 | A legacy cards guest's `hello` (`{ displayName }` only, no IDs) is accepted by `waitHello`, and the seat is taken after it. |
| RV-H1 | Reconnect: the host swaps the link, but `welcome` is lost on the way. After 5 s the guest closes that transport, makes a new `requestId`, arms a new transport, and gets back in. The whole episode ends within the original 120 s, and the 120 s timer was not restarted. The same happens when the channel closes before `welcome`. |
| RV-H2 | First join: `join-ok` arrives and the channel opens, but `welcome` never arrives. The guest fails at 30 s after `join-ok` with `direct-connect-failed` (status `error` first, transport closed). |
| RV-I1 | The hold expires while a reconnect attempt waits for `hello`. The `hello` then arrives. The seat stays open, no `welcome` is sent, and that transport is closed. The same for a guest `bye` during the attempt. |
| RV-J1 | `createInvite().v === 2`. The guest's `join-request` carries `v: 2` and a `requestId`. The existing duel tests pass with the host's version check on. |
| RV-B1 | Two `reconnect` messages for one seat with different `requestId`s and a valid token. Only the newer attempt completes, and the older attempt's transport is closed. |
| RV-B2 | A repeat of the running `requestId` starts no second attempt and closes nothing. |
| RV-C1 | A seated guest that lost its token sends a `join-request` with a `requestId`. The host answers `join-reject session-full` with that `requestId`. A connected guest that receives such a reply for an old `requestId` ignores it: no status change, no `onError`. |
| RV-C2 | A `join-request` with no `requestId` from a seated guest gets no reply. A guest that is only reserved or only queued, and repeats its request, still gets no reply. |
| RV-D1 | Group, host + 2 guests (`maxPlayers` 3), all connected: `onSignallingNeeded` has fired `true` first, then `false` once full. One guest drops: host status stays `connected`, the event fires `true`. The guest rejoins: the event fires `false`. The event never fires twice in a row with the same value. Closing the host fires `false`. |
| RV-D2 | Guest side: `true` at the start, `false` when `welcome` arrives, `true` while reconnecting, `false` again after `welcome`, `false` after `fail()` and after `close()`. |
| RV-E1 | Export with one old and one new card guest. Only the new one is in `seats`. `resume` accepts the result. |
| RV-F1 | A test-only shared-counter plug-in (internal factory) works through join, action, reconnect and resume with no chess involved. (Started in task 4, extended in tasks 8 and 9.) |
| RV-F2 | A static test reads `session-core.ts` and checks it has no import of `chess.js`, `chess-sync` or `rules-chess`. |
| RV-F3 | The internal factory with `reservationMs: 1000` frees an unanswered seat at 1 s, and with `queueMax: 1` rejects the second queued guest. |
| RV-F4 | The cards pass-through plug-in keeps today's behaviour: the existing group test passes unchanged, and `getFen()`/`getMoves()` on a cards session do not throw. |

## 13. Risks

- **Fake timers and the memory transport.** Both use `setTimeout`. Tests advance with `vi.advanceTimersByTimeAsync`. I will confirm this with the first test before writing the rest.
- **3 s offer resend and existing tests.** The memory transport used to resend every 25 ms. The guest arms before it sends the `join-request`, so the first offer is received. The one-shot-offer test checks this.
- **Moving to `hello`-first changes timing.** The guest becomes `connected` on `welcome` instead of when the channel opens, and no longer calls `requestSync()` after connecting. Existing tests wait for `connected` on both sides, so they still hold. This is checked in task 6.
- **Replay can supersede one attempt** (section 8.5). It converges on the guest's next retry.
- **Old group test uses `killPeerChannelForTests`.** That helper used to set guest status `paused`; it now lets the transport report `closed`, which the guest turns into `reconnecting` (task 8a). The group test's wait condition changed from "host lists 5 players or the guest is `paused`" to "the guest is `reconnecting`", because the host now holds the seat for 120 s and still lists 6 players.
- **Plug-in snapshot type.** The plug-in's snapshot keeps the public `P2pChessSyncState` shape (`fen`, `moves`, `squares`), because `onSync` and `onMoveRejected` expose it. The counter test plug-in maps its value into `fen` and its history into `moves`.
- **Legacy peers** accept ID-less messages by design. The exemption is per peer and limited to cards.

## 14. Generic core and rules plug-in (F)

Internal structure only. The shared public interface does not change.

### 14.1 Plug-in interface

```ts
// rules.ts (not exported from index.ts)
export type P2pRulesEvent =
  | { type: "move"; san: string; detail?: P2pMoveDetail }
  | { type: "action"; action: unknown };

export interface P2pRules {
  readonly kind: string;
  /** Wire message type that carries this game's actions: "move" or "action". */
  readonly wireType: "move" | "action";
  /** Fixed player count (chess: 2). Unset: taken from the options. */
  readonly fixedPlayers?: number;
  /** Guests must send protocol v2 or newer (chess: true). Cards: unset. */
  readonly requiresV2?: boolean;
  /** Check an untrusted wire payload. null = reject. */
  parse(payload: unknown): { action: unknown } | null;
  /** Wire payload for an action a guest sends to the host. */
  toWire(action: unknown): unknown;
  /** Host: validate and apply an action from `seat` (0 = host). */
  apply(action: unknown, seat: number):
    | { ok: true; echo: unknown; event: P2pRulesEvent }   // echo is relayed to all
    | { ok: false; reason: string; kind?: "illegal-move" | "illegal-action" };
  /** Guest: apply a payload the host echoed. May throw P2pError. */
  applyEcho(echo: unknown):
    | { kind: "applied"; event: P2pRulesEvent }
    | { kind: "ignored" }     // bad shape or already applied
    | { kind: "gap" };        // skipped ahead: ask for a sync
  snapshot(): P2pChessSyncState;
  load(state: P2pChessSyncState): void;     // throws P2pError on bad data
  position(): string;                       // public getFen()
  history(): string[];                      // public getMoves()
  fromMoveInput?(move: unknown): unknown;   // sendMove()
}
```

The core owns: session ID, seats, queue, signalling, link and hold handling, reconnect, host export and resume, and message delivery. It never reads a move or a position. It calls the plug-in for the three things above.

- `rules-chess.ts`: `wireType: "move"`. Wraps `ChessSyncEngine`. `apply` does the seat/colour turn check and `applyMove`, and builds the `{ san, from, to, promotion?, ply }` echo. `applyEcho` implements the `ply` rules of section 6.
- `rules-cards.ts`: `wireType: "action"`. `parse` accepts any defined action as today. `apply` returns the action as the echo. `snapshot()` is `{ fen: "", moves: [] }`. `position()` is `""` and `history()` is `[]`. Old guests skip an empty `fen` on load, so they are not affected.
- `session.ts` picks the plug-in from `game`. The core never branches on `game`. When the plug-in does not own the `"action"` wire type (chess), the core relays `sendAction` actions as a plain pass-through, as it always has.

### 14.2 Test-only plug-in

`test/p2p/rules.test.ts` defines a shared-counter plug-in (action `{ add: number }`, snapshot value in `fen`, history in `moves`) and creates sessions with the internal factory from `session.ts`. It proves the core works through join, action, reconnect and resume without chess (RV-F1). The factory is not exported from `index.ts`.

### 14.3 Defaults

```ts
// defaults.ts (internal)
export const P2P_DEFAULTS = {
  reservationMs: 20_000, guestWaitMs: 45_000, guestQueuedWaitMs: 60_000,
  holdMs: 120_000, disconnectGraceMs: 30_000, reconnectRetryMs: 3_000,
  reconnectAttemptMs: 15_000, guestReconnectLimitMs: 120_000,
  welcomeWaitMs: 5_000, joinWelcomeMs: 30_000,
  checkReplyMs: 5_000, pingMs: 15_000, missLimit: 3, offerResendMs: 3_000,
  connectTimeoutMs: 30_000, queueMax: 5, maxGroupPlayers: 6,
  inviteTtlMs: 120_000,
} as const;
export type P2pLimits = { -readonly [K in keyof typeof P2P_DEFAULTS]: number };
```

The internal factory takes `limits?: Partial<P2pLimits>` and merges it over `P2P_DEFAULTS`. The session passes the transport its share (`disconnectGraceMs`, `offerResendMs`, `connectTimeoutMs`). The public options do not change. The existing constants in `session.ts` (`PING_MS`, `MISS_LIMIT`, `DEFAULT_INVITE_TTL`, `MAX_GROUP_PLAYERS`) move into this object, and `inviteTtlMs` from `CreateP2pHostOptions` still wins when set.

## 15. Signalling hint (D)

`onSignallingNeeded?(needed: boolean)` tells the app whether it must keep listening for signals. A group host that is still `connected` because other guests are up cannot say so through the status alone (R20.4).

- **Host**, computed by `computeHostSignallingNeeded(seats, closed)` in `seats.ts`: `true` if any seat is `open`, `reserved`, or `taken` with a link that is degraded or held. `false` when every seat is `taken` with its link up, and after close.
- **Guest**: `true` while status is `connecting` or `reconnecting`. `false` for `connected`, `error`, `paused` and `closed`.
- The session keeps the last value sent (initially "none"). It fires once at the start, then only when the new value differs. The host evaluates it inside `refreshStatus()`. The guest evaluates it inside its own status setter, so `fail()` and `close()` give `false` before `onError` and before `onStatus("closed")` is observed by the app. Order for `fail()`: status `error`, hint `false`, transport closed, `onError`.

## 16. Generic sessions (R23)
Source: `generic-sessions.md`, and the review in `generic-review.md`. The core still branches on `wireType` only, never on `game`. Chess keeps its own history and is not changed.

### 16.1 Game kind
- `CreateP2pHostOptions.game?: "chess" | "cards"`. Unset gives the generic plug-in, which is the existing `rules-cards.ts` with an action log added. The invite keeps `game: "cards"`. The JSDoc says that `"cards"` means any game without built-in rules.
- The library has no app rules. The online chess check lives in the app repo.

### 16.2 Action log (`action-log.ts`, new, pure, not exported)
```ts
/** Public entry: what getActions() and onActionHistory() return. */
export type P2pAction = { n: number; fromPeerId: string; action: unknown };
/** Stored entry: a public entry plus what the host needs to ignore a resend (review fix 2). */
export type StoredAction = P2pAction & { seat: number; aid: string | null };
export const ACTION_LOG_LIMITS = {
  maxEntries: 2000, maxBytes: 512 * 1024, maxActionBytes: 16 * 1024, partBytes: 32 * 1024,
  maxOutbox: 100, aidWindow: 256,
} as const;
export class ActionLog {
  /** Numbers every entry. Stores it unless a limit is hit (then complete = false). */
  append(fromPeerId: string, seat: number, aid: string | null, action: unknown): { n: number; stored: boolean };
  since(n: number): StoredAction[];              // stored entries with number > n
  all(): StoredAction[];                         // copy
  get complete(): boolean;                       // sticky: false once anything was not stored
  get lastNo(): number;                          // last number given, stored or not
  parts(fromN: number): StoredAction[][];        // batches, each at most partBytes of JSON
  static validate(list: unknown, lastNo: unknown, maxSeat: number): StoredAction[] | null;
}
```
- Numbering never restarts. An entry that is not stored still takes a number, so a later echo never reuses one.
- `validate` is the only check for lists from peers and from storage. It accepts at most `maxEntries` entries. Each entry is an object with `n` a safe integer from 1 to `lastNo`, strictly increasing. `fromPeerId` is a string of 1 to `MAX_ID_LENGTH`. `seat` is an integer from 0 (the host) to `maxSeat`. An entry with seat 0 SHALL have `aid` null. `aid` is null or 16 hex characters. `action` is JSON-safe and at most `maxActionBytes`. The total is at most `maxBytes`. It returns copies.
- `getActions()` and `onActionHistory` return `P2pAction` objects, without `seat` and `aid`.

### 16.3 Host
- New fields: `actionLog: ActionLog`, and `seenAids: Map<seat, Set<string>>`, capped at `aidWindow` (256) per seat, oldest dropped first. The key is the seat number, because a rebound seat gets a new peer ID.
- `hostApplyAndRelayAction(fromPeerId, action, opts)` for generic sessions:
  - `transient`: relay `payload: { action, transient: true }` to every link. No number, no store.
  - Otherwise, if the `aid` is already in `seenAids` for that seat, this is a resend (review fix 1). Send the original echo, with the same `n` and `aid`, to that guest only. Do not apply it again. Do not reply to anyone else.
  - Otherwise `append` with the seat and `aid`, add the `aid` to `seenAids`, and echo `payload: { action, n, aid? }` to every link, including the sender, as today. `onPeerAction` fires only for peer actions, as today.
  - A guest with no `aid` (an old guest) is never deduplicated.
- The original echo for a resend comes from the stored entry. If the entry was not stored, the host cannot repeat it, so it sends nothing. Its `aid` stays in `seenAids` and the guest's outbox entry then waits for the next history part (see 16.4).
- Seat: the host sets each entry's seat from the link the action arrived on (0 for its own actions). It never reads a seat from a message.
- Host status: a numbered generic host accepts `sendAction` while `connected`, `paused` or `reconnecting` (review fix 5). It numbers, stores and applies the action. Returning guests receive it as history. `waiting` and `closed` throw `not-connected` as today.
- `exportHostState()` adds `actions` (stored entries with `seat` and `aid`), `actionsComplete` and `lastActionNo` when the plug-in is generic.
- `sendAction` gets an optional second argument, `{ transient?: boolean }`.
- The invite gets `features: ["history"]`, set only by a generic host. `parseInvite` accepts it.

### 16.4 Guest
- New fields: `lastNo` (highest `n` applied), `log` (`P2pAction[]` in memory), `outbox` (`{ aid, action }`, used only when the host is numbered), `historyBuf` (parts received so far), `historyOpen` (one `history-request` at a time), and `numbered` (false once the host sends an echo with no `n`).
- The host is numbered when `invite.features` includes `"history"`. Only then does the guest send `aid`, keep an outbox and send `history-request`.
- Echo handling (generic):
  - `transient`: fire `onPeerAction` if the sender is not this guest, so a guest's own transient action is not reported back to it. Nothing is stored.
  - Any echo with an `aid` that is in the outbox removes that entry, whether the echo is applied, ignored as a duplicate, or is a resend (review fix 1).
  - `n <= lastNo`: a repeated echo. Do not apply it and do not report it. If its `aid` is in the outbox, clear that entry.
  - `n == lastNo + 1`: append to `log`, and fire `onPeerAction` once, whoever sent it. This includes this guest's own live echo, and an action resent from the outbox and applied for the first time (Q2 ruling, R23.4).
  - `n > lastNo + 1`: a gap. If no `history-request` is open, send one with `fromN = lastNo` and set `historyOpen`. Drop this echo, because the reply includes it.
  - No `n` (old host): apply as today, fire `onPeerAction`, and set `numbered = false`. `complete` is then false for good (Q4, confirmed).
- Short drop: the `hello` payload after a reconnect gets `{ displayName, history: true, lastN }`. The host sends the entries after `lastN` as `history` parts after the welcome. Parts from other players fire `onPeerAction` in order, skipping numbers at or below `lastNo`. This guest's own entries in a history part are appended to `log` and not reported.
- Reload or first join: `hello` has `history: true` and no `lastN`. The host sends the whole list. The guest collects the parts and, once the last part arrives, fires `onActionHistory({ actions, complete })`. It does not fire `onPeerAction` for history. On a first join with an empty list, it fires nothing (review fix 6).
- Mode: a history answer is `missed` when this guest asked for it with a gap request or with a `hello` that carried `lastN`. Otherwise it is `full` (reload or first join). A guest sends `lastN` only when it was seated earlier in this process, so a reloaded guest sends none. A `missed` answer fires `onPeerAction` for other players' entries. A `full` answer fires `onActionHistory` once, and only when the list is not empty.
- Send limit (task 15b): `ACTION_LOG_LIMITS.sendBytes` (32 KiB) is the one limit on an action's JSON, from `sendAction` to the host, the echo and every resend. `sendAction` copies the action (JSON round trip) and checks it before anything else. It throws `illegal-action` when the JSON fails, and `oversized-message` above the limit. The host checks the same limit on actions from guests, before it applies them.
- Resend of an unstored action (task 15b): the host replies with `{ n, aid }` and no action, so the guest clears its outbox entry (the entry is a repeat, so the action is not needed).
- Outbox push before send: an action is pushed to the outbox before it is sent. Over a synchronous transport the echo can come back inside `send()`, and it must find the entry. If the send throws, the entry is removed and the error is rethrown, so the app does not retry into a duplicate.
- Flush: after a reconnect welcome, the guest resends the whole outbox in order, with the same `aid` and payload.
- Last part: the host's `last` field sets `lastNo`, even if some numbers were never stored (review fix 4). `historyOpen` is cleared. `complete` is false if the host's batch says so.
- Reset: when a part has `reset: true`, the guest replaces `log` and `lastNo` with the host's list and fires `onActionHistory` (review fix 3). The host sends `reset` when the guest's `lastN` or `fromN` is above the host's `lastNo`.
- Outbox: when the host is numbered, the guest keeps the unechoed actions, in order, up to `maxOutbox` (100, Q5). After a reconnect welcome, and after a reset, it resends the entries that are still in the outbox, in order, with their `aid`. After a reset, an entry whose `aid` appears in the host's list is removed. The rest are resent. Entries leave when their echo arrives.
- `sendAction(action, opts)` on a guest:
  - Numbered host, status `connected` or `paused`: send now, and keep the entry in the outbox.
  - Numbered host, status `reconnecting`: put the entry in the outbox, and send it after the return (review fix 5). A transient action is dropped silently.
  - Otherwise (old host, chess, or another status): throw as today. A full outbox throws `protocol` with "Too many unconfirmed actions".
- `getActions()` returns a copy of `log`.

### 16.5 Messages
- `P2pMessageType` gains `history-request` (guest to host: `{ fromN }`) and `history` (host to guest: `{ actions, last, complete, done, reset? }`). `done` is true on the last part of one answer. An answer with nothing to send is one part with an empty `actions` list and `done: true`.
- Host answer rule: the host sends an answer only when it has entries after `fromN`, or its last number is above `fromN` (so the guest can move its last number on, as in 16.4). Otherwise it sends nothing. This keeps a first join on an empty list silent.
- `hello` carries `history: true` from any numbered guest. `parseHelloPayload` keeps `history` (boolean) and `lastN` (a safe integer of at least 0). A malformed `lastN` is dropped, not refused.
- Invite: `parseInvite` keeps `features` (an array of short strings). Without it, a guest of a generic host would not know the host numbers its echoes.
- Parsers: `fromN` is a safe integer of at least 0. A `history` part is checked with `ActionLog.validate`, against the running count and total. A failure discards `historyBuf` and any reset, fires `onError` with kind `protocol`, and changes nothing else. `last` must be a safe integer at least as high as the last `n` in the part.
- The host sends history only to guests whose `hello` had `history: true`. It answers `history-request` with the entries after `fromN`. If `fromN` is above `lastNo`, it sends `reset`, as in 16.4.
- Old guests never receive `history`. Their echoes and welcome stay as today.

### 16.6 Restart (review fix 2 and fix 3)
- `exportHostState()` saves `seat` and `aid` with every entry, so `seenAids` can be rebuilt on resume. Entries from `getActions()` do not show them.
- On resume, `validate` checks the list. Then `seenAids` is rebuilt from the entries, at most `aidWindow` per seat. An entry that was never stored cannot be rebuilt, so its resend can be applied once more. The list is complete false in that case, which the app already sees.
- The resumed host's `lastNo` is `lastActionNo`. Its next number is `lastActionNo + 1`. A resumed host fires `onActionHistory` once on construction.
- A guest that is ahead of the host gets `reset` (16.4). The host's list wins.

### 16.7 Limits and parts
- The host splits a list into parts of at most 32 KiB of JSON. The guest rejects a batch that would pass 2,000 entries or 512 KB.
- A stored action above 16 KiB is not stored. It still takes a number, and `complete` becomes false.
- Echo of an entry the host did not store: the echo carries `stored: false`. A guest reports the action, moves its last number on, marks its list incomplete and does not keep the entry. An old guest ignores the field.
- A history answer is limited across its parts: at most 2,000 entries and 512 KB of action JSON. The guest counts both, because one message over 64 KiB never arrives.
- Past the limit, the host keeps numbering and echoing. A guest that returns gets one `history` answer, and `last` moves its `lastNo` on (16.4). It does not loop.

### 16.8 Old peers
- Old guest, new generic host: the host stores the old guest's entries, with `aid` null and no dedupe. The old guest gets echoes with `n`, which it ignores.
- New guest, old host: no `features` on the invite, so no outbox, no `history-request` and no `aid`. The guest fires `onPeerAction` as today. Its `complete` is false (Q4).
- Once an old guest holds a seat, `complete` is false for good, on every device (Q4).

### 16.9 Nothing runs until asked (R23.1)
- Module import creates no timers and no signalling. Creating a host or a guest is the only start. A test with fake timers and a counting adapter checks this.

### 16.10 Fixes in `session-core.ts` (R23.11)
- Replace the two garbled dashes with plain ASCII. Correct the stale "v1 cards" comment.
