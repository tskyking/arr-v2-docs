# Local fictional shift runner

Run the disposable PGlite exercise from `apps/arr-v2/backend`:

```sh
npm test -- production-demo-worker
```

The test advances an injected clock across a Friday Day and Swing, including Day/Swing overlap and Saturday’s Swing close. No application, authentication, credentials, scheduler, persistent database, or deployment is needed. The date and roster in the test are fictional test inputs, not an activation approval.

## Inputs and operation

A trusted local harness calls `createDemoShiftRunner(store, approval, clock?, scheduleDays?)` and awaits `tick()`. Use a disposable, isolated `WorkspaceStore` only. Omit `clock` to use system time; inject it only for an isolated exercise. Omit `scheduleDays` for the default weekdays or pass `'seven-day'` to rehearse an explicitly approved weekend shift. The standalone fixture refresher accepts the same optional setting after its clock. Create a separate runner for each expressly approved full shift. There is no automatic activation, shift discovery, or timer in this module. Stop by ceasing ticks.

- `scope: 'local_fictional_fixture'` and the exact Pacific `workDate` (`YYYY-MM-DD`) and `shift` (`day` or `swing`). Eligibility uses the shift’s start date: Day 05:00–15:30 and Swing 15:00–02:00 the next morning, or 03:00 when the spring DST change skips 02:00.
- `activatedAt`: an explicit ISO timestamp with a time zone, at or before the approved shift’s start. Do not approve a shift already in progress. The first tick can open the shift from the scheduled start through five minutes after it. There is no historical opening or restart backfill after this window.
- `roster`: the explicit list of approved fictional `person-1` through `person-30` IDs and their approved `productId`. Do not map IDs to real accounts. Use non-overlapping rosters for overlapping shifts; existing in-progress fixtures block a second opening for the same operator. Duplicate roster IDs are rejected.
- `products`: explicit product IDs, each with an ordered route of at least two distinct stage/station pairs and a finite nonnegative *simulated* `baseUnitsPerHour` per stop. The worker starts at the first stop and cycles through the approved route; it never looks up or infers Production routing or rates. The approval is bound at first opening and cannot be changed for that run.

Tick at shift start, every scheduled three-hour rotation check, 3h30m and 4h after shift start for refreshers, and at cutoff. More frequent serial ticks are safe. A rotation uses the planner’s retry-stable +1.5/2/2.5/3-hour offset from the assignment start. Cutoff applies +2-hour cleanup boundaries strictly before shift end, then closes, subject to manual precedence. A cutoff tick may arrive up to 15 minutes late; later ticks refuse to edit the shift. A `missed_close` leaves the existing fixture untouched for local inspection rather than manufacturing a historical close. Clock time is sampled under the transaction lock. Audit entries distinguish `scheduledAt`, `effectiveAt`, and `auditedAt` and always identify automation. Simulated counts exclude breaks and training and are marked `countSource: 'simulated'`.

`tick()` reports opened, rotated, cleanup, closed, stale, conflicting, and acknowledged fixtures, plus refresher starts and completions. `inactive`, `missed_open`, `missed_close`, and `approval_changed` are no-write dispositions. All changes in a tick commit or roll back together. The document kinds are `arr-demo-worker-fixture-shift` and `arr-demo-worker-fixture-run`; neither is ordinary `production-shift`.

## Manual precedence

A trusted local fixture writer can attach `manualEdit: { revision, effectiveAt, auditedAt }` to the exact committed revision. The worker acknowledges only a newer revision of an owned, open fixture with valid audit provenance and an active production assignment still on the operator’s approved product route. Unproven changes, unknown assignments, and manually closed shifts are not adopted.

Acknowledgment itself only updates the ledger. A later scheduled tick may act, but cannot split the active segment before its start, the manual effective or audit instant, or the acknowledgment. The first protected segment retains its count and metric fields; only a later eligible boundary can end it. This can leave a longer segment at closeout, or prevent automatic close entirely if the fixed cutoff is no longer safe. Existing manual counts, including zero, are never replaced or relabeled.

## Refresher boundary

The worker selects one trainee per ten eligible, approved, currently owned fixtures at the refresher slot, preferring operators least recently selected on the same shift. Starting the refresher finalizes the departing production gate, opens a 30-minute training segment at the current station, and advances the revision ledger in one transaction. A late start is allowed only inside the slot with time to finish and return before the next break; a missed start is never backfilled.

If the training revision and assignment remain owned, completion closes training and returns to the same station at its effective due time, with the real processing instant in the audit. This still works during a break or in the owned closeout window; the return and any due closeout are atomic. The labeled simulated sign-off and note live in the same worker ledger. A manual edit that supersedes training prevents return and sign-off. The standalone refresher still uses its own fixture kinds and is never called transactionally from the worker; both paths share the timing, selection, and completion rules.

## Production integration not included

This is an isolated local fixture, not a production scheduler or adapter. It does not discover or activate shifts, map demo IDs to accounts, or write real production shifts, readiness, notes, or gates. Production integration would need explicit activation and stop controls, the authoritative authorization/routing and revision-aware audit interfaces, and equivalent atomicity and no-backfill tests against that adapter before any deployment.
