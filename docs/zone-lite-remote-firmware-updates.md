# Zone Lite remote firmware updates

## Safety contract

Zone Lite OTA updates are application-only. They never rewrite the bootloader, partition table, encrypted NVS, identity queue, or storage partition. A release is eligible only when the device reports all of the following:

- Secure Boot V2 is enabled.
- Bootloader application rollback is enabled.
- The partition layout is exactly `zone-lite-ota-v1`.
- The device is running OTA-capable firmware.

Devices on older firmware remain fully operational and continue sending attendance. ADD labels them `LEGACY_MANUAL_UPDATE`; it does not send them OTA commands or treat them as unhealthy.

`ADD_FIRMWARE_OTA_ENABLED` defaults to `false`. Keep it false until Peshawar bootstrap and hardware acceptance are complete.

## Architecture

1. GitHub Actions builds an exact commit from `main` with ESP-IDF 5.5.3.
2. The protected signing and production environments publish an immutable
   `HIL_ONLY` package quarantined to one exact production-canary ESP MAC.
   `HIL_ONLY` is retained as the storage-state name for exact-target
   quarantine; it does not imply that the head-office runner has a physically
   attached device. National OTA remains disabled.
3. The exact-target production canary remotely proves signed-package
   acceptance, attendance continuity, reconnect recovery, terminal parity,
   durable queue preservation, and restored live operation for that exact SHA
   and package. Physical HIL remains an optional laboratory qualification when
   a directly attached rig exists; the head-office runner must never be
   falsely labelled as a physical rig.
4. The protected `firmware-production` environment promotes the same
   canary-tested bytes by removing the server-side quarantine marker. It never
   rebuilds, resigns, or replaces the package.
5. An administrator creates a per-zone production campaign after password step-up and typed confirmation.
6. ADD offers the release to one eligible ESP at a time in that zone.
7. The ESP downloads to the inactive OTA slot, checkpoints progress in encrypted NVS, verifies metadata and SHA-256, and switches the boot partition.
8. The new image must reconnect to ADD and receive first-boot confirmation before it marks itself valid. A crash, reset, or power loss before confirmation causes the bootloader to roll back.
9. ADD advances to the next device only after the current deployment succeeds. Failure or rollback pauses the campaign.

Offline devices remain pending indefinitely. They do not block normal attendance, and they are not skipped into an unsafe parallel rollout.

## Required GitHub configuration

Create these protected environments and require an authorized reviewer:

| Environment | Required configuration |
| --- | --- |
| `firmware-signing` | Authorized reviewers; access to the dedicated ADD Windows signing runner. Private keys are not GitHub secrets. |
| `firmware-production` | Variable `ADD_FIRMWARE_STORE_HOST_PATH`, pointing to a protected host directory mounted read-only at `/firmware` |
| `firmware-hil-peshawar` | Secret `OTA_HIL_RUNNER_COMMAND` on a runner labeled `self-hosted`, `zone-lite-hil`, `peshawar` |
| `firmware-hil-islamabad` | Secret `OTA_HIL_RUNNER_COMMAND` on a runner labeled `self-hosted`, `zone-lite-hil`, `islamabad` |

The three signing private keys are generated on the trusted ADD Windows runner and encrypted with Windows DPAPI `CurrentUser`. Their ciphertext, entropy, public keys, and manifest live under `%ProgramData%\StateLife\AttendanceDeviceDashboard\firmware-signing`, with inheritance disabled and access restricted to the runner identity, `SYSTEM`, and local administrators. Private PEM material must never enter ADD's database, containers, HTTP APIs, GitHub secrets, logs, or artifacts.

ADD needs only the manifest verification public key in `ADD_FIRMWARE_SIGNING_PUBLIC_KEY_PEM_B64`. The production host path is configured through `ADD_FIRMWARE_STORE_HOST_PATH`; Docker mounts it read-only.

Firmware assignments always use the explicit credential-free HTTPS origin in
`ADD_FIRMWARE_PUBLIC_BASE_URL`. Production locks this to
`https://autoattn.slichealth.com`; ADD never derives a device download URL from
reverse-proxy request headers.

## Signing-key custody

The authoritative key vault is created by the `Zone Lite signing key bootstrap` workflow after exact typed confirmation and protected-environment approval. It creates three independent RSA-3072 keys: key 1 is `ACTIVE`; keys 2 and 3 are `RESERVE`. The factory bootloader is signed by all three so their public digests are installed during first boot. Normal application and manifest releases are signed only by the active key.

DPAPI binds decryption to the dedicated Windows runner account. Preserve the ADD host's system-state backup, that account profile, DPAPI master keys, and the firmware-signing directory together. A file-only copy of the `.dpapi` blobs is not a usable disaster-recovery backup. Restore and test the protected runner identity in an isolated recovery exercise before bootstrapping additional zones.

The bootstrap workflow returns a one-day artifact containing only signed binaries, public keys, hashes, and the exact target MAC. The normal release workflow builds unsigned firmware on a hosted runner, then sends only that unsigned application to the ADD runner. The ADD runner decrypts the active key into a restricted temporary file, signs the application and release manifest, overwrites and deletes the temporary plaintext, and publishes only the signed package.

Changing the runner service account makes the existing DPAPI vault unreadable. Do not regenerate keys if a vault exists but cannot be opened; stop and restore the original account/profile. Silent regeneration would permanently split the fleet trust root.

## One-time physical bootstrap

Physical bootstrap permanently enables Secure Boot V2 and cannot be treated like an ordinary flash. Use a sacrificial ESP32-S3 of the exact deployed hardware revision first.

1. Back up the active signing key offline and verify recovery access.
2. Build Zone Lite 2.2.0 from the exact approved commit.
3. Sign the bootloader and application with the active Secure Boot V2 key.
4. Connect one Peshawar ESP directly and read its MAC address.
5. Run `provision_zone_lite.py` with `--signed-bootloader`, `--signed-app`, and `--confirm-secure-boot-for` set to that exact MAC.
6. Verify ordinary punches, queued delivery, reboot recovery, and device identity before disconnecting it.
7. Repeat one ESP at a time in Peshawar.
8. Leave Islamabad and all other legacy ESPs running their current firmware until someone is physically present to bootstrap them.

Never remotely enable Secure Boot, replace the partition table, or bootstrap an unknown device. A mismatched MAC confirmation must stop the provisioning operation.

### New ZKT devices start on the production release

The `Zone Lite signing key bootstrap` workflow's `production_release` input defaults to `latest`. It packages the newest AVAILABLE ZKT release from the ADD firmware store, byte for byte, instead of this commit's build. Releases with a `.hil-only.json` or `.diagnostic-only.json` marker are never used. You can also name an exact AVAILABLE version, or pass `none` to keep the old built image.

A production release alone does not boot cleanly on a never-used board. A 2.7.x or 2.8.x release also needs two things that a blank flash chip lacks:

- **A rollback predecessor in ota_1.** 2.7.x and 2.8.0 direct-upgrade builds start storage only when the other OTA slot holds a qualified predecessor. `storage_upgrade_init()` checks the exact application digests that `ug_direct_predecessor_matches()` lists (2.4.12, 2.5.2, 2.6.x, 2.7.2 and later). Without one, storage stops with `STORAGE_DIRECT_ROLLBACK_IMAGE_UNQUALIFIED`, the LED shows LOCAL_FAILURE (orange), and the device never confirms a later OTA. 2.8.1 and 2.8.2 also start storage when they are `VALID` and the other slot has no otadata entry the bootloader selects, as this path leaves ota_1 ([2.8.1](zone-lite-2.8.1-release.md)); the predecessor is written for every release.
- **An empty SPIFFS in the storage partition.** Zone Lite never formats storage (`format_if_mount_failed` is false), so a mount failure can never erase punches. Erased flash fails to mount with `-10025`, which puts the device in fail-safe mode with the same orange LED.

The workflow's `rollback_predecessor` input defaults to `2.5.2`. It is resolved from the same AVAILABLE-only ZKT list as `production_release`, and it must be older. `none` is accepted only together with `production_release=none`; a built image is flashed to factory only, so it is ignored there.

The build job also runs `tools/build_empty_storage_image.py`. It sizes the image from the build's storage partition and calls ESP-IDF v5.5.3's `spiffsgen.py` with `--page-size 256 --block-size 4096 --obj-name-len 32 --meta-len 4 --use-magic --use-magic-len`. The tool refuses a build whose generated sdkconfig uses other SPIFFS options. CI builds the same image and checks that it is byte-for-byte the bench-verified image.

`bootstrap-manifest.json` then carries three entries:

- `production_release`, with `boot_slot` `ota_0`.
- `rollback_predecessor`: release ID, version, Git SHA, image and application digests, and `slot` `ota_1`.
- `storage_image_sha256` and `storage_image_size`.

The signer copies the predecessor's exact signed image as `rollback-predecessor.bin` and the build's `storage-empty.bin`. It validates the predecessor like the production release (markers, signed manifest, family, layout, channel, image hash and size).

`flash_prepared_zone_lite.py` refuses a production package that is missing either file, or whose file hashes differ from the signed manifest. It then changes what it writes:

- It requires the partition table to have otadata at `0x17000`, factory at `0x20000`, ota_0 at `0x2A0000`, ota_1 at `0x520000`, and an 8 MiB SPIFFS storage partition at `0x7A0000`.
- It writes the exact production image to both factory and ota_0, and the predecessor to ota_1.
- It writes an otadata sector whose one valid entry (`ota_seq` 1, state VALID, ESP-IDF otatool CRC) selects ota_0.
- It writes the empty SPIFFS image to storage.
- It verifies every range with esptool's stub `verify_flash`, an on-chip MD5. A blank device is not in Secure Download Mode yet, so the stub can load. The `--no-stub` readback this replaces failed its CRC on the second application range of all three new boards on 29 Oct 2026, although the bytes were correct. It would also take about 15 minutes for the 8 MiB storage image. Packages without a production release keep the readback.

The device boots the published bytes from an OTA slot, as if they had arrived by OTA. 2.6.10 and later refuse to upgrade from an image running in factory, and ADD verifies a predecessor only in an OTA slot. With this layout the next production release reaches the device by an ordinary campaign, with no bridge and no per-device code.

This path was verified on hardware on 29 Oct 2026, on two new ESP32-S3 boards:

- Gujrat 01: `ac:27:6e:a4:ce:a8`
- Gujrat 02: `ac:27:6e:a4:4a:d8`

Both were bootstrapped with 2.7.8 in factory and ota_0. 2.5.2 was then written to ota_1 and the empty SPIFFS image to storage, byte for byte what this path now writes. Both showed the blue LED with storage ready, and the setup AP came up after about two minutes.

## HIL evidence contract

The site-owned rig command must exit successfully and write `ota-hil-evidence.json` with this shape:

```json
{
  "device_serial": "physical-device-serial",
  "firmware_sha256": "64 lowercase hexadecimal characters",
  "checks": {
    "baseline_attendance_preserved": true,
    "download_power_loss_resumed": true,
    "first_boot_power_loss_rolled_back": true,
    "new_image_confirmed": true,
    "identity_queue_preserved": true,
    "legacy_device_unaffected": true
  }
}
```

The rig must deliberately remove power during download and again during first boot. A simulated software reset is not sufficient evidence for the power-loss checks.

## Release procedure

1. Merge the firmware change to `main` only after normal CI is green.
2. Run `Zone Lite quarantined HIL candidate` with the exact main SHA, semantic
   version, and exact production-canary ESP MAC.
3. Confirm ADD shows the release as `HIL_ONLY`, national OTA remains disabled, and only that exact MAC is eligible.
4. Run one exact-target campaign for `ZONE-SWAT-01`, observe successful OTA,
   restored live capture, preserved terminal counts, and Oracle delivery for
   every resolvable attendance row, then close it with an audited
   `CANARY_ACCEPTED:` reason.
5. Run `Zone Lite production canary promotion` with the same SHA, version,
   accepted campaign, zone, and ESP MAC. This promotes the exact tested
   package without rebuilding or resigning it.
6. Approve the protected production environment only after checking its
   displayed SHA, version, image hashes, accepted campaign, and canary device.
7. Keep each subsequent campaign zone-scoped and start the next only after the
   preceding zone returns to its complete stable-operation contract.

Published versions are immutable. If a defect is found, revoke the release and publish a new version. Never replace a `.bin` or manifest under an existing version.

ZKT 2.7.1 and later platform images (2.7.x, 2.8.0 to 2.8.3) follow the
fleet path instead: `Zone Lite quarantined HIL candidate` publishes them
HIL_ONLY to an exact prefix of the signed nationwide 17
(`deploy/add/hil-targets-zkt-270.json`), the owner runs one-zone campaigns,
and `Zone Lite fleet-proven ZKT promotion` promotes the exact bytes to
AVAILABLE on field evidence. 2.8.2 may instead be published to an exact
ordered prefix of the three LHRCENTRAL ESPs, whose MB40-VL/ID terminals
return 49-byte attendance records (`deploy/add/hil-pins-2.8.2-lhrcentral.json`;
[2.8.2 release](zone-lite-2.8.2-release.md)); the published 2.8.2 may then be
extended to exactly KASUR-01 and PATTOKI-01 as well, by its reviewed marker
extension only. 2.8.3 (4096 terminal users) may
instead reach an exact ordered prefix of the FSDMAIN ESPs
(`deploy/add/hil-pins-2.8.3-fsdmain.json`; [2.8.3 release](zone-lite-2.8.3-release.md)). No other version and no ad hoc
list reaches an ESP outside the 17 as HIL.

## Campaign procedure

Campaigns are always per-zone. Creation requires a recent password step-up, CSRF protection, the typed zone name, and the typed firmware version.

1. Start with the exact `ZONE-SWAT-01` canary ESP.
2. Observe download, reboot, first-boot confirmation, normal punch ingestion, identity reconciliation, and queued-delivery recovery.
3. Wait through the agreed observation period.
4. Continue one zone-scoped campaign at a time from the central ADD backend.
5. Pause immediately on any failure, rollback, unexpected identity state, or attendance regression.
6. Update only devices that attest `OTA_READY`; legacy devices remain
   operational and are reported separately.
7. The preflight warns when an eligible ESP resets more than 0.5 times per
   online hour on its current firmware over 7 days, or has been up less than
   30 minutes since a reset ADD did not cause. Restarts ADD caused (an OTA's
   READY_TO_BOOT restart and what follows it, a dispatched `ESP_REBOOT`) are
   not resets. Starting the campaign then needs the owner's explicit override
   naming the preflight's `stability_warnings_digest`, so it covers exactly
   the warnings reviewed; it is recorded on each affected deployment and in
   the audit log. An ESP whose boots of the same release were interrupted
   twice (`TARGET_BOOT_INTERRUPTED_REPEATEDLY`) needs the same override. The
   nationwide rollout halts at such a zone unless its current pair is listed
   in `-ReviewedStabilityWarnings 'ZONE_ID=<stability_warnings_digest>'`
   (workflow input `reviewed_stability_warnings`, comma-separated pairs); the
   halt message prints the pair to review, and a warning that changes or
   first appears later halts again.

Do not convert a legacy device into an OTA campaign participant by editing the database. Eligibility must come from device capability attestation.

The rollback evidence, reset history and stability warnings read one ESP's
heartbeats by time through `ix_add_device_telemetry_connector_created`. The
deploy builds it only while `add_device_telemetry` is at most 512 MiB; on a
larger table create it beforehand, while ADD runs (it does not block
heartbeat inserts), and the migration then does nothing:

```text
docker compose -f docker-compose.add.yml exec -T postgres psql -U <ADD_POSTGRES_USER> -d <ADD_POSTGRES_DB> \
  -c "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_add_device_telemetry_connector_created ON add_device_telemetry (connector_id, created_at)"
```

Without it ADD works and the migration logs that command; those reads are
slower. If the index exists but is not valid (a concurrent build still
running, or one that was interrupted), the migration leaves it alone and
logs what to do: once `SELECT * FROM pg_stat_progress_create_index` shows no
build of it, run `DROP INDEX CONCURRENTLY IF EXISTS
ix_add_device_telemetry_connector_created` and then the command above.
Never start the deploy while that build is running if you can avoid it; the
deploy then simply runs without the index.

## Failure behavior

| Failure | Expected result |
| --- | --- |
| Power loss before or during download | Current application keeps booting; download resumes from its checkpoint. Once a download has written the other slot, a direct-role image before 2.8.1 (2.6.1-2.8.0) refuses storage from its next boot until the install succeeds (`STORAGE_DIRECT_ROLLBACK_IMAGE_UNQUALIFIED`: the partial image in its other slot is no qualified predecessor; MULTAN-02, [2.8.1](zone-lite-2.8.1-release.md)), so do not cancel such a download |
| 2.6.0-2.6.15 download stops (`DOWNLOAD_INCOMPLETE`, `DOWNLOAD_BEGIN_FAILED`) | Off by default: the deployment fails and the campaign pauses at once, as before. With `ADD_FIRMWARE_DOWNLOAD_RESUME_ENABLED=true` (enable it for a HIL first: the resume has not yet run on a device), and while the campaign is ACTIVE and the release offerable, the deployment stays active; ADD withholds the assignment for 2 min, then 10 min, and the ESP resumes the write (from its in-RAM byte count, or its journal's last checkpoint after a reboot). The third stop fails it with `DOWNLOAD_RETRIES_EXHAUSTED`, and so does the ESP's next poll once ADD has issued four assignments since the first stop (two resumed attempts, each re-sent once if its response was lost) or the 60 min resume window has closed, even when no heartbeat counted a stop in between (2.6.x polls only while no attempt runs); a re-offer not taken within 15 min of its backoff, or any re-offer more than 60 min after the first stop, fails it with `DOWNLOAD_RETRY_NOT_TAKEN` (on the ESP's next request or by the maintenance sweep, also when the ESP reset or went offline); an admission refusal, a pause, a cancel, a revoke, a campaign paused by any other path or the switch turned off fails it with `DOWNLOAD_RETRY_WITHDRAWN`. Each pauses the campaign. Targets with their own return evidence (journal bridges, 2.7.0, the 2.6.24+ recovery images, 2.7.6), every other version and every other error still fail and pause at once. A grant of a failed, cancelled or rolled-back deployment downloads nothing |
| Corrupt or truncated image | SHA-256 or image validation fails; current slot remains active; campaign pauses |
| Power loss after setting the boot partition | Bootloader starts the candidate; missing confirmation causes rollback |
| Candidate crashes on first boot | Bootloader rolls back; ADD records `ROLLED_BACK`; campaign pauses. A direct-role image before 2.8.1 that it returns to then refuses storage (`STORAGE_DIRECT_ROLLBACK_IMAGE_UNQUALIFIED`, orange LED, DEGRADED) until a later image installs; 2.8.1 and later accept the rolled-back slot ([2.8.1](zone-lite-2.8.1-release.md#rollback)) |
| 2.6.0-2.6.15 ESP: candidate reset in under 5 min with no failure report | `ROLLED_BACK` `TARGET_BOOT_INTERRUPTED` with rollback evidence, whether heartbeats or the ESP's own `BOOTLOADER_ROLLBACK` report show the return first (also for a reset seconds after the target's boot report); campaign pauses; only the owner's step-up "Retry same target" adds one new attempt. Its dialog shows the ESP's reset history, stability warnings and current storage and queue state; the retry also resumes the campaign's other pending deployments, which the owner confirms explicitly. Storage I/O faults that the ESP's earlier boots reported in the last 14 days are shown as an `ESP_STORAGE_IO_FAULT_HISTORY` warning that needs the owner's override, like the stability warnings. It is refused while the campaign was paused for another reason (a failure or rollback never overwrites the owner's pause reason, and a cancelled campaign stays cancelled), while the ESP reports storage I/O faults on its current boot, and after two interrupted boots of one release on one ESP (a new campaign then needs the owner's override). Returns to 2.4.12 or 2.5.2 are never retried this way (owner decision 6), nor 2.7.6 |
| ADD unavailable | Attendance capture and local queue continue; OTA waits |
| ESP offline | Deployment remains pending indefinitely |
| Legacy ESP polls old endpoints only | Existing behavior is unchanged |
| Release revoked | No new assignment or download grant is issued |

## Key rotation

ESP32-S3 Secure Boot V2 permits a controlled multiple-key lifecycle. Rotation must be a dedicated, HIL-tested release and never an incidental application change.

1. Generate and escrow the next RSA-3072 key offline.
2. Introduce its public digest only through a physically and cryptographically reviewed process.
3. Sign a transition release according to Espressif's supported key-rotation procedure.
4. Complete per-zone canaries before broader rollout.
5. Revoke an old key only after every reachable device has proven the new trust path and an incident review approves revocation.

## Recovery

If ADD or its firmware store is lost, restore the database and immutable firmware directory from backups. The optional GitHub release is a disaster-recovery copy, not the live distribution endpoint. Verify `SHA256SUMS`, the manifest signature, and the image hash before republishing.

If a device repeatedly rolls back, leave it on the known-good image. Do not force the failed version. Collect its ADD deployment events, serial logs, reset reason, current partition, image hash, and HIL comparison before preparing a new release.
