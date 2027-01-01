# Review of the generic session plan (tasks 12 to 22)

Apply this to requirements.md, design.md and tasks.md before writing code.

## Answers

- **Q1, Q2, Q3.** Online chess detection belongs to the app repo, which already has it
  in its own spec. Remove R24, design section 17, and tasks 20 and 21 from this repo.
  Do not add `expectGame`. This library stays free of app rules. Keep the correction in
  design section 11, without its references to R24 and section 17.
- **Q4.** Yes. Once an old guest takes a seat, `complete` is false for good.
- **Q5.** The cap of 100 is approved. What happens while reconnecting changes: see 5.

## Must fix

1. **The outbox can fill up forever.** The host applies an action, but the link drops
   before the echo arrives. History entries carry no `aid`, and the host ignores the
   resend without replying, so the guest never clears it.
   Fix: for a repeated `aid`, the host sends the original echo (same `n` and `aid`) to
   that guest only. The guest clears the outbox entry for every echo with its `aid`,
   including one it ignores as a duplicate.
2. **Host restart can apply an action twice.** `seenAids` is lost on restart.
   Fix: save the `aid` and the seat with each entry in `exportHostState()`, and rebuild
   `seenAids` on resume. Entries returned by `getActions()` need not show them.
3. **The guest can be ahead of a restarted host.** The guest has number 10, but the host's
   last save stopped at 9. The plan sends nothing, so the guest then ignores the host's
   next action, also number 10, as a duplicate.
   Fix: if `lastN` or `fromN` is above the host's last number, the host sends the whole
   list marked `reset: true`. The guest replaces its list and last number, and fires
   `onActionHistory`. The host's list wins.
4. **Endless history requests after a limit.** An entry that was not stored can never be
   sent, so the guest keeps seeing the same gap.
   Fix: after the last part, the guest sets its last number to `last`, even if entries
   are missing, and `complete` becomes false. Allow only one open `history-request`.
5. **Actions made during a short drop are lost.** The game has already applied the move on
   screen when `sendAction` throws `not-connected`, so the devices drift apart.
   Fix, for generic sessions while status is `reconnecting`:
   - Guest of a numbered host: put the action in the outbox and send it after the return.
   - Host: number, store and apply it. Returning guests receive it as history.
   - Transient actions are dropped silently.
   - Every other status, chess, and a guest of an old host still throw as today.
6. **No empty history event.** On a first join with an empty list, do not fire
   `onActionHistory`.

If one of these fixes conflicts with an existing test, stop and say which one. Do not
change the test.

## Tests to add

- Host applies an action, and the link drops before the echo: applied once, and the
  outbox is empty after the return.
- The same, with a host restart in between.
- Host resumes from a save one action older than the guest's list: both end with the same
  list, and the next action arrives.
- A guest drops and returns after the 2,000 limit: one request, no loop, play continues.
- Guest and host both act during a drop: after the return, both lists match.

## Order and stops

Do tasks 12 to 15, then stop for review. Then 16 to 19 and 22, then stop again.
The owner commits after each task. No merge and no npm publish.
