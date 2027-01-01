# Change request: P2P sessions for any game

The owner wants one generic library. Single player never uses P2P. As soon as a
player invites or challenges someone, P2P starts, whatever the game is.

Today chess gets history and restore, and every other game only gets relaying
with no memory. If a non-chess player drops, missed actions are lost. Fix that
here. Add this to requirements.md, design.md and tasks.md, then stop for approval.

## Rules

1. **Nothing runs until asked.** Importing the library, or opening a game, starts
   no session, timer, signalling or WebRTC. Only `createP2pHost` and
   `joinP2pSession` do. Add a test.
2. **Generic is the default.** `game` becomes optional in `createP2pHost`. Without
   it, the session is generic. `"chess"` adds move checking on top. On the wire and
   in invites, generic keeps the existing value `"cards"`, so released apps still
   work. Document that `"cards"` means "any game without built-in rules".
   Add no game-specific code.
3. **The host keeps an ordered list of actions** for generic games. Each entry has a
   number, the sender's peer ID and the action. The host's echo carries the number.
   A guest that sees a gap asks for a sync.
4. **Short drop, page still open.** After reconnecting, a guest receives only the
   actions it missed, in order, through `onPeerAction`, with no duplicates.
5. **Actions in flight.** A guest gives each action an ID and resends the ones the
   host has not echoed after a reconnect. The host ignores an ID it already has for
   that seat. An action is applied exactly once.
6. **Reload or host restart.** A rejoining guest and a resumed host receive the
   whole list through a new event, for example
   `onActionHistory({ actions, complete })`. Add `getActions()`.
   `exportHostState()` includes the list as an optional field. State saved by the
   current version, without that field, must still load.
7. **Temporary actions.** `sendAction(action, { transient: true })` is relayed but
   not numbered, stored or resent. Apps use it for heartbeats and buzzes.
8. **Limits.** At most 2,000 actions and 512 KB in total. Past that, play continues
   but `complete` is false. Send long histories in parts below the existing 64 KiB
   message limit. Validate everything from a peer or from storage as untrusted.
9. **Old guests.** They cannot mark heartbeats as temporary. A generic session with
   an old guest works exactly as it does today, and reports `complete: false`.
10. **Keep unchanged:** chess behaviour, who receives which echo today, and all
    existing tests.

Also fix the two garbled comments in `src/p2p/session-core.ts` (about lines 98 and
2028), where a dash was saved with the wrong encoding.

## Tests

- Generic duel and 4-seat group: one guest drops, others act, it returns, and every
  device has the same list in the same order.
- Drop while a guest's action is in flight: applied exactly once.
- Guest reload, host restart, and both together: full list restored.
- Heartbeats never appear in the list.
- Limits reached: play continues and `complete` is false.
- History larger than 64 KiB arrives whole.
- Forged, oversized or out-of-order history is refused.
- Old host with new guest, and new host with old guest, still play.
- Chess tests pass unchanged.

One commit per task, made by the owner. No merge and no npm publish.
