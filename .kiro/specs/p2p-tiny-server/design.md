# Design: P2P tiny server (`src/p2p`)

Extends the existing files. One small new file, `seats.ts`, holds the seat table so it can be unit-tested without WebRTC. Requirement IDs (R1.1 …) refer to `requirements.md`.

## 1. Files and changes

| File | Change |
|------|--------|
| `types.ts` | New options and events from the shared interface. New types `P2pHostState`, `P2pMoveSquares`, `P2pMoveDetail`. `P2pStatus` gains `"reconnecting"`. `P2pInvite.v?`. |
| `errors.ts` | `P2pErrorKind` gains `"host-unavailable"`, `"version-mismatch"`. |
| `signalling.ts` | `P2pSignalKind` gains `"join-queued"`. |
| `messages.ts` | New message type `move-reject`. Payload parsers (section 7). `SeqTracker.reset(peerId)` and `SeqTracker.clear()`. |
| `chess-sync.ts` | `applyMove(san \| squares)` returns `{ san, from, to, promotion?, ply }`. The engine keeps `squares`. `snapshot()` and `loadState()` handle `squares`. |
| `seats.ts` (new) | `SeatTable`: seat states, link states, reservation, queue, hold. Pure logic, no timers, no I/O. The session owns the timers. |
| `transport.ts` | `P2pTransportState` gains `"disconnected"`. Attempt IDs, request IDs, per-attempt ICE queue, `getIceServers`, `iceTransportPolicy`, 30 s `disconnected` grace, `failed` is a drop at once, offer resend at most every 3 s, connect loops stop when closed, one memory pipe per attempt. |
| `session.ts` | Seat flow, `hostStatus()`, timers, reconnect and link replacement, host export/resume, `checkConnection`, move echo and rejection, validation, legacy peers. |
| `index.ts` | Export the new types. `SeatTable` stays internal. |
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
```

`seats` is an array so group games fit. For a duel it has 0 or 1 entry; that entry is the seat owner. `exportHostState()` contains the ticket and the rejoin tokens. The JSDoc will tell the app to store it like a credential. The library never logs it (R6.2).

Options: `CreateP2pHostOptions` gains `sessionId?`, `resume?`, `getIceServers?`, `iceTransportPolicy?`. `JoinP2pSessionOptions` gains `rejoinToken?`, `getIceServers?`, `iceTransportPolicy?`. Events gain `onMoveRejected?`, `onRejoinToken?`, and `onPeerMove(move, fromPeerId, detail?)`. `P2pChessSyncState` gains `squares?`.

`CreateTransportOptions` gains `getIceServers?`, `iceTransportPolicy?`, `legacyIds?` (section 11). Transport methods take an options object: `connectAsHost(remote, { attemptId, requestId? })`, `armGuest(remote, { requestId? })`.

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
- `admit(guestId, now)` runs synchronously and returns `reserved`, `queued`, `ignored` or `full`. Everything is decided before any `await`, so two guests arriving together cannot both get the seat.
  - `ignored`: the guest is already reserved or queued, or already holds a `taken` seat (R1.7, R11.5).
  - Open seat exists: reserve it. Else if any seat is `reserved` and the queue has fewer than 5: queue. Else `full`. A `taken` seat, held or not, is never available (R4.3).
- `release(seat)`: seat becomes `open`, and the caller pops the queue FIFO (R1.4).
- `take(seat, …)`: seat becomes `taken`. **R1.5:** the queue is drained with `session-full` only if no seat is `open` or `reserved`. Otherwise it stays queued.
- `setLink(seat, state)`, `findByToken(token)` (constant-time compare, R4.5).
- Queue entries hold `{ guestId, displayName }`. `ready: true` probes are filtered before `admit`.

### 3.1 One status function

All host status changes go through `refreshStatus()`, which calls `hostStatus()` and `setStatus()` only if the value changed. No other code sets the host status.

```
hostStatus():
  if closed                                  -> "closed"
  if any taken seat with link "up"           -> "connected"
  if any taken seat with link degraded/held  -> "reconnecting"
  if any seat reserved                       -> "connecting"
  if matchEnded (duel only)                  -> "paused"
  else                                       -> "waiting"
```

`matchEnded` is set when a duel's seat is lost to hold expiry or `bye`, and cleared when a new guest is reserved. Because rule 2 comes first, in a group game a guest that drops, leaves or expires does not change the status while another guest's link is up (R1.10). `refreshStatus()` runs after every seat or link change, and after a reservation starts, ends or fails. `sendAction` and `sendMove` require status `connected` or `paused`, as today. `sendAction` relays to each link inside its own `try/catch`, so a dead link does not stop the others. `onPeerLeft` is fired only when `mode === "duel"` (plus the existing `close()` call).

The guest has no seat table. Its status is set by its own link: `connecting` → `connected` → `reconnecting` → `connected`, or `error` / `paused` / `closed`.

## 4. Join flow (host)

`handleJoinRequest(msg)`:

1. Parse the body with `parseJoinRequestBody` (type, length, shape), including `requestId` and `v`. Invalid body: `join-reject invite-rejected`. Ignore `ready` probes.
2. If the `requestId` already produced a link or is in progress, ignore (R11.4). (Legacy requests have no `requestId`; they skip this check.)
3. Ticket check. Missing or different from `activeTicket`: `invite-rejected`. Expired: `invite-expired`. Group game started: `game-started`.
4. **Version check (chess only).** `v !== 2` → `join-reject version-mismatch`. This is before `admit`, so it never reserves or queues (R7.3). Cards skip the check and mark the guest `legacy` when `v` is missing (R7.4, R7.5).
5. `admit()`:
   - `ignored`: do nothing (no reply, R1.7, R11.5).
   - `full`: `join-reject session-full`.
   - `queued`: send `join-queued` once (R2.4).
   - `reserved`: `startReservation(seat, guestId)`.

Every `join-ok`, `join-queued` and `join-reject` includes the guest's `requestId` when it sent one (R11.1).

`activeTicket` is **not cleared** after a join (fixes bug 3). It stays until `createInvite()` replaces it. When no seat can take the guest, a matching ticket gets `session-full` through `admit` (R1.6). An expired invite still answers `invite-expired`.

`startReservation(seat, guestId)`:

1. `matchEnded = false`. Send `join-ok`. Create a transport and an `attemptId`. Start the 20 s reservation timer. `refreshStatus()` (gives `connecting` if nothing else is up).
2. `await transport.connectAsHost(guestId, { attemptId, requestId })`.
3. Success: `take()`. Mint the token with `crypto.getRandomValues` (16 bytes, hex) unless the guest is legacy. Send `welcome` with `{ players, seat, state, rejoinToken, v: 2, gameStarted }`. Clear the timer, remember the `requestId` as having produced a link, fire `onPlayerJoined`, `refreshStatus()`, apply R1.5.
4. Failure or timeout: close the transport, `release(seat)`, send `join-reject direct-connect-failed` to that guest, `refreshStatus()` (no `error` on the host). Then `admit` the next queued guest and call `startReservation` for them.

A `reservationId` counter makes late results from a cancelled reservation harmless.

## 5. Guest flow and timers

- At construction the guest makes one `requestId` and arms a transport with it. It checks `invite.v`. Missing for chess: fail with `version-mismatch`. It sends `join-request` with `{ ticket, displayName, fingerprint, v: 2, requestId }`.
- **Wait timer.** `t0` is the time of the first `join-request`. The deadline is `t0 + 45 s`. On the first `join-queued` from `invite.hostPeerId` with the current `requestId`, the deadline becomes `t0 + 60 s`. A flag `queuedSeen` makes later `join-queued` messages do nothing (R2.3). A `join-ok` or `join-reject` clears the timer. On expiry: `fail(host-unavailable)`.
- All reply handlers check `msg.fromPeerId === invite.hostPeerId` and `msg.sessionId`, and ignore a reply whose `requestId` is not the current one (R11.2). A legacy host (section 11) sends none; replies without `requestId` are then accepted from `hostPeerId` only.
- `join-reject` handling: map `reason` to a `P2pErrorKind` (`session-full`, `game-started`, `invite-expired`, `version-mismatch`, `host-unavailable`, `direct-connect-failed`, default `invite-rejected`). One helper `fail(err)` does, in this order (bug 1, R2.1, R2.5):
  1. Set a `failed` flag, so the transport state handler and the timers ignore anything that follows.
  2. `setStatus("error")`.
  3. Clear the wait timer and the reconnect interval and timer, and call `close()` on the armed guest transport (this closes its `RTCPeerConnection` and data channel) and set `guestTransport = null`.
  4. `onError(err)` last, so the specific reason is the final event.

  Every guest failure path calls `fail()`: `join-reject`, the 45 s and 60 s timeouts, `version-mismatch` from the invite, an expired invite, a failed `connectAsGuest`, and the 120 s reconnect limit. Closing the transport in step 3 emits `closed`, which the `failed` flag swallows, so it fires no `onPeerLeft` and no second status.
- `rejoinToken` option: skip `join-request` and start a reconnect episode at once (section 8.6).

## 6. Moves (R3)

- `ChessSyncEngine.applyMove(input)`: a string goes through the SAN path. An object is checked first (`from`/`to` match `/^[a-h][1-8]$/`, `promotion` one of `q r b n`), then passed to chess.js as `{ from, to, promotion }`. Both return `{ san, from, to, promotion?, ply }`, where `ply` is the new length of the move list. Failure throws `P2pError("illegal-move")`.
- `sendMove(move)`:
  - Guest: sends `move` with `{ san }` or `{ from, to, promotion? }`. It does not apply the move locally.
  - Host: calls `hostApplyAndRelayMove`. On failure it calls `onMoveRejected(reason, snapshot)` and then throws the `P2pError`, as it does today.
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
| `offer` / `answer` body | `attemptId` positive safe integer (absent allowed only for legacy peers); `requestId` as above; `sdp` string ≤ 32 KB. |
| `ice` body | `attemptId`; `candidate` object whose JSON is ≤ 4 KB. |
| `move` payload | Exactly one of `san` (string ≤ 16) or `{from,to,promotion?}`. |
| `welcome` / `sync-state` | `players` array ≤ 6 of `{peerId,displayName}` strings; `moves` array ≤ 1000 SAN strings; `fen` string ≤ 100; `squares` optional. `rejoinToken` 32 hex chars. |
| `move-reject` | `reason` string ≤ 200, `state` as `sync-state`. |
| Resume state | Same checks on `P2pHostState`. A bad state throws `P2pError("protocol")` from `createP2pHost`. |

Tickets and tokens never appear in error messages or logs. The library has no logger. It only passes `Error` objects with fixed messages to `onError`.

## 8. Reconnect (R4)

### 8.1 Attempt IDs and request IDs

`attemptId` is a number the host issues per `connectAsHost`: `max(lastAttempt + 1, Date.now())`. It is monotonic across a host restart. It is in the body of `offer`, `answer` and `ice`. The `offer` also carries the guest's `requestId`.

- Host transport: ignores `answer`/`ice` whose `attemptId` is not its own.
- Guest transport (armed with a `requestId`):
  - An `offer` whose `requestId` differs from the armed one is ignored. This is what stops a replayed old offer from a previous page load: a freshly reloaded guest has no attempt memory, but it does have a new `requestId`.
  - While the transport is `connected` it ignores every `offer` (R11.5).
  - An `offer` with a **higher** `attemptId` replaces the peer connection (new `RTCPeerConnection`, ICE queue cleared) and becomes current. The same `attemptId` is a repeat from the host's resend loop: resend the stored answer, do not call `setRemoteDescription` again. A **lower** id is ignored.
  - `ice` with a lower id is dropped, the current id is applied or queued, a higher id is held in a bounded buffer (64) until that offer arrives.
- Legacy peers (section 11) are the only ones exempt from the ID checks (R7.5).

### 8.2 ICE queue

Per attempt: `pendingIce` is filled until `setRemoteDescription` resolves, then flushed in order. It is cleared when the attempt changes (R4.9). The existing `signalChain` keeps SDP and ICE handling serial. `signalChain` and the offer loop are uncommitted local code, as noted in `requirements.md` section 0.

### 8.3 Offer resend

`connectAsHost` sends the offer at once, then at most once every 3 s until connected, failed, closed or the 30 s limit (R4.12). It replaces the current 400 ms cycle. On the memory transport the same 3 s limit applies to the offer and to the `join-request {ready:true}` probe. A host that receives a probe re-sends the offer at most once per 3 s. The guest arms its transport before it sends the `join-request`, so the first offer is not missed, and the one-shot-offer test still passes.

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

### 8.5 Reconnect on the host (R4.5, R11)

`handleReconnect(msg)`:

1. Parse the body (`token`, `requestId`). Invalid: ignore.
2. If `requestId` already produced a link, or an attempt for it is in progress: ignore (R11.4).
3. `findByToken(token)`. No match: send `join-reject` (echoing `requestId`) and **change nothing** (R4.6).
4. Match: **whatever the link state** (`up`, `degraded` or `held`), start a new attempt: new transport, new `attemptId`, `connectAsHost(msg.fromPeerId, { attemptId, requestId })`, 15 s limit. The old link stays in place and keeps working. **No `join-reject` is ever sent for a valid token.** If the attempt fails, nothing changes: the hold timer, if any, keeps running.

When the new transport opens, `swapLink(seat, newTransport, newPeerId)` runs synchronously:

1. Close the old transport. Its handlers check `links.get(id)?.transport === transport` and ignore it from now on, so a late message cannot reach the session.
2. `seqIn.reset(oldPeerId)` and `seqIn.reset(newPeerId)` (R4.7).
3. Rebind the seat's `guestId` to `newPeerId`, re-key `links`, and replace the entry in `players`, all in this one step (R4.13).
4. Set the link to `up`, clear the hold timer, remember the `requestId` as having produced a link.
5. Send `welcome` with the full move list and squares, then `refreshStatus()`. No `onPlayerJoined`, no `onPlayerLeft`.

A peer-ID change before step 3 never happens: nothing reads the new ID until the link is open.

The memory transport keeps one pipe per attempt (the key includes `attemptId`), so closing the old transport cannot close the new pipe. This is a test-transport change only.

### 8.6 Reconnect on the guest

A reconnect **episode** starts on a drop of an up link, on `checkConnection` finding no reply, or at construction with `rejoinToken`. It has one `requestId`, one armed transport, one 3 s interval and one 120 s timer (R4.16).

- Every 3 s, and once immediately: send `reconnect { token, requestId }`. All retries use the episode's `requestId` (R4.4, R11.3).
- Failed or closed events from the episode's own transport do not start a new episode. Only an up link going down does.
- When the episode's transport opens: `seqIn.clear()` (the **whole** tracker, R4.7), make it the current guest transport, close the old one, stop the interval and the 120 s timer. Status stays `reconnecting` until the `welcome` arrives. The guest sends nothing but `pong` until then, so the host has swapped before any guest message arrives.
- `welcome` after a reconnect loads the full state (`loadState` with squares), sets status `connected`, and fires `onSync` (R4.14). `onRejoinToken` fires only if the token changed.
- After 120 s: `fail(host-unavailable)`.
- `bye` from the host: status `paused`, `onPeerLeft`, then `onError(host-left)`, no retries.
- **Ping timer.** One `pingTimer` per session. `startPingLoop()` returns at once if it already exists, so a reconnect never starts a second one (R4.15). The guest counts missed pongs and treats 3 as a drop.

### 8.7 Drop and expiry on the host

- Hold timer expiry: `release(seat)`, remove the player, fire `onPlayerLeft`. In a duel set `matchEnded`, fire `onPeerLeft` once, then `refreshStatus()` gives `paused` (R4.10, AC-c). In a group, fire only `onPlayerLeft`, and the status follows `hostStatus()` (R1.10). After that `createInvite()` works and a new guest receives the current position through `welcome`.
- During the hold the guest stays in `players`, so `createInvite()` throws `session-full` (AC-b).
- `bye` from a guest: no hold. Release at once and do the same steps as expiry (R4.11).
- Legacy peers: no hold. A drop releases the seat at once and fires `onPlayerLeft` (and in a duel `onPeerLeft`), as today.

## 9. Host restart (R5)

- `exportHostState()`: the host returns `P2pHostState`, copied. A guest returns `null`.
- `createP2pHost({ resume })`: validate (section 7). `sessionId` and `peerId` come from `resume`. If `opts.sessionId` or `opts.peerId` is also set and differs, throw `P2pError("protocol")`. If `packId`, `game` or the effective `maxPlayers` differ from the options, throw `P2pError("protocol")`. Replay `moves` with `loadState`, restore `gameStarted`, `activeTicket` and `ticketExpires`. Each saved seat becomes `taken` with link `held`, hold 120 s from now. With no saved seat the status is `waiting`. Otherwise `refreshStatus()` gives `reconnecting`.
- `sessionId` option: used instead of `randomId("sess")`. Non-empty string, at most 128 chars.
- `checkConnection()`: pings every up link now (host) or the host link (guest). A 5 s timer starts. Any pong or inbound message since the ping cancels it. At expiry the link is treated as a drop (8.4). Calling it while `reconnecting` does nothing.
- After a restart the host's `SeqIssuer` starts at 1. The guest clears its whole tracker on the new link (8.6), so its own echoed moves are not dropped (R4.7, R17).

## 10. Timers

All timers use `setTimeout`/`setInterval` and `Date.now()`, so Vitest fake timers drive them. All are cleared in `teardown()`.

| Timer | Where | Value |
|-------|-------|-------|
| Seat reservation | host, per seat | 20 s |
| Guest wait for answer | guest | 45 s, 60 s from the first request after `join-queued` |
| Ping | both, one timer each | 15 s, 3 misses = drop |
| `disconnected` grace | transport | 30 s |
| Hold | host, per seat | 120 s |
| Offer resend | host transport | first at once, then at most every 3 s |
| Reconnect retry | guest | 3 s |
| Guest reconnect limit | guest | 120 s |
| Reconnect connect attempt | host | 15 s |
| `checkConnection` reply | both | 5 s |

The memory transport's connect loop changes from 40 × 25 ms to "until connected, closed, or 30 s". The 20 s reservation timer, not the transport, decides the timeout. The loop also exits when closed.

## 11. Old card peers (R7.5, R7.6, R12)

- Host: a cards `join-request` without `v` marks that seat `legacy`. For that guest only, the host's transport is created with `legacyIds: true`: `answer` and `ice` without `attemptId` are accepted. The host still sends `attemptId` in its `offer`; old guests ignore unknown fields. Replies carry no `requestId` because none was sent. The seat has no token and no hold.
- Guest: toward a cards host whose invite has no `v`, the transport is armed with `legacyIds: true`. Offers without `attemptId` or `requestId` are accepted from `hostPeerId` only, and replies without `requestId` are accepted from `hostPeerId` only.
- The legacy exemption is by peer, never global. A chess peer or a `v: 2` cards peer that omits an ID is ignored.
- Legacy test harness: a signalling wrapper strips `v`, `requestId` and `attemptId` from the guest's outgoing and incoming bodies, and the guest is given an invite without `v`. This behaves like a v1 guest.

## 12. Test plan

Test files: `test/p2p/seats.test.ts` (pure), `test/p2p/transport.test.ts` (fake `RTCPeerConnection` assigned to `globalThis`, fake timers), `test/p2p/session.test.ts` (memory transport, fake timers where timing matters), `test/p2p/legacy.test.ts` (v1-style cards), plus `chess-sync.test.ts` and `messages.test.ts` extended. Existing tests stay, except where noted in `requirements.md` section 0. Each test below is written first and must fail on the current code before the change is made.

### 12.1 Items 1 to 7 from the review, and the extra items

| Item | Failing-first test |
|------|--------------------|
| 1a. Live-link reconnect | Guest A is connected and the host has not noticed any drop. A new guest instance with A's token and a new `requestId` sends `reconnect`. The host never sends `join-reject` to it. The old link keeps working until the new one opens. After it opens: one link, welcome with all moves, the old transport is closed. A further move from the new link works. Today `reconnect` is ignored. |
| 1b. `disconnected` status | Fake pc goes `disconnected` while connected. Status becomes `reconnecting` at once on host and guest. The pc returns to `connected` within 30 s: status back to `connected`, no hold. The pc stays `disconnected` 30 s: link `closed`, 120 s hold starts. Today the transport treats it as closed immediately. |
| 2a. Request ID echo | `join-ok`, `join-queued` and `join-reject` carry the guest's `requestId`. Reply with another `requestId` is ignored: no status change, no `onError`, 45 s timer unchanged. |
| 2b. Replay | Host ignores a `requestId` that already produced a link (a replayed `join-request` and a replayed `reconnect`). Repeats of an in-progress `requestId` start no second attempt. All retries in one reconnect carry one `requestId`; a second drop makes a new one. |
| 2c. Offers | A connected guest ignores an `offer`. An `offer` with another `requestId` is ignored by a freshly reloaded guest. A replayed `join-request` from the seated guest gets no `session-full` and no other reply. |
| 3. Seq reset | 10 moves, `exportHostState()`, close the host, `createP2pHost({ resume })`. The guest reconnects. Play 4 more moves, both sides. Moves and FEN match on both sides, and the guest's own echoed moves are not dropped. Today these are dropped because the guest tracker keeps the old counter. |
| 4. Legacy cards | A v1-style cards guest (no `v`, no IDs) connects, sends and receives `sendAction`, and a drop frees its seat. A chess guest without IDs is refused. A `v: 2` cards guest that omits `attemptId` is ignored. A new cards guest connects to an invite without `v`. |
| 5. Group status | Host + 3 guests connected. One guest drops: host status stays `connected`, `sendAction` reaches the other two, `onPeerLeft` is not fired. The same when one guest sends `bye` and when one hold expires. When the last guest is lost the status follows `hostStatus()`. A duel still fires `onPeerLeft` once. |
| 6. Queue | Group, 2 seats open, 3 guests arrive. The first two reserve, the third queues. When the first connects, the third stays queued while the second seat is still reserved. If the second connects and nothing is open or reserved, the third gets `session-full`. A seat freed later admits the queued guest. |
| 7. Host state | `exportHostState()` includes `packId`, `game`, `maxPlayers`, `gameStarted`. `resume` with a different `packId`, `game` or `maxPlayers` throws `P2pError("protocol")`. `gameStarted` survives a restart in a group game (a late join gets `game-started`). |
| E1. Rebind | A guest returns with a different peer ID. `players` and the seat owner keep the old ID until the new link opens, then switch together. If the attempt fails, nothing changes. |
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

## 13. Risks

- **Fake timers and the memory transport.** Both use `setTimeout`. Tests advance with `vi.advanceTimersByTimeAsync`. I will confirm this with the first test before writing the rest.
- **3 s offer resend and existing tests.** The memory transport used to resend every 25 ms. The guest arms before it sends the `join-request`, so the first offer is received. The one-shot-offer test checks this.
- **Offer `requestId`.** Your list echoes `requestId` in `join-ok`, `join-queued` and `join-reject`. I also put it in the `offer`, because a freshly reloaded guest has no attempt memory and a replayed offer from the previous page load would otherwise be accepted. This is an additive field. Please confirm.
- **Legacy peers** accept ID-less messages by design. The exemption is per peer and limited to cards.
- **An old `join-request` from a reloaded guest without a token** (for example, a guest app that lost its token) gets no reply from the host while it still holds the seat, so it fails with `host-unavailable` after 45 s. That follows from R11.5.
