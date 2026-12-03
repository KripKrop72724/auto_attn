# -DUP backup ESPs

A site can run a second ESP on the same terminal, so attendance keeps flowing
when one board dies. ADD calls the first board the **main device** (role
`PRIMARY`) and the second the **backup** (role `BACKUP`). Code:
`apps/add_backend/zk_add/redundancy.py`.

## Supported terminals

Only **legacy ZKT capture** (not Hikvision, not 2.7 custody). On that path the
event id is `sha256(terminal time, terminal serial, punch, user_id)` with no
board identity in it, so both boards produce the same `event_uid` for one
punch, ADD keeps the first arrival and Oracle (ORDS) answers 409 to a repeat.
Hikvision and custody ids carry a per-board epoch, so such a pair would send
every punch twice: it may be linked, but its group state is
`UNSUPPORTED_FAMILY` and both boards stay quarantined as duplicates.

## Installing a backup

- Same `zone_id` as the main device, the next free `device_id`.
- `zone_name` = the main device's name plus a DUP suffix:
  `LF-ZONE-SWAT-01-DUP`. Case and separator do not matter (`_dup`, ` DUP`), and
  a second backup is `-DUP2`.
- Bench-test first: not every ZKT model is proven to serve two 4370 sessions
  with live events.

## How ADD links it

The name rule runs when the backup is set up and at each heartbeat until it is
linked. Candidates for its main device are in-service, non-spare boards of the
same firmware family that are not backups and whose `zone_name` or `zone_id`
equals the base name (case-insensitive).

| Candidates | Result |
|---|---|
| exactly one | linked; audit `DEVICE_REDUNDANCY_LINKED` by `system:name-rule` |
| none | role `BACKUP`, state `NO_PRIMARY` (links later when the main appears) |
| several | role `BACKUP`, state `AMBIGUOUS_PRIMARY`; the operator links it |

An existing link is never changed automatically, and a board an operator
unlinked stays unlinked (its `redundancy_linked_at` records that decision).

Group states (`redundancy.group_state`): `OK`, `NO_PRIMARY`,
`AMBIGUOUS_PRIMARY`, `SERIAL_DIFFERS` (the boards report different terminal
serials), `NAME_MISMATCH` (linked, but the backup's name has no DUP suffix),
`UNSUPPORTED_FAMILY`.

## What a backup does and does not do

- It is **not a duplicate-serial conflict** with its own main device. Any other
  board claiming the serial still is, and is quarantined as before.
- It **sends attendance**. When its own user list lacks someone, ADD reads the
  main device's list of the same terminal, so the punch is not held as unknown.
  Only users the main's list can fully resolve (a CNIC, no identity conflict)
  are borrowed; such a punch records `raw_event.identity_roster_zkt_id` and the
  main's snapshot id. A punch that would be held anyway stays on the backup's
  own list, which is what the repair and release paths read.
- It **never writes to the terminal** through ADD: certification
  `READ_ONLY`, `writes_disabled_reason = REDUNDANT_BACKUP`. User
  create/update/delete, temporary admin, `RESTART_ZKT` and `APPLY_CONFIG`
  with `ESP_AND_TERMINAL` answer **409 `BACKUP_READ_ONLY`** ("Use the main
  device"). `ESP_REBOOT`, `REFRESH_USERS`, `PIN_TERMINAL_SERIAL` and
  `APPLY_CONFIG` `ESP_ONLY` are allowed. Neither send path (the worker's
  dispatch loop, and the WebSocket flush on connect and after every heartbeat)
  sends a terminal write to a board that has since become a backup, or any
  command to a removed board (`redundancy.dispatch_refusal`). Unsent ones end
  as `EXPIRED` / `BACKUP_READ_ONLY` (or `NOT_IN_SERVICE`) as soon as the board
  becomes a backup, or at the next worker tick. A cancel is always sent.
- A terminal **COMM key** change (`ESP_AND_TERMINAL`) is refused on any board
  of a group (**409 `GROUPED_TERMINAL_KEY`**): changing the key through one
  board would lock the other out. ESP-only key changes are allowed.
- **2.7 custody** cannot be enabled on a grouped board
  (`HANDOFF_REDUNDANCY_GROUP`).
- Firmware has no server-controlled standby: the backup still does its own
  hourly time sync, credential policy and 02/12/22 PKT protocol restart, so the
  terminal restarts twice in each slot.

Any command to a board that is not in service (removed or inactive) answers
**409 `NOT_IN_SERVICE`**. A removed board whose socket is still open keeps its
punches, but ADD queues no automatic user refresh for it.

## Oracle receipts

When a board reports Oracle acceptance of an event that another member of its
group owns, ADD records nothing against it: no `ORACLE_RECEIPT_CONNECTOR_MISMATCH`
alert, and the board is not told to retry. When the owner later reports the
same event, the receipt moves to the owner and applies. A board outside the
group still raises the HIGH mismatch alert.

## Offline alerts and counts

- A silent backup raises `BACKUP_OFFLINE` at WARNING.
- A silent main device raises `ESP_OFFLINE` at WARNING with "Main device
  offline; the backup is reading the terminal." while a backup is online, and
  at HIGH ("ESP heartbeat is stale.") otherwise. The maintenance sweep moves an
  open alert between the two as backups come and go.
- When a silent board changes role (PROMOTE, UNLINK, or a group handed over
  because a board left), its open alert is swapped for the right code at once
  (the old row is resolved with `resolution.reason = ROLE_CHANGED`): an offline
  backup promoted to main raises `ESP_OFFLINE`, a demoted main drops to
  `BACKUP_OFFLINE`.
- `GET /api/v1/overview` (`fleet_counts`) counts in-service boards only and
  leaves backups out of `total`, `online` and `offline`. New keys:
  `backups_total`, `backups_online`, `sites_on_backup` (main devices offline
  while a backup is online).

## Operator API

`POST /api/v1/devices/{connector_id}/redundancy`, admin session + CSRF, no
password (one click, like the spare toggle):

```json
{"action": "LINK" | "UNLINK" | "PROMOTE",
 "primary_connector_id": "<main device connector_id uuid, LINK only>",
 "idempotency_key": "8-120 chars"}
```

- `LINK` makes this board a backup of the given main device. Refusals (409,
  `{"detail": {"code", "message"}}`): `SELF_LINK`, `BACKUP_CHAIN` (the main is
  itself a backup), `NOT_IN_SERVICE`, `IS_SPARE`, `FAMILY_MISMATCH`,
  `UNLINK_FIRST` (this board is the main device of other backups),
  `WRITE_IN_PROGRESS` (a terminal write already sent to this board has not
  finished); `PRIMARY_NOT_FOUND` (404, or 422 when missing). Unsent terminal
  writes of the new backup end as `EXPIRED` / `BACKUP_READ_ONLY`.
- `UNLINK` takes the board out of its group. Unlinking a main device hands the
  group to its oldest backup.
- `PROMOTE` makes this backup the main device; the old main and any other
  backups become its backups. Refused while the group has an active temporary
  admin (`ADMIN_LEASE_ACTIVE`), a user deletion job (`USER_DELETION_RUNNING`) or
  a recover-attendance job (`RECONCILIATION_RUNNING`), or while a terminal write
  already sent to any member has not finished (`WRITE_IN_PROGRESS`), so the
  terminal never has two writers; `NOT_A_BACKUP` for a board that is not a
  linked backup. The demoted main's unsent terminal writes end as
  `EXPIRED` / `BACKUP_READ_ONLY`.

Repeating an action that already holds changes nothing (200, no new audit
row). Audit actions `DEVICE_REDUNDANCY_LINKED`, `DEVICE_REDUNDANCY_UNLINKED`,
`DEVICE_PROMOTED_TO_MAIN` record each board's role, main device and serial
before and after. A `device` browser event is published for every member. The
response is the device row.

`PATCH /api/v1/devices/{connector_id}/spare` on a grouped board answers
409 `UNLINK_FIRST`.

## Device row fields

Every device row (`serialize_connector`) now carries:

```json
"redundancy": {
  "role": "STANDALONE" | "PRIMARY" | "BACKUP",
  "primary_connector_id": "<main's connector_id uuid> | null",
  "primary_display_name": "<main's friendly name> | null",
  "backup_connector_ids": ["<uuid>", "..."],
  "group_state": "OK" | "NO_PRIMARY" | "AMBIGUOUS_PRIMARY" | "SERIAL_DIFFERS" | "NAME_MISMATCH" | "UNSUPPORTED_FAMILY",
  "dup_name": true | false
},
"removed_at": "<ISO> | null", "removed_by": "...", "removed_reason": "...", "original_hardware_id": "..."
```

`backup_connector_ids` is filled on a main device; `primary_*` on a backup.
A standalone board's block is built without a database query.
