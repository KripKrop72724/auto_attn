# Zone Lite + ZKT hardware acceptance

This procedure is the release gate for each new terminal model/profile and the first production
connector. Use a controlled test employee identity; never experiment on an employee's real record.

## Preconditions

- ADD CI and production deployment/public checks are green for one exact SHA.
- The ESP32-S3 USB serial port is stable and its Wi-Fi MAC is recorded.
- ZKT serial/model/firmware, user count, attendance count, device time, and current IP are recorded.
- A fresh terminal backup/export exists according to local operations policy.
- The provisioner's explicit `ADD_FLEET_ROOT_SECRET` is verified against the protected production
  source. Never infer it from a local `.env.add` file and never substitute `ADD_PII_LOOKUP_KEY`.
- Explicit approval has been obtained before any irreversible eFuse burn for the exact MAC.

## Provision and boot proof

1. Inspect `espefuse summary` and retain a redacted report containing MAC, chip revision, key purpose,
   writeability, flash size, and secure-NVS decision—never raw keys.
2. Build the same commit that passed CI.
3. Run the secure provisioner. On first use, pass the exact approved MAC to
   `--confirm-efuse-burn-for`; on a proven prior Zone Lite device use
   `--trust-existing-derived-hmac` only with matching fleet records.
4. Require the provisioner's encrypted-NVS flash readback hash to match.
5. Capture serial boot logs until Wi-Fi, signed onboarding, TLS WebSocket, ZKT authentication, live
   event registration, and heartbeat succeed.
6. Confirm the connector appears automatically in ADD; there must be no registration action.

If Wi-Fi succeeds but no connector row appears, verify root provenance before changing network or
ADD records. A known locked-eFuse root mismatch must use the documented exact-MAC split-root
recovery; never rotate production to the wrong root and never burn a second key.

## Read-only baseline

Before any mutation, prove:

- reported ZKT serial exactly matches the recorded terminal;
- only one connector claims the serial;
- user-record size is observed consistently and snapshot is complete;
- user and attendance counts match the machine;
- ZKT time and sampled-at time update in ADD;
- filtered attendance and user data (CNIC shown in full) render correctly;
- live logs continue without browser refresh;
- idle connection attempts remain bounded—no rapid connect/disconnect cycle.

A 72-byte record may progress to writable after stable observations. A 28-byte, unknown, duplicate,
or partial profile must remain visibly read-only.

## Controlled user lifecycle

Record attendance count `A0`. Using a synthetic device user ID and valid test CNIC:

1. Create a regular user from ADD and verify exact name preview, UID/user-ID, privilege `0`, CNIC,
   and row version after the ESP reread.
2. Edit name, CNIC, and shift-worker state; verify the terminal and refreshed ADD snapshot agree.
3. Repeat the same idempotency key/replay command; verify no duplicate user and one terminal write.
4. Attempt a stale row-version update; require a safe conflict and zero terminal change.
5. Disconnect the ZKT during a write. Require `WAITING_FOR_ZKT`/`RETRYING`, bounded reconnect, then
   exactly one verified completion after recovery.
6. Delete the synthetic identity. Require the local encrypted tombstone, terminal absence, ADD
   deleted state, and attendance count exactly `A0`.
7. Search attendance for any test punch created before deletion; it must remain present and linked
   to the tombstoned identity.

Do not pass the gate if user deletion can invoke attendance-clear commands or if count changes.

## Administrator lease

1. Recreate/select the controlled regular user and record privilege `0`.
2. Grant a ten-minute lease with password step-up; verify privilege `14` and persisted absolute
   expiry in connector logs/ADD.
3. Confirm a restart request is blocked while the lease is active.
4. Disconnect ADD/internet but leave ZKT reachable; require local privilege `0` at expiry.
5. Repeat with ZKT offline across expiry. Require a durable overdue alert and bounded retry; restore
   the ZKT and require a verified privilege `0` without another operator command.
6. Power-cycle the ESP during the lease and prove the persisted deadline still revokes on time.

## Intermittent-terminal and anti-hammer test

Cycle only the controlled ZKT network path: online, brief offline, brief online, repeated offline.
Observe for at least one flap window.

- One failed exchange enters suspect/retry, not a tight loop.
- Repeated transitions enter `FLAPPING` and a jittered five-minute quiet period.
- Full discovery is no more frequent than fifteen minutes.
- The ESP remains online to ADD and reports next retry/live logs.
- No user write runs during flapping/recovery.
- After reachability returns, live capture registers first; three healthy observations and two stable
  minutes precede reconcile/write recovery.
- Reconcile is light at fifteen minutes unless counts prove a gap.
- Connection exits unregister and close; the terminal UI remains responsive throughout.

Capture attempts/hour and terminal response time before/after. A model that becomes unresponsive
under this bounded load stays read-only and requires model-specific review.

## Attendance and restart proof

Before attendance sign-off for Zone Lite 2.1.11, change one terminal name without changing the user
count, first from a missing CNIC to a valid CNIC and then from one valid CNIC to another. Require two
matching user-table reads, a new ADD snapshot revision, automatic repair of eligible unacknowledged
events, and ORDS acknowledgement within 60 seconds. Confirm that ACKED events remain unchanged and
that a UID/fingerprint mismatch is quarantined rather than reassigned.

- Produce controlled punches during steady state, ADD outage, ORDS outage, ZKT flap, and recovery.
- Verify deterministic IDs yield exactly one ADD row and one ORDS result per physical punch.
- Power-cycle ESP with queued events and prove flash replay/acknowledgement.
- Force a count mismatch and prove live capture resumes before bounded truth reconcile.
- For Zone Lite 2.1.10 or later, retain the full-reconcile serial markers: terminal byte count fully
  read, parsed record count equal to the refreshed terminal count, ORDS truth `status=200 ok=true`,
  ADD reconcile enqueue complete, `blocked=0`, `skipped=0`, and final `complete=true`.
- Reboot after ADD has drained and require `ADD outboxes restored live=0 reconcile=0`; if new punches
  arrive during the proof, account for the count delta rather than suppressing the next reconcile.
- Trigger an ADD restart command and verify one protocol restart, state transition, recovery, and no
  attendance deletion.
- Exercise each scheduled slot in a time-controlled test or injected clock build; require one restart
  per 02:00/12:00/22:00 Pakistan slot and no repeat after ESP reboot.

## Final evidence and sign-off

Retain commit SHA, firmware version/hash, ESP MAC, eFuse purpose result, ZKT serial/profile,
provisioning readback result, ADD connector ID, command IDs, pre/post counts, screenshots (the
dashboard shows CNICs in full: use the synthetic test user, or cover a real CNIC before filing),
bounded serial logs, outage timeline, and 24-hour observation metrics.

The firmware version shown in ADD must exactly match the ESP-IDF boot descriptor. A build that boots
one version but reports another through heartbeat/onboarding does not pass.

Pass only when every destructive-path invariant, local revoke, intermittent recovery, public domain,
and attendance durability check succeeds. Remove the synthetic user after preserving its punches and
tombstone evidence.
