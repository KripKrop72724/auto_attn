# Remove from ADD and Restore

"Remove from ADD" takes a connector (one ESP board) out of the fleet without
deleting its history. It replaces the hand-written SQL used after ESP swaps
(5, 6, 13, 20 and 27 Nov 2026), when the old and the new board both claimed one
terminal serial and both were quarantined (`QUARANTINED_DUPLICATE_SERIAL`).

Code: `apps/add_backend/zk_add/device_removal.py`; routes at the end of
`apps/add_backend/zk_add/web.py`; tests in `tests/unit/test_device_removal.py`.

## What removal does

In one transaction, with the connector, its -DUP group rows and every other
connector that claims the same terminal serial locked in id order (so the
replacement board's heartbeat cannot re-quarantine the removed board mid-way).
A lock wait or deadlock in any statement, including the `hardware_id` rename,
answers 409 `DEVICE_BUSY`, never a 500:

1. Stops everything still running for the board, with code `CONNECTOR_REMOVED`:
   active commands are expired through the worker's expiry projection (user,
   admin-lease and comm-key state follow), user deletion jobs are cancelled,
   remaining comm-key operations expire, temporary admin leases become
   `CANCELLED` (no revoke can reach the board), open reconciliations and
   attendance repairs are cancelled through their own control paths, and
   firmware deployments are cancelled (`PENDING`..`VERIFYING`) or failed
   (later states) and their download grants expire. Force-release checks
   still working on the board (they need a fresh sync from the live board)
   have their task marked `UNAVAILABLE`/`CONNECTOR_REMOVED` and its unreleased
   `READY` punches `STOPPED`, so the rest of a check can still be approved.
   Safe-repair checks run from saved data and keep running (the preview says
   so). Nothing blocks a removal
   (owner decision); the preview lists what will stop.
2. Revokes every active credential with `revoked_at` equal to `removed_at`.
3. Sets `active=false`, `connected=false`, `lifecycle_state=REMOVED`,
   `removed_at/by/reason`, and renames `hardware_id` to
   `removed:<id>:<mac>` (the MAC is kept in `original_hardware_id`).
4. Keeps the terminal row's `serial`, `expected_serial` and `confirmed_serial`.
   Oracle delivery needs `confirmed_serial == serial` on the owning terminal,
   so the board's undelivered punches are still sent. Serial checks ignore
   removed boards instead (`redundancy.serial_conflicts`). Approvals, force
   releases and repair checks prove a punch's source with the board's MAC; they
   read it through `redundancy.provenance_hardware_id`, which returns
   `original_hardware_id` while the board is removed, so a punch approved
   before (or after) removal is still sent instead of `BLOCKED_IDENTITY`.
5. Resolves every OPEN or ACKNOWLEDGED alert with resolution kind
   `DEVICE_REMOVED`, and deletes its `add_public_device_status` row.
6. Hands a -DUP group over (`redundancy.detach_member`): a removed main device's
   oldest backup becomes the main device.
7. Lifts the duplicate-serial quarantine of the boards left on the terminal at
   once (`redundancy.reevaluate_serial`).
8. Writes the audit row `DEVICE_REMOVED_FROM_ADD` (before/after: hardware ids,
   serials, role, revoked credential ids, cancelled counts, cleared ids).

After commit: the board's open device socket is closed with 4401, browsers get
the `device` event `{connector_id, removed: true, restored: false}` (plus a
`device` event for each promoted or un-quarantined board), and the people
summary and dashboard figures are refreshed. `/status` drops the board at its
next refresh (10 s); the APEX mirror follows at its next pull and deletes the
row a day later.

A removed board that is still powered keeps reconnecting about every 30 s with
its old token. ADD refuses it (inactive connector, revoked token), closes any
socket that was already open with 4401 at its next message (also on other
uvicorn workers), logs it at most once per five minutes and raises no alert.
The board keeps reading its terminal and doing its own terminal writes (hourly
time sync, credential policy, 02/12/22 PKT protocol restart) until someone
unplugs it or sets it up again. Legacy firmware also keeps posting to ORDS
directly; ORDS answers 409 to repeats.

## Setting the board, or its replacement, up again

Because `hardware_id` was renamed, the same board re-flashed onboards as a new
connector. Provisioning and the installer ignore removed boards, so the same
zone and device number can be reused (`DEVICE_ID_IN_USE` does not fire), and a
removed board's confirmed serial never pins the terminal against its
replacement.

## Restore

Restore is one click. It is refused with 409 `NOT_REMOVED`, or 409
`MAC_REUSED` when the MAC now belongs to another connector (the board was set
up again). Otherwise it puts the MAC back, re-activates exactly the
credentials revoked by the removal (the firmware never re-onboards by itself,
so it needs its old token), clears `removed_*`, and leaves the board `OFFLINE`
until its next heartbeat. The -DUP backup that took over at the removal is
linked back as its backup. If another unlinked board now reads the same
terminal, both are quarantined again by the normal rule; the preview warns
(`RESTORE_QUARANTINES`). Audit: `DEVICE_RESTORED_TO_ADD`.

## API

All mutations use the admin session plus `X-CSRF-Token`; no password.

| Route | Body / params | Answer |
|---|---|---|
| `GET /api/v1/devices/{connector_id}/removal-preview` | | preview (below) |
| `POST /api/v1/devices/{connector_id}/remove` | `{typed_confirmation, reason, idempotency_key}` | result (below) |
| `POST /api/v1/devices/{connector_id}/restore` | `{reason?, idempotency_key}` | result |
| `GET /api/v1/removed-devices` | | `{rows: [...]}` newest removal first |
| `GET /api/v1/devices` | `include_removed=false` by default | removed rows carry the removal fields |
| `GET /api/v1/devices/{connector_id}` | | works for removed boards; carries the removal fields |

The removed list lives at `/api/v1/removed-devices`, not
`/api/v1/devices/removed`, which would be read as a connector id.

Errors are `{"detail": {"code", "message"}}`: 409 `CONFIRMATION_MISMATCH`
(typed name differs from `display_name`, trimmed, any case), 422
`REASON_REQUIRED` (under 5 characters), 409 `ALREADY_REMOVED`, 409
`DEVICE_BUSY`, 409 `NOT_REMOVED`, 409 `MAC_REUSED`. A repeat with the same
`idempotency_key` answers 200 with the original result and `replayed: true`,
also when the repeat waited on the row lock behind its twin.

The management overview (`fleet_counts`) leaves removed boards out of every
count.

Removal fields (detail, `include_removed` rows, removed list, results):
`removed`, `removed_at`, `removed_by`, `removed_reason`, `original_hardware_id`.

Preview: `connector_id`, `display_name`, `friendly_name`, `confirmation_phrase`
(the display name to type), `connected`, `last_seen_at`, `seen_recently`
(last 10 minutes), `terminal_serial`, `will_cancel{commands, reconciliations,
user_deletions, comm_key_operations, admin_leases, firmware_updates, repairs,
force_release_checks}`, `undelivered_punches` (still sent),
`identity_held_punches`, `safe_repair_checks_continuing`, `open_alerts`,
`serial_also_claimed_by[{connector_id, display_name, friendly_name,
linked_partner, quarantined, quarantine_lifted_by_removal}]`,
`redundancy{role, primary, backups[], promote_on_remove}`,
`warnings[{code, message}]` (`SEEN_RECENTLY`, `UNSENT_ON_BOARD`, `UNDELIVERED_PUNCHES`,
`IDENTITY_HELD_PUNCHES`, `SAFE_REPAIR_CONTINUES`, `WORK_CANCELLED`, `QUARANTINE_LIFTED`,
`BACKUP_PROMOTED`, and for a removed board `RESTORE_QUARANTINES`, `MAC_REUSED`),
`restorable`, and the removal fields.

Remove result: `connector_id`, `display_name`, `friendly_name`, the removal
fields, `terminal_serial`, `cancelled{...same keys as will_cancel}`,
`revoked_credentials`, `resolved_alerts`, `undelivered_punches`,
`identity_held_punches`, `promoted` (`{connector_id, display_name,
friendly_name}` or null), `cleared_quarantine[]`, `replayed`.

Restore result: `connector_id`, `display_name`, `friendly_name`, the removal
fields (now empty), `hardware_id`, `restored_credentials`,
`duplicate_serial_quarantine` (also true when the other board is silent: both
are then quarantined at the restored board's next heartbeat),
`cleared_quarantine[]`, `replayed`.

## Not covered here

- A firmware deployment cancelled by removal leaves its campaign ACTIVE; cancel
  or clear it from Firmware as usual if it was the zone's only board.
- Commands queued for a removed board by other operator routes are not refused
  at creation; they wait for the device and expire as usual.
