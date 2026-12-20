# Hosted ARR synthetic shift scheduler

The Access service scheduler is **off by default**. It starts only in the ARR API process, not from an HTTP route or the Access development runner. It uses the existing workspace transaction and per-work-date/shift production ledger. This is synthetic activity, not a source of measured counts or human readiness sign-offs.

## Protected runtime configuration

Set these on the server only; never put the approval, record pins, credentials or CA into public assets, a repository, or a shell command that records history.

| Variable | Contract |
| --- | --- |
| `ARR_PRODUCTION_DEMO_MODE` | Recurring scheduler only. Unset or `off`: disabled. `preview`: evaluate due actions but don't save them. `apply`: evaluate and commit due actions. No other values are accepted. |
| `ARR_PRODUCTION_DEMO_DATASET` | Must be exactly `approved_fictional_arr` in preview and apply. This is an operator attestation, not a classifier. Independently verify that the bound workspace is synthetic-only before setting it. |
| `DATABASE_URL` | The existing Access PostgreSQL binding; requires explicit credentials, a remote DNS host, and the exact approved host, port and database. No sockets, IP literals, localhost, local Access mode (`TSCHUTES_LOCAL=true`), `DATABASE_SSL=false`, or fallback. Omit URL query parameters other than `sslmode` (`require`, `verify-ca`, `verify-full`); the scheduler always verifies the TLS peer and hostname regardless of that parameter. |
| `ARR_PRODUCTION_DEMO_DATABASE_CA` | Optional PEM CA for the scheduler only. If unset or empty, the scheduler uses a nonempty `TSCHUTES_DATABASE_CA`, then Node's default trust if neither is set. Peer and hostname verification stay enabled in all cases. This setting does not affect the API database client. |
| `TSCHUTES_DATABASE_CA` | Existing shared PEM CA setting; the scheduler uses it only as a fallback. Use the scheduler-only setting to avoid changing the API's existing TLS configuration. |
| `ARR_PRODUCTION_DEMO_APPROVAL` | JSON (up to 32 KiB), no extra keys. Its schema is below. Missing/invalid inputs disable only the scheduler, not the API. |
| `ARR_PRODUCTION_DEMO_WEEKEND_MODE` / `ARR_PRODUCTION_DEMO_WEEKEND_APPROVAL` | Separate, default-off mode and secret JSON for [December 19–20 only](DEC-19-20-WEEKEND-CATCH-UP.md). Invalid or expired weekend configuration does not disable recurring scheduling. Both modes must be off to stop both loops. |

Approval JSON structure (notation only; **no production values are supplied**):

```text
{
  database: { host: string, port: integer, name: string },
  activatedAt: UTC timestamp in YYYY-MM-DDTHH:mm:ss.sssZ form,
  managerId: stable workspace user ID of tim-mgr,
  scheduleDays?: "weekdays" | "seven-day",
  day?: { roster: [{ operatorId, productId, reassignmentProductIds? }],
          products: [{ productId, productRevision, initialStage, rates }] },
  swing?: { roster: [{ operatorId, productId, reassignmentProductIds? }],
            products: [{ productId, productRevision, initialStage, rates }] },
  catchUp?: { workDate: "2026-12-16", shift: "day",
              deadline: UTC timestamp in YYYY-MM-DDTHH:mm:ss.sssZ form,
              close: [{ id, revision, segmentId, operatorId, workDate, shift }] },
  handoff?: { workDate: "2026-12-17", shift: "day",
              deadline: UTC timestamp in YYYY-MM-DDTHH:mm:ss.sssZ form,
              records: [{ id, revision, segmentId, operatorId, productId, stage }] }
}
```

At least one explicitly approved shift template is required. An omitted template is never scheduled. A template requires a unique, nonempty roster of approved `person-1` through `person-30` operators, one explicit opening product per operator, and one catalog entry per referenced product with the approved positive integer revision and an initial stage. Optional `reassignmentProductIds` lists additional approved catalog products for that operator after a human assignment change. It does not change the opening assignment. `rates` must explicitly map every server stage to a finite nonnegative approved units/hour number: `Receiving and Sorting`, `Cleaning / Decontamination`, `Inspection`, `Functional Testing`, `Repair / Reassembly`, `Final Quality Review`, and `Packaging`. Zero is an explicit rate, not a default. Pin `managerId` using an authorized read; the username alone is not approval. Keep Day/Swing assignments compatible with ARR's overlap and conflict checks. The adapter still validates current team assignments, accounts, manager scope, catalog revisions, manual revisions, and preview locks at execution time.

## Preview, apply, and stop

1. Confirm the hosting database binding and fictional-only data using trusted administrative access. Verify the expected database coordinates, roster, catalog revisions, rates, and activation instant separately. The scheduler requires an already initialized `public` Access workspace; it does not create or seed one. It verifies the real PostgreSQL connection and lock row before calling the adapter. A successful schema/connection check alone does not establish the data is synthetic.
2. Rehearse against an isolated synthetic database. Run `preview` first; look for `database_verified` and inspect the aggregate results during a due window. Preview reads one repeatable, database-enforced read-only snapshot, without schema initialization or a write lock. Apply rechecks all conditions under the workspace write lock. Before activation or outside a due window, `database_verified` only validates startup; it does not preview a future opening or prove approval eligibility. Preview cannot build its own lifecycle without a committed ledger; rehearse the full lifecycle in isolation.
3. Enable `apply` only after distinct approval and a successful preview. Set one forward activation timestamp. A normal shift whose start is before activation will not be opened. For a first real scheduled opening, complete the mode change before the due window expires; if it is missed, wait for the next eligible shift. Keep identical effective configuration on every replica and do not change a template or its activation instant during any live shift or its 15-minute close grace period. The ledger deliberately rejects mismatches rather than silently adopting them.
4. To stop recurring scheduling, set `ARR_PRODUCTION_DEMO_MODE=off` (or remove it) and restart/replace **all** replicas. To stop both loops, also set `ARR_PRODUCTION_DEMO_WEEKEND_MODE=off`. To stop immediately, stop the processes; changing stored environment values alone does not affect running processes. Server close stops dispatch and drains in-flight work; a transaction that committed before shutdown is retained. Stopping does not close open shifts or undo audits. Reconcile leftovers through the authorized manual workflow, not by changing the clock, deleting the ledger, or widening any window.

### Opt in to seven days

- Omit `scheduleDays` or set `"weekdays"` to retain the existing calendar. To authorize future Saturday and Sunday starts for the *same* approved fictional crews, set `"scheduleDays": "seven-day"` in the approval JSON. An omitted Day or Swing template stays omitted. The scheduler never copies a prior worked roster; its only starting rosters are the pinned templates. Current authorization, product revisions and conflicts still apply. No change to approval pins or activation is required for existing weekday ledgers; the calendar changes eligibility, not ledger identity.
- Plan the preview and apply cutovers between owned shifts, outside the opening grace of any shift not explicitly approved to open. Retain the existing database binding, activation instant, Supervisor, rosters, catalog revisions and rates. Verify the preview in the intended due window, then switch every replica to apply only with separate authorization, before a future eligible opening. Preview did not open the shift, and expired or pre-activation windows must not be recovered by this change.
- For a planned return to weekdays, keep seven-day mode on all replicas until the last owned weekend shift has closed and its close grace has passed (normally Monday 02:15 Pacific for Sunday Swing). Remove only `scheduleDays` or set `"weekdays"`; do not repin or delete ledgers. If rolling back to code predating the setting, remove the JSON key as part of that rollback. Emergency `off` still stops dispatch immediately on shutdown; open shifts require separate authorized reconciliation.

## Fictional demo break schedules

In Production **Administration → Fictional demo break schedules**, the Owner can save Day and Swing separately. Times are Pacific; Swing times after midnight are on the next calendar day. The four slots start with the original assumptions: 15-minute rest, 30-minute meal, 15-minute rest, and 15-minute rest. Slots must be in order, non-overlapping, and within the shift. A stale save requires reloading the current revision. Each successful save records the actor and the prior and new revisioned schedules.

A newly opened scheduler run pins its schedule in the run ledger. Existing runs retain their pinned schedule; older runs without one and the one-time handoff of an already opened Day shift use original defaults. The same schedule governs simulated gate-time deductions, refresher overlap, and station-detail annotations. Expanded station details label elapsed portions **Break (simulated)** and split a break at a station boundary without double counting. Manually managed shifts outside scheduler ownership are not annotated. These are demo assumptions, not observed breaks, plant policy, or changes to the recorded work assignments.

## Clock and bounded recovery

- Pacific start-date eligibility: weekdays by default, or all seven days when explicitly approved. Day 05:00–15:30, Swing 15:00–02:00 the next day. Swing keeps its start date through close, including Friday into Saturday and Sunday into Monday. For Saturday Swing on a daylight-saving transition, the fixed cutoff is the first valid Pacific time at or after 02:00 (03:00 in spring; 02:00 after the repeated hour in fall). The existing break and refresher offsets remain elapsed minutes from shift start. The internal timer checks immediately and then about every 30 seconds after a tick settles. It services openings, 3-hour rotation checks, refresher start/return, and closes; there is no historical scan. Normal opening grace is 5 minutes from start; closing grace is 15 minutes from cutoff.
- No same-process overlap. Across replicas there is no scheduler-level distributed lock: the workspace row transaction and stable run ledger serialize and reconcile writes. Failures retry only on a later tick (30, 60, then at most 120 seconds), never outside the clock bounds. A 25-second dispatch deadline prevents starting further work in that tick; it does not assert cancellation or rollback of an in-flight transaction. The scheduler connection, lock, SQL, client query, and idle-in-transaction timeouts are 5s, 2s, 5s, 7s, and 5s respectively. PostgreSQL servers with `transaction_timeout` also cap whole transactions at 15s. A timed-out tick is never overlapped; the next tick goes through the same transactional ledger rather than replaying a stored mutation.
- Scheduler logs include only fixed service statuses and per-window aggregate counts, never row IDs, operators, approvals, backend errors or connection details. Investigate repeated failures or missed windows without repinning to whatever record is newest.
- If `tick_failed` appears before `database_verified`, the fixed category narrows the failed check: `database_tls` (recognized certificate or hostname verification failure), `database_network` (recognized DNS or network failure), `database_auth` (recognized PostgreSQL authentication rejection), `database_connection` (other connection or startup probe failure), `workspace_check` (schema/lock query failed), `workspace_unavailable` (approved database did not match, documents table missing, or lock row absent), or `database_session_setup` (applying the session timeout failed). The category does not expose raw error codes or establish a root cause. A failure after startup may still be a bare `tick_failed`.
- On an automation-owned open shift, the scheduler may acknowledge a matching correction audited to the pinned manager and resume at a later due boundary on an already-approved station/product. Acknowledgment changes only the ledger. Human preview locks, manual counts (including zero), and prior activity take precedence. Missing provenance, unapproved assignments, and manually closed shifts are left alone. Simulated gate counts remain labeled on shift timelines and do not feed reported dashboard totals or allocation eligibility.

## One-time December 16, 2026 Day exception

Include `catchUp` only for the separately approved December 16, 2026 **Day** shift (05:00 PST) and only with that shift's approved template. Approve both `activatedAt` and an explicit `deadline` within that exact Day window; the deadline can be at most five minutes after activation, and must be strictly before cutoff. Supply a **nonempty** list of reviewed December 15, 2026 work-date records from a separate authorized read. Each pin must match the workspace key and body ID, associate, work date, Day/Swing, positive revision, and active segment ID. Do not infer or refresh pins from a latest-record query. The exception refuses duplicate or missing records and unreviewed stale blockers in the eligible roster. Stale closes, new openings, and the ledger commit together, without simulating past counts. Preview the exact pins; if a revision, segment, permission, or lock conflicts, stop and investigate rather than refreshing the pin automatically.

Leave the unchanged stanza in place through that Day shift's close grace period so its ledger can reconcile rotations, refresher, and close. Afterwards remove `catchUp` during a planned restart, without moving the forward activation clock. The scheduler cannot attach it to any other day or shift, and it cannot open a missed catch-up after its grace period. A restart reads the same ledger; no persistent backlog, replay trigger, or new exception is created.

## One-time December 17, 2026 Day handoff

Use `handoff` (not `catchUp`) only for the 20 December 17 Day records already manually opened at effective **05:00 PST**. Set `activatedAt` strictly after that start and `deadline` at or after activation but strictly before the first rotation at **08:00 PST**. Supply one reviewed pin per Day roster member. Each `id` must match both storage key and body ID; use the original revision 1 and pin the single open production segment, its catalog product, and its actual stage (not necessarily the template's future starting stage). The scheduler verifies the `start` audit against the pinned manager and the current opening snapshot. Any divergence, overlapping preview, or competing record blocks the full handoff. Do not change pins just to clear a blocker.

Require a preview with `adopted: 20`, `opened: 0`, and `conflicts: 0` before apply. Preview's `adopted` count is prospective. Apply rechecks the exact set under the shared write lock and initializes only the ledger; it does not revise, open, or rewrite any shift. Subsequent ticks service the claimed Day records normally, preserving the original manager audit. Leave the exact approval unchanged through Day's close grace period; then remove only `handoff`. An expired handoff without a ledger stays unapplied; the forward activation clock and ordinary opening checks still govern Swing and subsequent shifts. An associate with any Day record for the same work date remains ineligible for Swing, even after Day closes.
