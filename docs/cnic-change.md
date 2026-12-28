# CNIC change: correct past attendance in Oracle

When a person's CNIC is changed on a terminal user in ADD, the punches ADD
already sent to Oracle under the old CNIC are corrected to the new CNIC. This
page is the design contract for the three parts: the Oracle procedure, the ADD
backend and the classic screens. Its addition, for the punches a correction
used to leave behind (sent without a CNIC on them, made on another machine),
is `docs/cnic-change-leftovers.md`.

## Why it is needed

A punch carries the CNIC its terminal user had when ADD saved it
(`AttendanceEvent.cnic_*`). After Oracle accepts a punch nothing rewrites it:
a repeat `POST raw-captures` answers 409 "already exists" and keeps the old
CNIC. So a CNIC fixed in ADD only affects new punches.

Production facts (read-only survey, 4 Dec 2026, schema `SLIC_HRM`):

- Punches live in `HR_RAW_ATTN_CAPTURE_EVENTS` (about 1.03 M rows). `CNIC` is a
  `NUMBER`, always 13 digits. `EVENT_UID` is unique. Biometric rows have
  `SOURCE` null and always a `DEVICE_SERIAL`; rows with `SOURCE = 'MOBILE'`
  come from the phone app and must never be touched. No trigger on the table.
- HR's own package builds attendance from raw punches:
  `HR_ATTENDANCE_PKG.sync_raw_events` runs every 5 minutes
  (`PR_SYNC_ATTN_FROM_RAW_JOB`), takes every row with `NVL(DATASYNC,0) != 1`,
  finds the employee by `HR_EMPLOYEE.CNIC`, folds the punch into
  `HR_EMPLOYEE_ATTENDANCE` and sets `DATASYNC = 1`. Rows whose CNIC matches no
  employee stay unsynced. About 93,000 biometric punches from about 300 CNICs
  are unsynced today: those are the wrong or unknown CNICs this feature fixes.
- The August "identity repair" add-on (`SLIC_ZKT_IDENTITY_REPAIR_API` +
  `SLIC_ZKT_DOWNSTREAM_REPAIR`) cannot be used: the downstream body has been
  INVALID since 22 Oct because HR removed the attendance columns it reads, so
  the repair route answers 409 `DOWNSTREAM_ADAPTER_NOT_READY`. It is left
  exactly as it is.
- `SLIC_ZKT_RECOMPUTE_DAILY_FLAGS(p_body clob)` (fast since 14 Nov) recomputes
  the raw table's own `CHECK_IN` / `CHECK_OUT` flags per (CNIC, day).

## What the Oracle procedure does, and does not do

New, separate objects only: package `SLIC_ZKT_CNIC_CHANGE_API`, table
`SLIC_ZKT_CNIC_CHANGE_LOG`, and three REST routes in a new REST module of
their own, `add_cnic_change` (URI prefix `/add_cnic_change/`). No existing
table, package, procedure, job, REST module or route is created over,
replaced, recompiled or altered, and installing changes no row of data. The
owner's rule (4 Dec 2026): install only what this update needs; never alter
or delete current data or existing functionality.

For each punch ADD names (by `EVENT_UID`) it:

1. locks the raw row and checks it is the punch ADD means (same terminal
   serial and terminal user ID, a biometric row);
2. changes `CNIC` from the old to the new value and sets `DATASYNC = 0`, so
   HR's own 5-minute sync applies the punch to the new employee exactly like a
   punch that arrived late;
3. writes one log row (who, which punch, old and new CNIC, old `DATASYNC`);
4. recomputes the raw `CHECK_IN` / `CHECK_OUT` flags for the old and the new
   CNIC on that day with `SLIC_ZKT_RECOMPUTE_DAILY_FLAGS`, used as it is. A
   punch that was not moved keeps its `DATASYNC` unless its own flag changed
   (moving a punch can change which punch is first or last that day).

It never writes `HR_EMPLOYEE_ATTENDANCE`, `HR_EMPLOYEE` or any other HR
table, never changes the CNIC of a `MOBILE` row, and never returns a name or a
CNIC.

It holds back while HR's own job is running. HR's sync reads a punch first and
marks it as processed afterwards, so a punch moved in between could be marked
without ever reaching the new employee. While `PR_SYNC_ATTN_FROM_RAW_JOB` or
`HR_ATTENDANCE_DAILY_JOB` is running, a request changes nothing and answers
500 with `oracle_sqlcode` -20953; the dashboard asks again a few seconds later.
It never waits for a lock either: rows in use answer -54 (or -20951) the same
way.

One limit, stated to the operator: when the old CNIC belongs to another real
employee in HR, that employee's attendance days were built partly from these
punches. HR's sync cannot take a punch back out of a day. The procedure only
reports how many of that employee's days used the moved punches as check-in or
check-out; HR corrects those days with its own "punch resync".

### REST contract (version "1")

Base: `ADD_ORDS_BASE_URL` with its last path segment
(`raw_attn_capture_event`) replaced by `add_cnic_change`; the setting
`ADD_CNIC_CHANGE_ORDS_BASE_URL` overrides it. Auth headers
`X-API-Username` / `X-API-Password` with the dedicated ADD repair credential
(`ADD_ATTENDANCE_REPAIR_ORDS_USERNAME` / `_PASSWORD`). The install script
copies that credential's username and password digest from the installed
`SLIC_ZKT_IDENTITY_REPAIR_API` body, so nobody types or sees it. Connector and
fleet credentials get 401.

`GET capabilities`

```json
{"contract_version": "1", "add_only_auth": true, "batch_limit": 100, "ready": true}
```

`ready` is true only when the log table exists,
`SLIC_ZKT_RECOMPUTE_DAILY_FLAGS` is VALID and HR's sync job
`PR_SYNC_ATTN_FROM_RAW_JOB` exists (without it nothing would apply the moved
punches).

`POST preview`

```json
{"contract_version": "1", "old_cnic": "3520212345678", "new_cnic": "3520212345671"}
```

Answer (booleans and counts only):

```json
{"success": true, "old_cnic_in_hr": false, "new_cnic_in_hr": true,
 "old_cnic_rows": 212, "old_cnic_unsynced_rows": 212}
```

`old_cnic_rows` counts biometric raw rows under the old CNIC on every
terminal (index range scan on `HR_RAW_ATTN_CNIC_DATE_I`).

`POST changes`

```json
{"contract_version": "1",
 "change_id": "0b6f6f0e-6c0c-4d5e-9a67-1f0e7f8a2b11",
 "requested_by": "StateHealthAdmin",
 "device_serial": "PGB1261300035",
 "user_id": "1034",
 "new_cnic": "3520212345671",
 "items": [{"event_uid": "<64 lowercase hex>", "old_cnic": "3520212345678"}]}
```

1 to 100 items, unique `event_uid`s, `old_cnic` differs from `new_cnic`. One
transaction per request, committed before the answer is written.

```json
{"success": true, "new_cnic_in_hr": true, "old_cnic_in_hr": false,
 "results": [{"event_uid": "...", "state": "UPDATED"},
             {"event_uid": "...", "state": "ALREADY"},
             {"event_uid": "...", "state": "NOT_IN_ORACLE"},
             {"event_uid": "...", "state": "REVIEW", "code": "OTHER_CNIC"}],
 "old_employee_days": 3}
```

| state | meaning | row changed |
|---|---|---|
| `UPDATED` | row had the old CNIC; now has the new one, `DATASYNC = 0` | yes |
| `ALREADY` | row already has the new CNIC (a repeat, or fixed elsewhere) | no |
| `NOT_IN_ORACLE` | no row with this `EVENT_UID` | no |
| `REVIEW` + `SOURCE_MISMATCH` | serial or terminal user ID differs from the request | no |
| `REVIEW` + `OTHER_CNIC` | row holds a CNIC that is neither old nor new | no |
| `REVIEW` + `NOT_BIOMETRIC` | row is a `MOBILE` punch | no |

The answer is decided by what the row holds, so sending the same request again
is safe: rows already moved answer `ALREADY`. That is the whole retry and
lost-response story; there are no operation IDs to reconcile.

`old_employee_days`: distinct attendance days of the old CNIC's employee whose
`CHECK_IN_TIME` or `CHECK_OUT_TIME` equals one of the punches moved by this
change, counting a punch answered `ALREADY` when the log shows this change
moved it (so a repeat after a lost answer counts the same). Read-only check. 0
when the old CNIC is not an employee.

Errors: 400 `{"success": false, "error_code": ...}` for a malformed request
(`CONTRACT_VERSION_UNSUPPORTED`, `BATCH_LIMIT`, `INVALID_REQUEST`,
`INVALID_ITEM`, `DUPLICATE_EVENT_UID`), 401 `ADD_ONLY_AUTH_REQUIRED`, 409
`NOT_READY`, 500 `CNIC_CHANGE_FAILED` with `oracle_sqlcode` and `failure_line`
only (never `SQLERRM`). Any error rolls the whole request back. The dashboard
treats `oracle_sqlcode` -20953, -54 and -20951 as "busy for a moment": it asks
again every 5 seconds (for about two minutes, then with the usual back-off) and
never blames a punch for them.

Undo: change the CNIC back in ADD (the same procedure moves the punches back),
or use the log. `deploy/add/oracle/20261204_cnic_change_api_rollback.sql`
removes only this update's own objects: the `add_cnic_change` REST module,
the package and, only when it is empty, the log table (a log with rows is
kept and reported).

## ADD backend

### Recording a change

A change is recorded whenever an ACTIVE terminal user's CNIC goes from one
valid CNIC to a different valid CNIC:

| source | where | decision |
|---|---|---|
| `OPERATOR_EDIT` | `apply_user_command_terminal_state`, `UPDATE_USER` SUCCEEDED | taken in the edit dialog (`past_attendance`); an edit that carries none waits for the operator (`AWAITING_DECISION`) |
| `TERMINAL` | a stable, complete user snapshot shows a different CNIC | waits for the operator (`AWAITING_DECISION`) |
| `MANUAL` | operator picks an older CNIC still on this user's punches | UPDATE, chosen explicitly |

Missing to valid (a CNIC added for the first time) is not a change: there is
no old CNIC to correct. (Punches saved without a CNIC may still be in Oracle,
because a direct release sends them with one; a later change finds them, see
"Which punches".) Valid to missing is not a change either.

An edit that carries no `past_attendance` (a screen without the "Past
attendance" block, such as the `/new/` preview) never moves a punch by
itself: the change is recorded with the decision open and shows under "CNIC
changes" like one found on the machine.

The machine's user list can arrive before the result of the edit. The change
then waits on its card, and the edit's result decides it. When the operator
answered that card first, that answer stands: the late result does not record
the change a second time with the dialog's choice. Only "a different person"
in the dialog against "same person" on the card is recorded as before, so
that when the two disagree nothing more is moved.

A UID slot of the machine handed to another terminal user ID is another
person, not a CNIC change: nothing is recorded, and an unfinished change of
the first user ID goes on hold ("This person is no longer on the machine").
A change is never carried on into a change of another user ID or another
terminal serial. The result of an edit or a removal that lands after the
machine's list gave the slot to another user ID is not written onto that
row either: the row keeps the name, the CNIC and the state the list gave it.

A change is one `add_cnic_change_jobs` row. The old and new CNIC are stored the
usual three ways (encrypted, lookup hash, last 4). A newer change for the same
terminal user supersedes an unfinished older one: the older job becomes
`SUPERSEDED`. The new job also covers the CNICs the old job had not finished
moving (`from_hashes`) only when the operator had decided the old job
(UPDATE) and had not paused it, the two follow on from each other, and the new
one is not "leave past attendance as it is". (Going back to the CNIC a paused
job moved away from still undoes what it did.) Otherwise the old job's punches
stay under the old CNIC. A correction the operator had decided, replaced
without being finished, is listed under `state=attention` while it has
punches left (except as below), and its `detail_text` says what was left and
whether "Past CNICs…" is the way to correct them. For one that never
started, those are the punches under its old CNIC, from its start date when
it has one (the punches before that date were never its own). A change that
can still be decided says that such a correction is not part of its
decision, and only while that correction is listed.

The rule: the dashboard never advises "Past CNICs…" for punches that, by the
operator's own answers for the terminal user ID, belong to someone else than
the person who has the ID now, because "Past CNICs…" would move them to
that person. The answers read are those of every change of the same
terminal user ID on the same terminal (the same serial, or the same board
when the change has no serial: the punches "Past CNICs…" reads; a change of
the same saved row counts too). "Same person" (a decided correction, also
one started under "Past CNICs…") ties the CNICs it moves away from to its
new CNIC; "a different person now uses this ID" keeps its old and its new
CNIC apart. They are read newest first, and an answer a newer one
contradicts is left out. The card of a replaced change says "Do not use
Past CNICs", and what to do instead (below), when

- by those answers, a CNIC it moves away from is another person's than the
  CNIC the ID has now. That holds both ways: "a different person" answered
  after the change, and one answered before it when the ID went back to the
  person who had it then (Ali, then Bilal as "a different person", then
  Ali's CNIC again on the machine: the changes made for Bilal's CNICs in
  between never point to "Past CNICs…", which would move Bilal's punches to
  Ali);
- or "a different person" was answered after the change (a later change,
  higher id, ended `KEPT`), unless that answer was undone (below): its
  punches belong to whoever had the ID before that answer. So it holds
  whatever replaced the earlier change first: "a different person" itself,
  a pause, changes nobody answered, or a "same person" change long before
  the ID changed hands.

After the answer, "Past CNICs…" is named only to undo it: the answer's own
card and message say to use it only if it turns out to be the same person
after all, and once the answer is undone the earlier correction's card
points to it again (next paragraph).

When the answer is undone. A `KEEP` reversed by a later decided "same
person" change back to the CNIC a decided correction was moving its punches
to (the answer was a slip), or the ID going back to that person, leaves the
ID with that very CNIC. "Past CNICs…" then moves the correction's punches
exactly where the operator had decided they go, so while the person who has
the ID (on the change's own saved row) carries that very CNIC, the
correction's card points to "Past CNICs…" again, and it is listed as any
other dropped correction. (Not while only that row's board still lists it
and the other board of the same machine, where "a different person" was
answered, lists the next person already: that is an older list, not a way
back.) That needs the ID to have left that CNIC and come
back: when "a different person" was the answer for that very move (the edit
dialog said "a different person", and the card said "same person" before
the edit's result landed), the ID carries that CNIC because of that answer,
the answers keep it apart from those punches, and the warning stands. With
any other CNIC on the ID the warning stands, also after a later "same
person" change: to lift it the dashboard does not follow such chains, and it
never points the punches to a CNIC the operator did not choose for them.
Nothing lifts the warning for a change nobody decided: nobody said whose
punches those are.

A correction stopped this way is listed under `state=attention` only while
Oracle may already hold the new CNIC for some of its punches: it had started
(its punches are frozen in the step that sends its first request, and an
answer that never arrived leaves no trace on them) and some of them still
carry the CNIC it saw. Its card says to ask IT to correct them for the
person who had the ID before, in the dashboard and in Oracle. One that never
started is not listed: nothing was sent to Oracle for it, its card says to
leave the punches as they are (and to ask IT if they still have to be
corrected for the person who had the ID before), and "Past CNICs…", the only
thing that would take it off the list, is the one thing its card forbids.
The summary count and the list use the same condition: the replaced
corrections that never started (few) are decided one by one, with the same
reading of the answers as the card, and handed to the list's SQL as row
IDs.

### Which punches

Frozen once, when the job starts: every `add_attendance_events` row with

- `user_id` = the job's terminal user ID, and
- `cnic_lookup_hash` in the job's `from_hashes`, and
- `device_serial` = the terminal's serial, or (`device_serial` is null and
  `zkt_device_id` = the job's terminal).

Matching on the terminal serial, not the board, includes punches captured by a
replaced ESP or a -DUP backup of the same terminal. Other terminals where the
person is enrolled are separate terminal users with their own CNIC and their
own change. Punches the person made on another terminal are never added
silently: the operator starts a change of its own for them, and that change
covers exactly the pairs of serial and user ID in its `punch_sources`, not its
own (`docs/cnic-change-leftovers.md`, rule 2). A later change does not carry
such a change on. An optional `from_date` (Pakistan date) keeps older punches
out, for a terminal user ID that used to belong to someone else.

In the same step the **check items** are chosen: delivered punches of the same
pairs that carry no CNIC, or the new one already. The dashboard cannot say
which CNIC Oracle has for those, so Oracle is asked (rule 1 of that page). A
punch with any other CNIC is never chosen.

Each punch is one `add_cnic_change_items` row. A pending check item has
`CHECK` as the first note in `result_code`; it is in no counter and no list
but `counts.checking`.

### Processing

One worker loop, one Oracle request at a time, batches of at most 100 punches
of one job, all of one terminal serial and one user ID (Oracle checks both).
The serial is the punch's own. A punch saved without one is asked under the
machine's serial and then as `unknown`, the serial a direct release sends for
it, before a `SOURCE_MISMATCH` counts. Every punch is put to Oracle, whatever
ADD believes about it; Oracle's answer decides:

- `UPDATED` / `ALREADY`: set the punch's `cnic_*` to the new CNIC, set
  `identity_repaired_at` and `identity_repair_reason = 'CNIC_CHANGE'`; item
  `ORACLE_UPDATED` / `ORACLE_ALREADY`.
- `NOT_IN_ORACLE`: the punch has not been delivered. Take the outbox row with
  `FOR UPDATE SKIP LOCKED`. If it is free and not `IN_FLIGHT`, rewrite the
  punch's `cnic_*` so it is delivered with the new CNIC; item `LOCAL_UPDATED`.
  If it is in flight or locked, leave the item pending and ask again later
  (Oracle will then answer `UPDATED`). The same when it is still queued and
  its last delivery try is younger than max(60 s, 3 x `ords_timeout_seconds`):
  a try that timed out may still arrive in Oracle with the old CNIC.
- `REVIEW`: item `NEEDS_REVIEW` with Oracle's code; the punch is left alone.

Check items go last and in requests of their own. `UPDATED` gives the punch
the new CNIC and counts as corrected; after any other answer the item is
removed again without a word. When Oracle keeps failing on one, it is removed
too and only the server's log says so. The job finishes when no item of either
kind is pending.

What is left: while no change is due, the loop asks Oracle's `preview` how many
punches it still has under the old CNIC of a finished change (rule 4 of
`docs/cnic-change-leftovers.md`). The request runs beside the loop, so an
answer that does not come keeps no correction waiting.

Never rewritten locally: `event_uid`, times, punch, terminal user ID, serial,
`captured_cnic_lookup_hash`, `display_name`.

Durability: the Oracle call is repeat-safe, so there is no in-flight marker.
A crash between the Oracle answer and the local commit just repeats the batch.
Transport errors, 408, 429 and 5xx back off (5 s doubling to 15 min) with the
job in `WAITING_ORACLE` and the reason shown; it never gives up by itself, and
"Try again now" clears the wait. 401, 404 and a failed capability check stop
all jobs with one shared reason ("Oracle side not ready"), re-probed every
minute. A job lease (`lease_owner`, `lease_expires_at`) keeps two workers off
one job.

Job states: `AWAITING_DECISION`, `QUEUED`, `RUNNING`, `WAITING_ORACLE`,
`PAUSED`, `COMPLETED`, `COMPLETED_WITH_ATTENTION`, `KEPT`, `SUPERSEDED`.

Every decision and outcome is audited (`CNIC_CHANGE_*`, masked CNICs only) and
published to the browser as the `cnic_change` event (topic `users`), which names
the job, its status and the device, never a CNIC.

### API (administrator session; mutations need CSRF, no password)

- `POST /api/v2/devices/{connector_id}/users/{user_key}/cnic-change-preview`
  body `{"cnic": "<13 digits>"}` (never in a URL). Answer: punches under the
  current CNIC for this terminal user (`total`, `in_oracle`, `first_at`,
  `last_at`), Oracle's `new_cnic_in_hr` / `old_cnic_in_hr` (null when Oracle
  could not be asked), `other_devices` where a user has the same old CNIC,
  `new_cnic_taken_by` (up to five other people on this machine who already
  have the typed CNIC: saving it is refused) and `oracle_ready`.
- `PATCH /api/v2/devices/{connector_id}/users/{user_key}` gains the optional
  `past_attendance: "UPDATE" | "KEEP"`, used only when the CNIC changes.
  There is no default: left out, nothing is moved and the change waits for
  the operator's decision. The classic edit dialog always sends it, and only
  after the choice was on the operator's screen.
- `GET /api/v2/cnic-changes?connector_id=&state=&limit=&cursor=`: newest
  first; `state` is `all`, `active`, `awaiting` or `attention`. `attention`
  is every change with punches that need a look, and every decided correction
  that was replaced without being finished and still has punches left (one
  whose punches belong to someone else than the person who has the ID now
  only when it had already started).
  With `connector_id` it holds every change of that machine: a main device and
  its -DUP backup read the same machine and a change is recorded once, so both
  list the changes of both boards (matched by terminal serial).
- `GET /api/v2/cnic-changes/summary`: counts and Oracle readiness.
- `GET /api/v2/cnic-changes/{job_id}?cursor=`: the job and its items that need
  attention.
- `POST /api/v2/cnic-changes/{job_id}/decision` body
  `{"action": "UPDATE" | "KEEP", "from_date": null, "idempotency_key": ...}`.
- `POST /api/v2/cnic-changes/{job_id}/pause`, `/resume`, `/retry` body
  `{"idempotency_key": ...}`.
- `GET /api/v2/devices/{connector_id}/users/{user_key}/past-cnics`: older
  CNICs still on this user's punches (each in full, with counts, date range,
  the name on those punches and `other_name`, a second name on them or null),
  each with a server-signed `group_token`.
- `POST /api/v2/devices/{connector_id}/users/{user_key}/cnic-changes` body
  `{"group_token": ..., "from_date": null, "idempotency_key": ...}`: start a
  `MANUAL` change. Refused with 409 `BACKUP_READ_ONLY` on a -DUP backup board.

Answers:

- Preview (it changes nothing; like every POST it needs the CSRF token):

  ```json
  {"current_cnic_masked": "35202-1234567-8", "new_cnic_masked": "35202-1234567-1",
   "punches": {"total": 212, "in_oracle": 209, "first_at": "...", "last_at": "..."},
   "oracle_ready": true, "new_cnic_in_hr": true, "old_cnic_in_hr": false,
   "new_cnic_taken_by": [],
   "other_devices": [{"connector_id": "uuid", "device_name": "LF-ZONE-DIR-05"}],
   "active_job": null}
  ```

  `active_job` is the job JSON of this user's unfinished change, if there is
  one, also when the main or -DUP backup board of the same machine recorded
  it. (Not one of the other board that has not started, or was paused, and is
  about the punches under the CNIC this board's list still has: the choice sent with the
  edit is about those very punches.) Oracle is given 5 seconds; when it cannot
  be asked, `new_cnic_in_hr` and `old_cnic_in_hr` are null and the preview
  still answers. It refuses
  with 409 `CNIC_UNCHANGED` when the CNIC is the one the user already has and
  422 `CNIC_INVALID` when it is not 13 digits.
- List: `{"rows": [job, ...], "next_cursor": "..." | null}`, `limit` 1 to 100
  (default 50).
- Summary: `{"enabled": true, "oracle": {"ready": true, "checked_at": "...",
  "code": null, "text": null}, "awaiting_decision": 1, "active": 2,
  "attention": 0, "counts": {"active": 2, "awaiting": 1, "attention": 0,
  "total": 14}}`. `oracle.ready` is null until Oracle was asked; the summary
  asks it at most once a minute. `connector_id` narrows the counts to one
  machine, as in the list.
- One change: `{"job": job, "items": [attention item, ...], "next_cursor":
  "..." | null}`, oldest punch first.
- Decision, pause, resume, retry and the manual start: `{"job": job}`. Sending
  the same `idempotency_key` again for the same action does nothing a second
  time and answers the job as it is now; the same key for anything else is
  refused (`IDEMPOTENCY_KEY_REUSED`). For the manual start "the same" means
  the same person, the same start date and a token for the same older CNIC.
- Past CNICs: `{"current_cnic_masked": "...", "rows": [{"cnic_masked": "...",
  "total": 3, "first_at": "...", "last_at": "...", "display_name": "...",
  "other_name": null, "group_token": "..."}]}`. A token is good for 15 minutes.
- A refusal: `{"detail": {"code": "CNIC_CHANGE_...", "message": "<plain
  sentence>"}}` with 409 (the change is not in a state for this action), 404
  (`CNIC_CHANGE_NOT_FOUND`, `CNIC_CHANGE_USER_NOT_FOUND`,
  `CNIC_CHANGE_DEVICE_NOT_FOUND`) or 422 (`CNIC_CHANGE_INVALID_DATE`: a start
  date before the year 2000 or in the future; `CNIC_INVALID`: a CNIC that is
  not 13 digits; `CNIC_CHANGE_INVALID_CURSOR`: a `cursor` that is not one the
  list gave). The 409 refusals that say why past attendance cannot be
  corrected right now: `CNIC_CHANGED_AGAIN` (the person no longer has the CNIC
  this change corrects to), `CNIC_CHANGE_USER_NOT_ACTIVE` (the person left the
  machine), `CNIC_CHANGE_DUPLICATE_CNIC` (the CNIC is also on another person
  of the machine; `can.decide` is false meanwhile) and
  `CNIC_CHANGE_DECIDE_FIRST` (a manual start while a change of this person
  waits for a decision, on this board or its -DUP partner: for another older
  CNIC, or for the waiting change's own old CNIC when that change also
  finishes an earlier correction). A job the worker finds in one of the first three
  states is shown as `WAITING_ORACLE` with that code in `waiting` and the
  status text "On hold"; the dashboard looks again by itself. An
  `idempotency_key` is 8 to 120 printable characters.

Job JSON:

```json
{"job_id": "uuid", "connector_id": "uuid", "device_name": "LF-ZONE-SWAT-01",
 "terminal_serial": "PGB1261300035",
 "user": {"user_key": "uuid", "user_id": "1034", "display_name": "Hamid Khan"},
 "old_cnic_masked": "35202-1234567-8", "new_cnic_masked": "35202-1234567-1",
 "source": "OPERATOR_EDIT", "status": "RUNNING",
 "status_text": "Correcting past attendance",
 "detail_text": "120 of 212 punches corrected in Oracle.",
 "decision": "UPDATE", "decided_by": "StateHealthAdmin", "decided_at": "...",
 "from_date": null,
 "counts": {"total": 212, "updated": 118, "already": 2, "not_sent_yet": 3,
            "attention": 1, "remaining": 88, "checking": 0},
 "progress_percent": 58,
 "oracle": {"new_cnic_in_hr": true, "old_cnic_in_hr": false, "old_employee_days": 0,
            "left_rows": null, "left_checked_at": null},
 "waiting": {"code": "ORDS_UNAVAILABLE", "text": "Oracle is not answering.",
             "since": "...", "next_try_at": "..."},
 "created_at": "...", "created_by": "...", "started_at": "...",
 "finished_at": null, "updated_at": "...",
 "can": {"decide": false, "pause": true, "resume": false, "retry": false}}
```

`waiting` is null unless the job is waiting. In a replaced change
`counts.remaining` holds only the punches that are still under the old CNIC
today, 0 when the newer change took them over. `counts.checking` is how many
punches of an unfinished change Oracle is still only asked about; they are not
part of `total`, `remaining` or `progress_percent`. `oracle.left_rows` is how
many punches Oracle still had under the old CNIC, on all machines together, at
`oracle.left_checked_at` (null: not asked yet, no number in the answer, or
nothing for this person: docs/cnic-change-leftovers.md, rule 4, has the list).
While it is above 0 and HR has no employee with the old CNIC, a finished
change says "Corrected, more left in Oracle", or "Nothing corrected yet, more
left in Oracle" when it moved no punch. `oracle.new_cnic_in_hr` is the
answer HR gave while the change ran; when it was false and no punch of a
finished change carries that CNIC any more, it is null. The `*_cnic_masked` fields keep
their older names but hold the full CNIC as written (`crypto.format_cnic`,
read from the saved ciphertext); only when a saved CNIC cannot be read does a
field fall back to the masked last four digits. Audit rows use
`crypto.mask_cnic`. Attention item JSON:
`{"event_time": "...", "punch": "...", "state": "NEEDS_REVIEW",
"code": "OTHER_CNIC", "text": "Oracle holds a different CNIC for this punch. Ask HR which CNIC is right."}`.

## Classic screens

- **Edit user dialog.** When a replacement CNIC is typed for a user who already
  has one, a "Past attendance" block appears (preview call, debounced, once 13
  digits are in): how many punches are under the current CNIC and since when,
  whether HR knows the new CNIC, and a choice: "Same person: also correct past
  attendance" (default) or "A different person now uses this ID: leave past
  attendance as it is". It is asked whenever a saved CNIC is replaced by
  another one, also when no punch is counted ("No punches are saved under the
  current CNIC on this machine, so nothing moves now."): the answer also
  decides about punches that are still held, come later, or were made on
  another machine. Nothing is asked for the CNIC already saved. Punches under
  the current CNIC on other machines are named above the choice, in the same
  words for both answers. A new CNIC HR does not know shows a warning, not a
  block. The save button waits until the choice is on the form (2.4 s at most,
  also when the count fails). A choice that is still below the button bar is
  brought into view by the first press; the next press saves.
- **Progress card** in the Users workspace for every unfinished change on this
  machine: name, old and new CNIC, a progress bar, plain status, Pause /
  Resume / Try again now. It is loaded from the API, so it survives a reload,
  and refreshes on the `users` realtime topic plus a 3 s poll while active.
- **"CNIC changes" section** in the Users workspace (next to Directory,
  Identity, History): all changes for this machine, newest first, with the
  decision buttons for changes found on the terminal, the list of punches that
  need attention in plain words, and the note for HR when HR has an employee
  with the old CNIC. The question "Is this still the same person?" shows how
  many punches are saved under the old CNIC, from when to when, and the name
  (or both names) on them.
- **Row menu "Past CNICs…"**: older CNICs still on this user's punches, with
  "Correct these punches" (starts a `MANUAL` change after a confirm). A group
  with `confirm` asks for the tick "I checked: this is the same person", also
  for this machine's own punches. Punches made on this machine under another
  user ID stand under "Other user IDs and machines", and the confirm step says
  "They were made on this machine under user ID 77." A blocked group shows its
  reason and never the advice to change the CNIC on the other machine too. The
  page keeps the window, also when a progress card opened it: what is typed
  stays when a newer card takes that card's place.

Plain words, no jargon; the dashboard is called "the dashboard", Oracle is
"Oracle".

## Using it

1. Open the device's Users page and edit the person. Type the new CNIC. The
   form shows how many punches are saved under the old CNIC and whether HR
   already has the new one.
2. Choose "Same person" (the default) to move those punches to the new CNIC,
   or "A different person now uses this ID" to leave them. The question comes
   also when no punch is counted. Save with your password as usual. After "a
   different person" the screens name "Past CNICs…" only for the case that it
   turns out to be the same person after all: for a different person it would
   move the old punches to the wrong one.
3. When the machine confirms the edit, a progress card appears. Nothing else
   is needed: the dashboard corrects the punches in Oracle in the background,
   and HR's own 5-minute job then builds the attendance.
4. If the CNIC was changed on the machine itself, the change shows under
   "CNIC changes" as "Waiting for your decision". Pick one of the two choices.
   Nothing is moved before you answer. If the CNIC is changed again before
   you answer, the first question is closed and its punches stay where they
   are; as long as it is the same person they can still be corrected under
   "Past CNICs…". When a correction you already started is still running,
   the card of the new change says so:
   "Same person" then also finishes that correction. A correction you
   started that was closed this way without being finished shows under
   "Needs a look" until its punches are corrected (with a start date: its
   punches from that date), and while it does, the card that can still be
   decided says that it is not part of that decision. The same
   "Waiting for your decision" appears when a CNIC was edited from a screen
   that does not ask about past attendance.
5. "Waiting for Oracle" means Oracle did not answer. The dashboard keeps
   trying by itself; "Try again now" asks at once. "Pause" stops a change
   and "Resume" continues it. No punch is lost either way.
6. "Finished, some punches need a look" lists those punches with the reason
   in plain words. "Try again now" asks Oracle again for the ones that can
   work now. Two reasons to know: "Oracle could not correct this punch" (Oracle
   failed on that one punch every time; the others were corrected) and "The
   dashboard has this punch as delivered, but Oracle does not have it" (the
   punch was left exactly as it is; ask IT to look at it).
7. "On hold" means the dashboard will not move punches right now because of
   the person on the machine: the person's CNIC there is no longer the one
   this change corrects to, the person was removed from the machine (also
   when their place on the machine was given to another user ID), or the
   same CNIC is also on another person of that machine. Fix it on the machine.
   A correction of another machine's punches is also held when "a different
   person" was answered there after it was started.
   The dashboard checks again by itself, and a CNIC that changed again shows
   as a new change after the machine's next user list.
8. If HR has an employee with the old CNIC, the card says how many of that
   employee's days used the moved punches. If that is someone else, ask HR to
   resync those days. HR only says that it has a CNIC, not whose it is: while
   HR does not have the new CNIC, it can be this same person, and the new CNIC
   may have a typing mistake. The green card of a finished change says so too
   when HR still has work, and then stays until you close it.
9. To correct punches left under an older CNIC, open the person's row menu,
   "Past CNICs…", and choose "Correct these punches". They go to the CNIC the
   person has now. If a change of this person still waits for your decision,
   decide that one first. A list that was open while the person's CNIC changed
   is out of date: open it again.
   On a backup (-DUP) board this is switched off: open the main device. The
   backup's people list can be older, and a CNIC that was already corrected
   would look like the older one there.
10. Choosing "A different person now uses this ID" while an earlier correction
    for that ID is unfinished stops that correction. Its card then says how
    many punches stayed under the old CNIC. Those punches belong to the
    person who had the ID before: do not use "Past CNICs…" for them, it would
    move them to the person who has the ID now. The same is said on every
    earlier change of that ID that left punches behind, also one that
    stopped long before, and on the changes made for the other person when
    the ID later goes back to the person who had it before that answer (Ali,
    then Bilal, then Ali again: Bilal's punches stay Bilal's). If the
    correction had not started, nothing was sent to Oracle: leave the
    punches as they are (ask IT if they still have to be corrected for the
    person who had the ID before); it needs no look. If it had started,
    Oracle may hold the new CNIC for some of them: it shows under "Needs a
    look", and its card asks you to have IT correct them for the person who
    had the ID before, in the dashboard and in Oracle. If "a different
    person" was a slip and it is the same person after all, "Past CNICs…"
    corrects the punches that answer left, as its own card says. And once
    the ID carries again the very CNIC the earlier correction was moving to,
    that correction's own card points to "Past CNICs…" again (not when "a
    different person" was the answer for that very change, as when the
    edit dialog and the card disagree).
11. "Pause" also keeps a correction from being finished by a later change:
    a new CNIC saved while it is paused replaces it, and the punches it had
    not moved stay under the older CNIC ("Past CNICs…" corrects them, as
    long as the ID still belongs to the same person).
12. To undo a correction, change the CNIC back the same way.
13. "Corrected, more left in Oracle" means Oracle still has punches under the
    old CNIC that this correction does not cover: they were made on another
    machine or under another user ID, or the dashboard has no record of them.
    "Past CNICs…" corrects the ones the dashboard knows. "Nothing corrected yet,
    more left in Oracle" is the same after a correction that moved no punch. In
    the list the badge says "More left in Oracle", and when nothing was moved
    "N left in Oracle" stands beside it.
