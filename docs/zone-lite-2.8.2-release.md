# Zone Lite 2.8.2: 49-byte attendance records (LHRCENTRAL)

2.8.2 is 2.8.1 ([2.8.1 release](zone-lite-2.8.1-release.md)) with one
change: the firmware also reads the 49-byte attendance records of the ZKTeco
MB40-VL/ID terminals on platform ZAM180_TFT. ADD reads them too. Everything
else is 2.8.1's, including the rollback-slot storage gate.

It is published HIL_ONLY first to the three LHRCENTRAL ESPs, which cannot
run a full reconcile on any earlier image. Updating them to 2.8.1 does not
help: 2.8.1 refuses these records exactly as 2.7.8 does.

On 29 December 2026 the same published bytes were prepared for two more ESPs,
KASUR-01 and PATTOKI-01: see
[below](#kasur-01-and-pattoki-01-29-december-2026).

## Why

On 4 November 2026 every full reconcile (`FULL_HISTORY_BASELINE`) of
LF-ZONE-LHRCENTRAL-01, -02 and -03 (ZKT 2.7.8) ended NEEDS_ATTENTION with
`SOURCE_RANGE_LAYOUT_INVALID`, having scanned nothing. The ESP log on
LHRCENTRAL-01 read:

```
Source layout rejected (read=complete prepared=651361 payload=651357 count_before=13293 count_after=13293)
```

651357 is 13293 × 49. Every image up to 2.8.1 accepts only 8-, 16- and
40-byte records, in `zone_lite.c` and in ADD, so it refuses the whole
download. Live capture is not affected. A full reconcile is what carries the
history these terminals kept from before the ESPs were installed to ADD and
Oracle, so without it that history never arrives.

| Zone | ESP hardware ID | Terminal serial |
|---|---|---|
| LF-ZONE-LHRCENTRAL-01 | `ac:27:6e:a3:44:68` | `COVP232060159` |
| LF-ZONE-LHRCENTRAL-02 | `14:c1:9f:46:97:d0` | `COVP232060174` |
| LF-ZONE-LHRCENTRAL-03 | `a4:cb:8f:d4:55:28` | `COVP232060177` |

All three are new installer boards: 2.7.8 in `ota_0` and the signed 2.5.2 in
`ota_1`. None of them is one of the nationwide 17.

## The record

The three terminals' complete attendance logs were downloaded read-only on
4 November 2026 (`CMD_ATTLOG_RRQ`). The download has a 4-byte size header,
and the payload is exactly the record count × 49 on all three. Each record:

| Bytes | Field |
|---|---|
| 0-1 | uid, u16 little-endian (the record's sequence number) |
| 2-25 | user ID, ASCII, NUL-padded (24 bytes) |
| 26 | status (15 face, 1 finger, 16 seen once) |
| 27-30 | time, ZK packed, u32 little-endian |
| 31 | punch (always 0) |
| 32-39 | 8 zero bytes |
| 40-48 | tail: `ff 32 35 35 00 00 00 00 00` (`0xff`, ASCII "255", zeros); 6 records start with `00` instead |

Bytes 0-39 are byte for byte the 40-byte layout the firmware already parses.
A 49-byte record is that record plus a 9-byte tail attendance does not need,
so 2.8.2 reads the first 40 bytes as before and does not use the tail.
Every user ID was numeric, every time decoded, and the uids were sequential.
The firmware and ADD parts of that change are described with the change
itself (`zone_lite.c`; ADD's attendance recovery, force release, identity
evidence and reconciliation record-size checks).

## Release plumbing

- **Version.** `firmware/zone_lite/CMakeLists.txt` and `UG_DIRECT_VERSION`
  are 2.8.2.
- **Rollback predecessors.** 2.8.2 also accepts 2.8.1 (application
  `21238fa36df844642545e8c2f6bcfec03be37470890b776a600c39c0cdd1f5f0`,
  AVAILABLE since 4 November) in its other slot, beside 2.8.1's list:
  2.4.12, 2.5.2, 2.6.6-2.6.10, 2.6.12-2.6.15, 2.7.2-2.7.8 and 2.8.0. The
  device guard (`upgrade_guard.c`), the compiled marker, ADD's baselines
  (`storage_contract.py`), the signing contract
  (`deploy/add/firmware-storage-contract.ps1`) and CI (the direct-legacy
  compile step) all carry it. The compiled marker is 178 characters; ADD's
  heartbeat field keeps 256:

  ```
  ZONE_STORAGE_CONTRACT_V2:LEGACY:READ=2:LANES=3F:BASE=2.4.12,2.5.2,2.6.6,2.6.7,2.6.8,2.6.9,2.6.10,2.6.12,2.6.13,2.6.14,2.6.15,2.7.2,2.7.3,2.7.4,2.7.5,2.7.6,2.7.7,2.7.8,2.8.0,2.8.1
  ```

- **ADD must know 2.8.2, and be deployed, before 2.8.2 is published.** ADD
  refuses the signed storage contract of a direct version it does not know:
  once a 2.8.2 package is in the store, every release list, campaign list and
  preflight fails. ADD also needs 2.8.2 as a 2.7 platform version for the
  reconcile itself: like 2.6.15 and every 2.7.x, 2.8.2 sends a source epoch
  only when ADD supplied one, and an unknown 2.7-or-later version would be
  refused as `SOURCE_EPOCH_MISMATCH`.
- **Fleet promotion.** `firmware-fleet-promote.yml` accepts exactly 2.8.2
  besides 2.7.x, 2.8.0 and 2.8.1.
- **New boards.** `firmware-key-bootstrap.yml` can carry 2.8.2 once it is
  AVAILABLE, with an older AVAILABLE image it qualifies in `ota_1` (2.5.2,
  2.7.8 or 2.8.1). The State Life
  Device Installer's `QUALIFIED_PREDECESSORS` now lists 2.8.1 as well, as the
  newest image qualifies it; an installer bundle with 2.8.1 in `ota_1` needs
  an app built from this change.

## HIL scope

2.8.2 keeps the rule of every 2.7 platform image (an exact prefix of the
signed nationwide 17 in `deploy/add/hil-targets-zkt-270.json`). It may
instead be published to an exact ordered prefix of the three LHRCENTRAL
ESPs, in zone order:

- `deploy/add/hil-pins-2.8.2-lhrcentral.json` pins each ESP's hardware ID
  and terminal serial. ADD holds the same pins
  (`apps/add_backend/zk_add/zkt282_lhrcentral.py`), and a test keeps the two
  equal.
- The connector ID of each target is the one ADD shows for that ESP, a
  lowercase UUID. Onboarding keys a connector by hardware ID and never
  rebinds it, so a wrong connector ID cannot widen the scope: ADD then finds
  no connector with that ID and that hardware ID, and offers nothing.
- `firmware-hil-candidate.yml`, `sign-firmware-release.ps1` and
  `publish-firmware.ps1` (through `firmware-2-8-2-hil-scope.ps1`) refuse any
  other list, the KASUR-01 and PATTOKI-01 one below included: another order,
  a gap, a fourth entry, another serial or hardware ID, an uppercase or
  non-UUID connector ID, a repeated connector, extra fields, or LHRCENTRAL
  after the 17.
- ADD's release parser and its fleet offer guard admit an LHRCENTRAL ESP
  only for the HIL_ONLY `zone-lite-2.8.2`, and only while the ESP is active,
  not a spare, on its own connector and hardware ID, with its terminal
  binding CONFIRMED to the pinned serial. No other version, HIL_ONLY 2.8.1
  included, can reach them as HIL. Every other HIL_ONLY image still reaches
  only the 17.

## Rollout

1. Merge the 49-byte change and this release plumbing together, and wait for
   the ADD deploy to succeed. Publish nothing before it.
2. Check each LHRCENTRAL ESP in ADD: online, `zone-lite-2.7.8` with
   application digest
   `b8d0ca7e20d28d4114cff56fc69676e681a37bf9f7e831a243a65f9a1a972a3e`,
   running `ota_0`, and its terminal binding CONFIRMED to the serial in the
   table above. Note each ESP's connector ID. 2.7.8 must still be published.
3. Dispatch the HIL candidate build for 2.8.2 at the merge commit with the
   three targets, in zone order:

   ```
   gh workflow run firmware-hil-candidate.yml --ref main \
     -f firmware_family=zkt -f commit_sha=<merge commit> -f version=2.8.2 -f device_mac= \
     -f targets_json='[{"connector_id":"<LHRCENTRAL-01 connector>","mac":"ac:27:6e:a3:44:68","terminal_serial":"COVP232060159"},{"connector_id":"<LHRCENTRAL-02 connector>","mac":"14:c1:9f:46:97:d0","terminal_serial":"COVP232060174"},{"connector_id":"<LHRCENTRAL-03 connector>","mac":"a4:cb:8f:d4:55:28","terminal_serial":"COVP232060177"}]'
   ```

   It is published HIL_ONLY to those three. A shorter prefix (LHRCENTRAL-01
   alone) is also accepted, but it could not be widened later: the only
   reviewed extension starts from all three. Publish all three at once.
4. Campaign 2.8.2 in each LHRCENTRAL zone, straight from 2.7.8. The three
   one-zone campaigns may run at the same time. Do not campaign 2.8.1 there
   first: it does not read these records.
5. Verify (below). If all three pass, run a full reconcile on each, if one
   is not already queued.
6. After the soak (`firmware-fleet-promote.yml`: at least 3 healthy devices,
   at least 24 h; the three LHRCENTRAL ESPs are enough), the owner may
   promote 2.8.2 to AVAILABLE. ADD then offers it, through the exact
   predecessor check, to every ESP that may take an AVAILABLE image.

## What the heartbeat shows

2.8.2 is written over 2.5.2 in `ota_1` and boots there, with 2.7.8 in `ota_0`:

| Field | Value |
|---|---|
| `firmware_version` | `zone-lite-2.8.2` |
| `ota.running_partition` | `ota_1` |
| `storage.upgrade_contract` | the 178-character marker above |
| `storage.upgrade_ready` | true |
| `storage.rollback_slot` / `rollback_slot_state` | `PREDECESSOR` / `VALID` |

## Rollback

A 2.8.2 that never confirms rolls back to 2.7.8 in `ota_0`. 2.7.8's storage
gate does not list 2.8.2, so with 2.8.2 left in its other slot it boots with
`STORAGE_DIRECT_ROLLBACK_IMAGE_UNQUALIFIED`, the orange LED and DEGRADED in
ADD; a download stopped part way does the same. ADD labels it
`OTA_ROLLBACK_SLOT_RESIDUE` with the remedy "offer 2.8.1"
([device health](add-device-health.md)). The ESP stays online and still
downloads. On LHRCENTRAL:

- **Re-offer 2.8.2** once the cause is understood. When it installs and
  confirms, its own gate passes (the other slot then holds 2.7.8). 2.8.1
  would clear the gate too, but not the reconcile.
- **USB**: write the exact signed 2.5.2 into the inactive slot only, as in
  the [2.8.1 runbook](zone-lite-2.8.1-release.md#rollback).

While any ESP runs 2.7.8, 2.8.0 or 2.8.1, never revoke them, and do not
cancel a campaign mid-download (2.7.8's and 2.8.0's gates).

## KASUR-01 and PATTOKI-01, 29 December 2026

### Why

Two more zones cannot run a full reconcile for the same reason: their
MB40-VL/ID terminals return 49-byte records, which 2.8.1 refuses
(`SOURCE_RANGE_LAYOUT_INVALID`). The Kasur terminal returned 374507 bytes,
7643 x 49, on 29 December, and the Pattoki terminal 311297 bytes, 6353 x 49,
in a refused reconcile of mid-December.
2.8.2 reads them, and it is already published, signed and proven on the three
LHRCENTRAL ESPs. So no firmware is built or signed: only the list of ESPs the
published 2.8.2 may reach, its quarantine marker `.hil-only.json`, is
extended.

| Place in the list | ESP | Zone | ESP hardware ID | Terminal serial |
|---|---|---|---|---|
| 1-3 | LHRCENTRAL-01, -02, -03 | as published | unchanged | unchanged |
| 4 | KASUR-01 | LF-ZONE-KASUR-01 | `84:c7:bb:7a:11:3c` | `COVP232060181` |
| 5 | PATTOKI-01 | LF-ZONE-PATTOKI-01 | `cc:68:c7:83:c0:88` | `COVP232060183` |

Both run 2.8.1 (application `21238fa3...`) from `ota_0`, and the other slot
has no boot entry (`rollback_slot_state` `NO_ENTRY`). `rollback_slot` may read
`PREDECESSOR` or `NONE_NO_ENTRY`; both are fine while `upgrade_ready` is true.
Neither is one of the nationwide 17.

**Not included on purpose:** LF-ZONE-PATTOKI-01-DUP, the powered-off backup
ESP of the same Pattoki terminal. It has the same terminal serial, and a list
never repeats a serial. It stays on its present firmware. If it ever takes
over from PATTOKI-01, it is not offered 2.8.2 and a full reconcile fails there
again; that needs its own reviewed change.

### What is allowed

- ADD (`zkt282_lhrcentral.py`) accepts the three LHRCENTRAL ESPs, or a prefix
  of them, as before. It also accepts exactly these five, in this order, each
  with its exact connector ID, hardware ID and serial, and only for the exact
  published 2.8.2: release ID, version, source `6bd7ab71...`, image
  `cefd609f...` and application `c5e0ea10...`. A four-ESP list, another order,
  another identity, an extra field or other bytes are refused.
- An offer still needs the ESP active, not a spare, on its own connector and
  hardware ID, with its terminal binding CONFIRMED to the listed serial.
- `deploy/add/hil-targets-2.8.2-kasur-pattoki.json` holds the list and
  `deploy/add/firmware-2-8-2-kasur-pattoki-hil-scope.ps1` pins the same five
  and the release identity. A test keeps the file, the script and ADD equal.
- Building, signing and publishing keep the three pins. The 17, every other
  version and every other ESP are unchanged.

### The hazard

**Once the marker names five ESPs, an ADD without this change cannot read
it.** One marker ADD cannot read stops the whole firmware catalog: the
firmware and campaign pages fail for every release and both families, no
campaign can start, and 2.8.2 is no longer offered or downloaded, on
LHRCENTRAL too. Live attendance, delivery and reconciles do not use the
catalog and continue. So:

- extend the marker only after the ADD deployment with this change has
  finished completely. The preview and apply runs check this themselves;
- before ADD is rolled back, or a commit without this change is deployed,
  restore the exact backup marker first ([rollback](#undoing-it)). An
  automatic rollback of a later deployment returns to the last completed
  release and does not check the catalog; it is safe while that release
  contains this change.

### Order

1. **Deploy ADD.** Merge, and wait for `add-deploy` to finish green. Nothing
   changes yet: the marker still names three ESPs.
2. **Preview.** Run Actions, "Extend reviewed signed ZKT HIL scope", from
   `main`: scope `2.8.2-kasur-pattoki-preview`, confirmation
   `PREVIEW-2.8.2-KASUR-PATTOKI-HIL`. It checks that ADD holds the published
   three as current, checks the package and the marker, and has the running
   ADD read the five-ESP marker from a temporary copy. It changes nothing.
3. **Apply.** Same workflow: scope `2.8.2-kasur-pattoki`, confirmation
   `EXTEND-2.8.2-KASUR-PATTOKI-HIL`. It repeats those checks, replaces only
   `.hil-only.json`, keeps the old one as `.hil-scope-before-*.json`, and
   checks ADD and the unchanged manifest, signature and image again. A second
   run is refused. Then open ADD's firmware page: `zone-lite-2.8.2` lists five
   allowed targets.
4. **Campaign KASUR-01.** First check in ADD: online, `zone-lite-2.8.1`,
   terminal confirmed to the serial above (expected serial included), and no
   open campaign in the zone. Then open "Update firmware" and choose "ZKT Zone
   Lite 2.8.2 · HIL only"; the window opens on another release. Tick only
   LF-ZONE-KASUR-01. Do not press "Select all eligible": it ticks Pattoki too.
   The button must say "Update 1 zone". Pressing it starts the update at once;
   there is no preview. The result must say "1 device queued". (On the `/new/`
   screens the window is "Update software", the tick to avoid is "Choose all
   Life", and the button must say "Update 1 device".)
5. **Verify KASUR-01** ([below](#verification)), in this order:
   - Wait until ADD shows the ESP on 2.8.2 and the update as `RECONCILING`.
     The new image is then confirmed.
   - Check that live punches continue.
   - Only now deal with the reconcile that is held with
     `SOURCE_RANGE_LAYOUT_INVALID`. ADD never retries it by itself, and it
     blocks a new one: retry it, or cancel it and start a full reconcile. On
     2.8.1 it would be held again.
   - The update turns `SUCCEEDED` only after that reconcile has read the whole
     terminal. `RECONCILING` until then is normal: do not cancel the campaign.
6. **Campaign PATTOKI-01** and verify it, in the same way and the same order
   as steps 4 and 5, ticking only LF-ZONE-PATTOKI-01. An open campaign that
   waits for the powered-off backup ESP would hold this one; cancel it first.
   Leave the backup off and linked.

ADD does not enforce Kasur before Pattoki: every listed ESP is independent,
and an offline LHRCENTRAL-03 holds neither back. The order is so that one
zone proves it first. Run preview and apply when no ADD deployment is queued
(they share its lock) and never together with a firmware promotion. Each run
waits until it is approved in the `firmware-production` environment, and it is
refused unless every required CI check on that exact main commit is green. A
run that was cancelled while it was still waiting changed nothing; start it
again.

If apply fails, do not simply run it again. Look at the store's `2.8.2` folder
first: `.hil-only.json` must be there and hold either the old three or the new
five ESPs. A release folder without that file counts as released to the whole
fleet; restore the backup at once.

### Undoing it

- **An ESP.** A 2.8.2 that never confirms returns by itself to 2.8.1 in
  `ota_0`. Unlike 2.7.8, 2.8.1 then runs normally with 2.8.2 left in the other
  slot (`rollback_slot` `NONE_INVALID` or `NONE_ABORTED`), and also after a
  download that stopped part way (`NONE_NO_ENTRY`): no orange LED
  ([2.8.1](zone-lite-2.8.1-release.md#the-rule)). Keep the ESP and the terminal
  powered, and do not cancel or unplug while the update shows
  `BOOTED_PENDING`: an unhealthy 2.8.2 returns after about 15 minutes, and
  after at most 4 hours when ADD or the terminal cannot be reached. A power cut
  before it is confirmed also returns it to 2.8.1. A power cut during the
  download does not end the update: the ESP continues the same download when it
  is back, and no campaign is paused. If ADD shows the campaign as paused,
  cancel it and find the cause before offering 2.8.2 again.
- **The list, and any ADD rollback.** In this order:
  1. cancel a Kasur or Pattoki campaign that has not started, and wait for a
     running one to finish (its download stops once the list is shorter). An
     update in `RECONCILING` finishes only through the full reconcile. It is
     past its download, so do not wait for it and do not cancel it: it still
     finishes after the list is restored;
  2. copy the exact `.hil-scope-before-*.json` over `.hil-only.json` in the
     store's `2.8.2` folder (keep the backup);
  3. open the firmware page once on the present ADD, so that its stored
     release returns to three targets;
  4. only then roll ADD back, if that is still needed.

  An ESP already on 2.8.2 keeps running it.
- **Never revoke 2.8.1 or 2.8.2.** 2.8.1 is what these two return to and
  update from; the LHRCENTRAL ESPs run 2.8.2.
- **After 2.8.2 is promoted to AVAILABLE** the marker is gone and the list no
  longer matters. Never put a backup marker back then: it would quarantine
  the release again.

## Verification

On KASUR-01 and PATTOKI-01, the same as for LHRCENTRAL below: the heartbeat
above with 2.8.1 as the image in `ota_0`, live capture as before, and a full
reconcile that completes with a scanned count that matches the terminal
(7,643 at Kasur and 6,478 at Pattoki on 29 December, growing with every
punch).

On each of LHRCENTRAL-01, -02 and -03:

- ADD shows the heartbeat above, and live capture continues as on 2.7.8.
- A full reconcile (`FULL_HISTORY_BASELINE`) completes instead of
  NEEDS_ATTENTION. Its scanned count matches the terminal's record count
  (about 13.3 thousand, 8.4 thousand and 4.1 thousand records on 4 November,
  growing with every punch), with no `SOURCE_RANGE_LAYOUT_INVALID` in the
  ESP log.
- The recovered history reaches Oracle like any reconciled punch.

In the repository:

- `tests/firmware/test_storage_upgrade_host.py` runs the device guard on the
  host as 2.8.2: 2.8.1 on its exact bytes is accepted, on other bytes it is
  refused, and a 2.8.2 in the other slot is refused while it is selectable.
- CI compiles the direct role as 2.8.2 and checks the exact marker.
- `tests/unit/test_zkt282_lhrcentral_scope.py` and
  `tests/unit/test_hil_candidate_282_scope.py` pin the LHRCENTRAL scope in
  ADD and in the candidate workflow; `tests/firmware/test_hil_publication.ps1`
  in the signer's contract and the publisher.
- `tests/unit/test_zkt282_kasur_pattoki_scope.py` pins the KASUR-01 and
  PATTOKI-01 extension in ADD, and
  `tests/firmware/test_kasur_pattoki_hil_extension.ps1` runs its preview,
  apply and refusals on synthetic stores (CI, both PowerShells);
  `tests/firmware/test_hil_publication.ps1` checks the real pins.
- `tests/unit/test_platform_27_release.py` covers 2.8.2's predecessors in
  ADD and the source-epoch rule.

The three LHRCENTRAL ESPs took 2.8.2 on 4 November 2026; all three
deployments succeeded. **Not verified on an ESP**: 2.8.2 straight from 2.8.1
(KASUR-01 is the first), and a rollback from 2.8.2.
