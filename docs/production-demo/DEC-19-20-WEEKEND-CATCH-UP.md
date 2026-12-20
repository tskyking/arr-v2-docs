# ARR December 19–20, 2026 synthetic shift catch-up

This one-time exception runs in the existing hosted ARR API scheduler, independently of the recurring calendar. It is off by default. There is no HTTP route, database seed, historical sweep, or Daily FGI write. No real employee or measured production data is in scope.

## Approval and timing

Use only the normal system clock; injected clocks are for disposable tests only. The independent approval requires `scope: "approved_fictional_arr_weekend_2026_12_19_20"`, the stable ARR Supervisor `managerId`, an explicit UTC ISO `deadline`, the exact database pin, and four targets identified by `workDate` and `shift`:

| Pacific work date | Shift | Pacific effective interval | UTC effective interval |
|---|---|---|---|
| Sat Dec 19 | Day | Dec 19 05:00–15:30 PST | Dec 19 13:00–23:30Z |
| Sat Dec 19 | Swing | Dec 19 15:00–Dec 20 02:00 PST | Dec 19 23:00–Dec 20 10:00Z |
| Sun Dec 20 | Day | Dec 20 05:00–15:30 PST | Dec 20 13:00–23:30Z |
| Sun Dec 20 | Swing | Dec 20 15:00–Dec 21 02:00 PST | Dec 20 23:00–Dec 21 10:00Z |

Each target pins its complete fictional roster (`operatorId`, `productId`) and catalog (`productId`, `productRevision`, `initialStage`, per-stage `rates`). Day and Swing must have disjoint crews on the same work date: ARR permits only one shift per associate per work date and the windows overlap. Matching usernames alone are not approval; the operation checks the Supervisor's stored key and body ID, each allowlisted operator's account and current assignment, and catalog revisions under the workspace transaction. The first successful apply pins the entire approval and resolved teams for subsequent calls. Do not supply fixture pins to a hosted process.

The earliest permitted execution is December 20 at 10:24 a.m. PST (`18:24Z`). The approval must expire no later than December 21 at 2:15 a.m. PST (`10:15Z`). At the first permitted time, both Saturday shifts close and Sunday Day remains in progress; Sunday Swing waits. A tick during Sunday Swing's normal five-minute opening window opens it normally. A first Swing tick after that window can replay only elapsed synthetic events and must pass the new-opening guard before 2:00 a.m. PST Monday. After cutoff no new Swing is permitted; the optional 15-minute grace is for an already owned close, using the 2:00 a.m. effective time. If no runner ticks later, pending rotations, training, and closeout have **not** been scheduled or saved. Deadline and new Swing cutoff are checked again before writes and before committing.

## Private runtime configuration

1. Independently verify the exact API component, deployed code revision, database coordinates and synthetic-only data. Leave the existing `DATABASE_URL` and TLS binding in place; use the scheduler-only CA binding if required. Do not put credentials, approval pins or the JSON in chat, Git, public assets, or shell history. The checked-in App Platform spec is a default-off draft, not a replacement for the deployed spec.
2. Preserve the existing recurring mode, activation, manager, roster and rate pins; `scheduleDays: "seven-day"` belongs only in `ARR_PRODUCTION_DEMO_APPROVAL`. For the separate exception set `ARR_PRODUCTION_DEMO_DATASET=approved_fictional_arr`, `ARR_PRODUCTION_DEMO_WEEKEND_MODE=preview`, and the service runtime `SECRET` `ARR_PRODUCTION_DEMO_WEEKEND_APPROVAL` to JSON of this shape (notation, not deployable values):

   ```text
   {
     database: { host, port, name },
     scope: "approved_fictional_arr_weekend_2026_12_19_20",
     managerId,
     deadline: "YYYY-MM-DDTHH:mm:ss.sssZ",
     targets: [{ workDate, shift, roster: [{ operatorId, productId }],
                 products: [{ productId, productRevision, initialStage, rates }] }]
   }
   ```

   Exactly one target per table row is required. Rates must specify every server stage and match the authorized assumptions. No reassignment allowances, arbitrary dates, or automatic roster selection are accepted. Choose an explicitly approved deadline that covers the last owned close and its intended grace; an earlier deadline will not be extended by the scheduler.
3. Read back the active revision and private mode on every replica. During the allowed window require `[production-demo-weekend] database_verified` and a separate aggregate result with `mode: "preview"`, `status: "ok"`, and outcomes matching all four authorized targets (including `waiting` if Sunday Swing has not begun). Read authoritative records and locks separately; future state can change after preview. Recurring apply can remain on, but weekend preview does not reserve a slot or stop ordinary openings. If recurring seven-day is already on, finish the explicitly authorized apply cutover before Sunday Swing's ordinary opening or expect a conflict if recurring wins it. An already-owned target is not eligible for this exception; do not re-pin or take ownership to get around a conflict.
4. Only after clean preview and distinct approval, switch the weekend mode alone to `apply`, unchanged JSON, same configuration on all replicas. For this exact weekend and before the deadline, the applied exception reserves unclaimed recurring windows only; recurring-owned shifts still receive ordinary service. Shared ledger keys and the transaction lock prohibit takeover or duplication, even in a mixed-mode rollout. A reserved window that cannot be opened by the exception does not silently fall back while reserved. Allow the scheduler to run through the last owned close and read back the actual writes. No new exception work is dispatched after expiry, and other dates remain governed by the unchanged recurring approval.
5. At completion or expiry, set only `ARR_PRODUCTION_DEMO_WEEKEND_MODE=off` and remove the weekend secret from all replicas. No need to disable seven-day or change forward activation. Stopping earlier does not close in-progress records; if the deadline passes or an unresolved conflict prevents close, use separate authorized manual reconciliation. Do not modify the deadline or delete the ledgers.

## Review and readback

- Preview reports projected outcomes and never writes workspace records or takes the workspace write lock. An existing human preview, manual exclusion/order affecting planned writes, independent open or same-date shift, competing scheduler run, or a changed owned record aborts the whole due batch. The operation never closes another shift to clear a conflict and never adopts or edits manual work.
- On apply, each tick commits all due changes and the corresponding ownership and approval ledgers together. Read back exact date, shift, and operator records and ledgers before reporting success. Check fixed ends, real audit times versus effective simulation times, service audit identity, simulated refresher sign-off, and simulated Gate Passes provenance. On an uncertain result, reconcile before retrying. Repeating a successful tick at the same clock instant writes nothing.
- A pre-existing recurring run is a conflict for the exception; the regular adapter also refuses ownership of weekend-exception ledgers. The two independent loops have separate connection pools and retry backoff, but apply shares the normal workspace lock. Future recurring shifts remain a separate approval.
