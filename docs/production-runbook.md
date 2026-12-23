# Production deployment, rollback, and operations

## Server contract

The production host is the Windows machine carrying the repository self-hosted Actions runner.
Docker publishes:

- dashboard: `0.0.0.0:8095` → `https://attendancedevices.slichealth.com`;
- API/device gateway: `0.0.0.0:8096` → `https://autoattn.slichealth.com`.

PostgreSQL and Redis remain on the private Compose bridge. The TLS reverse proxy must preserve
WebSocket upgrade headers and forward `X-Forwarded-Proto`. `deploy/add/Caddyfile.example` documents
the domain mapping.

## One-time runner preparation

From an elevated PowerShell on the server:

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\add\grant-runner-docker-access.ps1
```

Confirm the runner service is running as `NT AUTHORITY\NETWORK SERVICE`, that this SID is a direct
member of `docker-users`, Docker Desktop/service is running, and the runner can execute
`docker info`. Restart the runner after group membership changes.

Allocate at least 48 GB RAM and 24 logical CPUs to Docker itself, and enough RAM for ADD's
container memory limits plus 4 GB (about 60 GB at the default sizes). The deployment preflight
rejects a smaller Docker VM/engine allocation even when the Windows host has spare capacity.

Create the production environment outside the checkout. Preferred path:

```text
C:\ProgramData\StateLife\AttendanceDeviceDashboard\config\add.env
```

Alternatively configure repository variable `ADD_ENV_FILE` with an absolute protected path, or
encrypted secret `ADD_ENV_FILE_CONTENT` for initial bootstrap. The deploy script persists the
validated copy under ProgramData with ACLs limited to SYSTEM, Administrators, and NETWORK SERVICE.
For an existing environment that predates automatic onboarding, configure the repository secret
`ADD_FLEET_ROOT_SECRET` separately. The runner injects only that value into the protected file and
preserves the existing PostgreSQL and PII secrets. Configure the `add-production` environment
secrets `ADD_ORDS_USERNAME` and `ADD_ORDS_PASSWORD`; every deployment injects those approved Oracle
credentials into the protected file so a stale host copy cannot silently restore an obsolete
verifier.
Employee repair additionally requires the separate `add-production` environment secrets
`ADD_ATTENDANCE_REPAIR_ORDS_USERNAME` and `ADD_ATTENDANCE_REPAIR_ORDS_PASSWORD`. The deployment
rejects reuse of the connector pair and probes the ADD-only capability route before preview can
remain enabled.
The optional `ADD_ADMIN_PASSWORD_HASH` repository secret similarly enforces the approved Argon2id
administrator verifier without placing the password in the workflow or checkout.
Zone Lite 2.5.0 COMM Key management additionally requires the `add-production` environment secret
`ADD_COMM_KEY_SECRET_FERNET_KEY`. Generate and escrow it separately from `ADD_PII_FERNET_KEY`; the
deployment rejects key reuse. Keep repository variables `ADD_COMM_KEY_MANAGEMENT_ENABLED` and
`ADD_COMM_KEY_REVEAL_ENABLED` false until the corresponding staged release gates are approved.

Required values are listed in `.env.add.example`. Generate unique random PostgreSQL, lookup, fleet,
and ORDS secrets; generate the Fernet key using `Fernet.generate_key()`; store only an Argon2id hash
for the administrator password. `ADD_ADMIN_COOKIE_SECURE` must remain true and the public device URL
must be `wss://autoattn.slichealth.com/device/v2/stream`. Single-quote env values—especially the
Argon2id hash—so Compose does not interpret dollar delimiters. The deployment script canonicalizes
the protected copy and rejects values that cannot be represented safely.

## CI and release gate

**ADD CI** is required before deployment. It enforces:

- repository consolidation and State Life palette contract;
- current-worktree Gitleaks scan;
- Python lint, 28+ backend/firmware contracts, PostgreSQL migration and drift check, package build;
- dashboard tests, TypeScript compile, and optimized build;
- encrypted-NVS ESP-IDF 5.5.3 build;
- Compose config, image build, migrations, independent UI/API health, and full-stack smoke test.

**Deploy ADD** is triggered only by successful main CI and deploys `workflow_run.head_sha`, never a
moving branch. A manual dispatch may name an exact SHA.

If repository visibility must temporarily be public for the self-hosted Actions billing/runner
arrangement, the release operator must use this fail-safe order:

1. delete obsolete Actions runs and artifacts;
2. record that the repository is private;
3. change visibility to public immediately before the tested push/dispatch;
4. wait for ADD CI, Deploy ADD, and public verification to finish;
5. restore private visibility in a `finally` operation even when CI/deploy fails;
6. query the repository API and record proof that `visibility=private`.

The workflow intentionally does not grant itself repository-administration permission.

## Transactional deployment

`deploy/add/deploy.ps1` performs the following without printing environment values:

1. verifies checkout SHA and required production settings;
2. makes a read-only authenticated `raw-captures/check` request from the ADD host;
3. protects `C:\ProgramData\StateLife\AttendanceDeviceDashboard` ACLs;
4. backs up the previous protected env and tags all current application images;
5. starts durable dependencies and writes a binary-safe PostgreSQL custom-format dump;
6. validates Compose, pulls bases, and builds the exact checkout;
7. starts the stack and waits for Compose health, API readiness, and independent UI health;
8. repeats the authenticated membership probe inside the running API container, using the exact
   environment visible to the worker;
9. records commit, Alembic revisions, image IDs, env hash, and backup path—never secrets;
10. keeps fourteen days of local backups.

An Ubuntu runner then verifies TLS and both public domains. A deployment is reported successful only
when both authenticated Oracle gates and the local/public application checks pass.

## Automatic rollback

If build, migration, startup, or local health fails, the script stops the new UI/API. If Alembic
changed, it terminates application sessions, recreates the database, and restores the pre-deploy
dump. It retags the prior UI/API images, starts them with `--no-build`, and checks readiness. The
workflow still reports failure, making the rollback visible.

If no prior complete image set exists, a failed first deployment is stopped rather than pretending
to be rolled back. Manual recovery uses the dump and release metadata in:

```text
C:\ProgramData\StateLife\AttendanceDeviceDashboard\backups
C:\ProgramData\StateLife\AttendanceDeviceDashboard\releases
```

Never run Alembic downgrade for the protected-data contract revision; restore its paired backup.

## Routine verification

### Availability and incident diagnostics

The dashboard page is served by Nginx independently of the API. A visible login page followed by a
slow or `504` login therefore means the API path on port `8096` is stalled or unavailable; it does
not prove the application is healthy. The API container health probe separately checks event-loop
liveness, synchronous request-thread availability, and dependency readiness. After three
consecutive liveness failures it terminates the wedged API process, and the
Compose `unless-stopped` policy starts a clean process. A database or protected-provisioner
readiness failure marks the API unhealthy but does not create an API dependency restart loop.
An isolated `add-watchdog` watches the Docker health state of PostgreSQL, Redis, provisioner
process liveness, and Nginx and restarts a service after Docker's own bounded health retries
declare it unhealthy. Configuration readiness remains separate so a deliberately disabled
provisioner cannot create a restart loop. API process recovery remains liveness-only inside its
own probe. None of this helps when Docker itself is dead or the server runs out of memory: that is the
job of the [server guard](../deploy/server-guard/README.md), which runs outside Docker, sends the emails
and makes the nightly backup. The watchdog has no network interface and no application secrets. Its Docker socket
mount grants host-engine control by necessity; no application container receives that mount, and
the Compose contract test enforces that boundary.

Production defaults cap PostgreSQL at 32 GB, ADD API at 16 GB, the protected provisioner at
4 GB, Redis at 2 GB, the web container at 1 GB, and the stack watchdog at 256 MB (see
[Database capacity](#database-capacity)). These are ceilings, not reservations.
Configure Docker Desktop/Engine with at least 48 GB RAM, 24 logical CPUs, and adequate free disk.
The containers have no per-service CPU cap, so ADD may use the available Docker CPUs whenever it
needs them. The Windows server's physical RAM and cores do not help ADD if Docker's own VM/resource
ceiling is smaller. The API intentionally remains one Uvicorn worker because connector WebSocket
ownership is process-local; do not increase `--workers` until Redis-backed connection ownership
and event fan-out are implemented.

At the first slowdown, before manually restarting containers, run this from the deployed checkout
in an elevated PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\add\collect-diagnostics.ps1 -Hours 24
```

The command discovers the protected ProgramData environment, creates
`add-diagnostics-<UTC timestamp>.zip`, and does not copy the environment file. It includes bounded,
redacted container logs; restart, OOM and health state; Docker/host resource pressure; relevant
Docker events; endpoint timing; PostgreSQL connection/wait summaries, table sizes and outbox
counts; and the GitHub Runner/Docker/Caddy service states. Attach that ZIP to the incident. If the
protected environment is stored elsewhere, pass its exact path with `-EnvironmentFile`.

Slow HTTP requests emit `ADD slow request` with path, duration, status and request ID. Event-loop
stalls emit `ADD event loop lag detected`. PostgreSQL logs lock waits without enabling general SQL
statement logging; container log rotation prevents diagnostics from filling the Docker disk.

After every release, verify:

- the expected Zone Lite firmware version is reported after any required physical flash;
- the ADD-reported firmware version exactly matches the ESP-IDF serial boot descriptor;
- any required full truth cycle ends with ORDS `status=200 ok=true`, durable ADD reconcile enqueue,
  zero blocked/skipped identities, and `complete=true`;
- a complete user refresh has populated raw-record fingerprints before editing a legacy user whose
  displayed user ID contains replacement question marks;
- the target UID, terminal user count, and terminal attendance count are unchanged before retrying
  a failed legacy-record edit.

Employee attendance repair has independent dark-launch gates and an Oracle/downstream deployment
ceremony. Both gates remain false by default. Do not enable execution based on a successful generic
ORDS membership probe: first complete the inventory, unique-event-UID, ADD-only authentication,
operation replay, daily-flag, downstream stale-identity-removal, and controlled 1/10/50 punch
gates in the [Attendance blocked-punch review and ORDS release runbook](attendance-repair-runbook.md).

```text
http://127.0.0.1:8095/health/ui
http://127.0.0.1:8096/health/ready
https://attendancedevices.slichealth.com/health/ui
https://autoattn.slichealth.com/health/ready
```

Then sign in, select a live connector, confirm live log movement, ZKT time sampling, user snapshot,
attendance filters, alert rendering, and next restart. Do not perform a user write until the device
is certified writable and the snapshot is complete.

The Fleet view exposes the backend ORDS backlog plus retrying, identity-blocked, and quarantined
counts. Delivery is claimed in small bounded batches with limited concurrency. Payload-level `400`,
`413`, and `422` responses are preserved as quarantined events so one poison row cannot block later
attendance; transport, authorization, endpoint, throttling, and server failures remain durably
retryable. ADD stores only a redacted failure category and HTTP status in its alert details, never an
ORDS response body or CNIC. Identity-blocked counts come from the immutable attendance ledger because
those rows intentionally do not enter the ORDS outbox until identity is repaired. The database permits
only one open alert per connector and condition code; repeated observations update that alert rather
than flooding the operations queue.

The Historical identity backlog separates deleted-user evidence from exact orphaned event cohorts.
An orphaned cohort is operator-actionable only when every preserved row has the same valid terminal
user ID, no linked device-user record, and either the same non-empty UID or one exact normalized
terminal name for legacy rows that predate UID capture. Its SHA-256 group token versions the complete
event membership and status. Saving authoritative HR
evidence requires an exact service-number match, compatible name, typed confirmation, audit reason,
and administrator re-authentication; any concurrent change makes the request stale. ADD creates only
a deleted identity tombstone. The preserved rows stay held; an administrator sends them by hand from
Attendance with the password, after confirming the name and CNIC shown for the person who has left. It never creates or changes a live
terminal user. Missing UIDs without one stable name, missing names without a UID, multiple names,
linked identities, malformed user IDs, duplicate active CNIC claims, and identity reuse remain
fail-closed. At ingestion, neither a current user nor a tombstone may supply a
CNIC unless both the terminal user ID and UID match exactly; user-ID reuse alone is never accepted.
When an older blocked row already carries one durable `device_user_id` that still points to an
active, conflict-free user with missing CNIC, ADD labels it `ACTIVE_USER_ENRICHMENT` and routes the
operator to the normal certified user-edit command. A verified terminal write then enriches every
row linked to that exact device-user record and requeues it; no historical alias is created.

Firmware-reported Oracle receipts are hints, not final delivery proof. ADD places every such event in
`FIRMWARE_RECEIPT_UNVERIFIED`, checks up to 500 immutable event UIDs at a time through
`raw-captures/check`, and promotes only Oracle-present rows to `ACKED_CHECK`. A missing UID is
automatically returned to `PENDING`, its provisional confirmation fields are cleared, and the
preserved event is delivered through the normal idempotent outbox. A membership-check outage leaves
the row visibly unverified with bounded backoff. Late firmware receipts cannot downgrade an
`ACKED`/`ACKED_CHECK` row. This audit also consumes legacy `ACKED_FIRMWARE` rows after deployment, so
historic false acknowledgements become self-repairing as soon as the Oracle route is available.
ADD also rechecks every independently confirmed UID at least once per day. A transient recheck
failure retains the last known proof while exposing a retrying membership state; if Oracle reports
the UID missing, ADD clears the stale confirmation and requeues its immutable event automatically.

`raw-captures/check`, `raw-captures`, and `raw-captures/reconcile` must accept the same approved ADD
credential. The canonical `SLIC_ZKT_TRUTH_API` stores only uppercase SHA-256 password digests. If a
legacy single-verifier Oracle deployment returns `200` from `check` but `401` from package-backed
endpoints, run `deploy/add/oracle/20260728_unify_raw_capture_auth.sql` while authenticated as the
owning schema. If the package is already the valid non-destructive dual-verifier version but the
approved ADD credential receives `401` from `raw-captures`, run
`deploy/add/oracle/20260728_allow_add_auth_non_destructive.sql` after replacing its two ADD
placeholders locally. That migration preserves both installed verifiers, adds a third SHA-256-only
ADD verifier, refuses unexpected package shapes, validates compilation, and restores the original
package body automatically on failure. Re-running the same substituted migration is idempotent.
If `raw-captures` is still a large legacy inline handler rather than a package wrapper, run
`deploy/add/oracle/20260728_route_live_capture_through_package.sql`. It backs up the exact handler,
requires the known legacy insert/delete/hash shape, replaces only its ORDS source with the
non-destructive `post_live` wrapper, verifies the installed metadata, and restores the original
handler automatically on failure. The migration performs no attendance table DML. Afterward, verify
membership and package-backed delivery with the same approved credential, then allow the preserved
outbox to drain. Do not start OTA while package-backed delivery returns `401`.

If package-backed live inserts return `ORA-00001` for
`UK_HR_RAW_ATTN_ONE_CHECKIN` or `UK_HR_RAW_ATTN_ONE_CHECKOUT`, run
`deploy/add/oracle/20260728_recompute_live_daily_flags_non_destructive.sql`. The package migration
inserts new normal punches with false/false flags, locks only affected employee-days, clears their
prior flags, then recomputes the earliest check-in and latest check-out across the complete stored
day in the same transaction. It never deletes attendance. Compilation or source-invariant failure
restores the exact prior package body. Verify with a known missing preserved event, then require the
ADD retry count to drain to zero before OTA.

Every deployment records credential-free DNS, TCP 443, and `OPTIONS` reachability from the Windows
runner host, the resolved Oracle destination addresses, the runner's public egress address, `OPTIONS`
reachability from the running API container, and boolean proxy-presence signals. The probe never sends
credentials or prints a response body. It is warning-only because a route outage must not roll back an
otherwise healthy ADD release. A degraded route remains visible as `ORDS_DELIVERY_FAILED`; queued
attendance is retained and retried with bounded backoff while network routing is repaired.

The earlier authenticated membership probes are different: they send the configured credentials
only to the canonical internal Oracle endpoint, submit one synthetic event UID, perform no table
DML, validate the bounded response contract, and never print a credential or response body. An HTTP
authorization failure is release-blocking and triggers the normal transactional rollback.

Interpret deployment probe results in this order:

- `DNS probe=OK` with `TCP 443 probe=ERROR_TIMEOUT` and both proxy booleans `False` means the
  production host or its upstream firewall/ACL is blocking outbound TCP 443. Permit the Windows host
  and Docker NAT network to reach `eclaim2.slichealth.com:443`, then rerun the deployment probe. Do not
  rotate ORDS credentials for this condition.
- `selected route=OK` with zero Windows ORDS block candidates and working general public egress
  narrows that timeout to the upstream outbound route. A nonzero candidate count is only a local
  firewall lead because application- and service-scoped block rules can share `Any:443`; inspect the
  matching rule locally without publishing rule names or network topology in CI logs.
- If both internal host and container probes return `HTTP_200` for `local.slichealth.com` while the
  public host times out, ADD uses the validated internal hostname. Keep remotely deployed Zone Lite
  devices on the public hostname unless their own route evidence requires otherwise. The deployment
  script canonicalizes the protected ADD environment to this internal endpoint so an older environment
  file cannot silently restore the unreachable public route.
- A successful host probe with a failed container probe points to Docker NAT or container-specific
  egress policy.
- HTTP `401`/`403` means transport is working and authentication should be checked without logging
  credentials or response bodies.
- HTTP `400`/`413`/`422` applies to individual payloads; ADD quarantines those rows and continues with
  newer attendance.

### Database capacity

Sizing for the production Docker VM (62.6 GB RAM, 48 logical CPUs), which also runs the rest of the
stack, about eight small unrelated containers and image builds:

| Setting | Default | Override (repository variable / `.env.add`) |
| --- | --- | --- |
| PostgreSQL container memory | 32 GB | `ADD_POSTGRES_MEMORY_LIMIT` |
| PostgreSQL `/dev/shm` (parallel query) | 4 GB | `ADD_POSTGRES_SHM_SIZE` |
| `shared_buffers` | 8 GB | `ADD_POSTGRES_SHARED_BUFFERS` |
| `effective_cache_size` | 24 GB | `ADD_POSTGRES_EFFECTIVE_CACHE_SIZE` |
| `maintenance_work_mem` | 2 GB | `ADD_POSTGRES_MAINTENANCE_WORK_MEM` |
| `work_mem` | 32 MB | `ADD_POSTGRES_WORK_MEM` |
| `max_connections` | 200 | `ADD_POSTGRES_MAX_CONNECTIONS` |
| ADD API container memory | 16 GB | `ADD_API_MEMORY_LIMIT` |
| API database pool / overflow | 40 / 40 | `ADD_DATABASE_POOL_SIZE` / `ADD_DATABASE_MAX_OVERFLOW` |
| API pool wait | 10 s | `ADD_DATABASE_POOL_TIMEOUT_SECONDS` |
| Forced-release punches per ORDS batch (0 pauses them) | 8 | `ADD_ORDS_FORCED_BATCH_SIZE` |
| Forced-release Oracle checks in parallel | 8 | `ADD_ORDS_FORCED_CONCURRENCY` |

`effective_cache_size` is only a planner hint. The container's page cache counts against its
memory limit, so the hint stays below 32 GB rather than describing the whole VM. Fixed settings in
`docker-compose.add.yml`: up to 16 parallel workers (4 per query), SSD costs
(`random_page_cost=1.1`, `effective_io_concurrency=200`), JIT off, 8 GB `max_wal_size`, six
autovacuum workers every 15 s with a 2000 cost limit, `pg_stat_statements`, I/O timing, and logs for
statements over 2 s (never their parameters), temporary files over 16 MB, and lock waits.
PostgreSQL gets 180 s to stop cleanly and 120 s to start before its health check counts.

Worst case at these defaults: 8 GB shared buffers + six autovacuum workers (at most 1 GB each) +
80 pool connections using a few `work_mem` each stays well inside 32 GB. ADD still runs a single
Uvicorn worker, so the pool of 40 + 40 is the whole API's database concurrency; it must leave at
least 20 of `max_connections` free for backups, restore checks, migrations and operators, and
`deploy.ps1` refuses a deployment that does not.

To change a value, set the repository variable of the same name (for example
`ADD_POSTGRES_SHARED_BUFFERS=6GB`). The deploy job passes it to `deploy.ps1` only as
`ADD_DEPLOY_POSTGRES_SHARED_BUFFERS`, which validates the format (PostgreSQL sizes `kB`/`MB`/`GB`,
Docker sizes `m`/`g`/`mb`/`gb`, whole numbers otherwise) and writes it into the protected
`.env.add`. Never add a raw `ADD_POSTGRES_*` name to the workflow environment: Compose prefers the
process environment, even an empty value, to `.env.add`. A protected environment that still holds
the sizes shipped before November 2026 (`16g`, `2gb`, `4GB`, `12GB`, `1GB`, API `8g`, pool
`20`/`20`/`5`) has those exact values dropped on the next deployment so the defaults above apply;
any other value there is kept until a repository variable overrides it. Changing a PostgreSQL
setting recreates the PostgreSQL container during the deployment's first step, before the backup:
up to about 3-5 minutes of database downtime (a clean stop of up to 180 s, then startup or crash
recovery), during which devices keep their punches and retry uploads. A rollback after a failed
deployment restarts PostgreSQL again with the previous sizes. Schedule the first deployment of a
sizing change outside punch peaks.

`deploy.ps1` also adds up every service's rendered `mem_limit` and refuses a deployment whose total
is more than Docker's memory minus 4 GB (the defaults total about 55 GB), so a smaller Docker VM
cannot pass the 48 GB floor and then leave the OOM killer to pick PostgreSQL. The stack watchdog
restarts an unhealthy container with that container's own stop grace period when it is longer than
the watchdog's 30 s default, so PostgreSQL also gets its 180 s clean stop there.

Migration `20261105_0061` adds three small dashboard indexes
(`ix_add_ords_outbox_last_attempt_at`, `ix_add_attendance_held_received`,
`ix_add_attendance_unacked_id`), lowers the autovacuum thresholds of `add_attendance_events`,
`add_ords_outbox` and `add_terminal_record_manifest` to 2% (analyze 1%), and creates the
`pg_stat_statements` extension. Indexes are built with `CREATE INDEX CONCURRENTLY` within a 90 s
budget (60 s per index), so attendance keeps flowing. A build that runs out of time or cannot get
its lock within 5 s is cancelled and its half-built index removed; ADD runs without it and the
API log names the command (`Run while ADD is up: ...`). Run that command from `psql` in the
PostgreSQL container while ADD is up. An index already present but not valid is never touched by
the migration; check `pg_stat_progress_create_index`, and once no build of it is running, run the
logged `DROP INDEX CONCURRENTLY IF EXISTS ...` and then the `CREATE INDEX CONCURRENTLY ...`.

To see the slowest statements after a busy period:

```sql
SELECT calls, round(total_exec_time) AS total_ms, round(mean_exec_time) AS mean_ms, left(query, 120)
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 20;
```

### Device WebSocket channel

Each Zone Lite device holds one WebSocket to `/device/v2/stream`. On connect ADD pushes the
identity catalog, source coverage and active commands, then processes the device's messages one at
a time, in arrival order, sending each ACK only after its transaction commits. A reader task keeps
reading the socket from the moment it is accepted, through that push and through every
transaction, into a queue bounded at 32 messages or 2 MiB. Nothing is ever dropped: a full queue
only pauses reading until processing catches up, and `queue_full` in the session line below counts
how often that happened. Before this, uvicorn stopped reading whenever a message arrived while ADD
was busy, so pongs went unread and a long transaction looked like a dead device.

When a socket closes, the message being processed always finishes (its ACK can no longer be
delivered). What happens to messages still queued depends on how it closed:

- After an orderly close, nothing else starts: ADD superseded the socket (`4001`) or interrupted it
  for a HIL run (`1013`), uvicorn shut down (`1012`) or timed out the keepalive, or the device sent
  a close frame. This is what the former receive loop did, because its next receive or ACK failed.
- After an abrupt drop (no close frame either way), the queue is still processed, as the former loop
  processed what uvicorn had buffered, but only until a newer session registers for the connector.
  A device that reconnects never has its old session's backlog committed alongside its new one.

Messages left unprocessed stay unACKed and the device replays them; replays are recognised by
sequence and receipt. A replaced session also never sends anything through the connector hub to
its successor's socket: not its bootstrap catalog, coverage or commands, and not the command flush
after its last committed heartbeat.

uvicorn runs with `--ws-ping-interval 20 --ws-ping-timeout 60`. A device that is uploading its full
user snapshot cannot answer pings until the upload ends, so the pong deadline must outlast a slow
upload; a peer that really is gone is now noticed after at most about 80 s, and a device that
reconnects earlier simply supersedes its old session. `docker-compose.add.yml` and the image CMD
also pass `--ws zk_add.ws_protocol:DiagnosticWebSocketProtocol`, which only adds logging. The
rollback override repeats the ping flags but deliberately not `--ws`, because an older image does
not contain that module. Keep the three launch commands in sync; a unit test enforces it.

A database fault never drops a device socket. During authentication the handshake is refused for
the device to retry; the connect bootstrap is retried twice within the session and otherwise closed
with `1013` (a session never runs without its identity catalog); a failure to record a rejected
message still answers the device with `MESSAGE_REJECTED`; and a failure after a committed message's
ACK is logged without reporting that message as rejected. Look for `ADD device stream ...`,
`ADD could not record a rejected envelope` and `ADD follow-up after a committed envelope failed`.

These fault paths now end with a close frame (`1013` when the database stays unavailable through
the bootstrap retries, `1011` for any other bootstrap or internal failure) where an escaping
exception used to drop the TCP connection without one. Firmware 2.7.3 and later reconnects after
either in 30 s. Earlier firmware (2.4.12, 2.5.2, 2.6.15 and 2.7.2) has no reconnect on a close
frame: its WebSocket task ends, and the heartbeat task restarts the transport after
`ADD_TRANSPORT_RECOVERY_MS` (45 s, checked every 15 s), so those devices need 45-60 s instead of
30 s to come back after one of these faults. Close frames ADD already sent before this change
(deploy `1012`, keepalive `1011`, HIL `1013`) behave the same way on that firmware.

Every session end emits one `ADD device session ended` line, for example:

```text
ADD device session ended connector_id=... end=keepalive_timeout close_code=1005 reason=-
duration_seconds=81.6 drain_seconds=0.0 startup_seconds=3.1 in_flight_type=- in_flight_seconds=-
since_last_message_seconds=62.0 since_wire_data_seconds=0.4 messages_in=2 bytes_in=9311
messages_out=17 bytes_out=81240 processed=2 unprocessed=0 undelivered=0 queue_peak_messages=1
queue_peak_bytes=8702 queue_full=0 slowest_type=heartbeat slowest_seconds=0.2
keepalive_timeout=true ping_rtt_seconds=0.412 reader_error=-
```

It is one line in the log; this example is a device that was still uploading a large message
when its pong deadline expired. `duration_seconds` runs from accept to the end of the session: the
moment the TCP connection was lost (as uvicorn saw it), or else the moment ADD learned the session
was over. `drain_seconds` is the time from that end to the log line: the message in flight
finishing, any backlog processed after an abrupt drop, and cleanup, which waits for the database.
The session therefore ended at the line's timestamp minus `drain_seconds`; use that, not the
timestamp itself, for reconnect gaps. `in_flight_seconds` and the `since_*` fields are measured
at that end too. `in_flight_*` names the message being processed when the session ended
and how long it had run; `since_last_message_seconds` is the time since the last complete message;
`since_wire_data_seconds` is the time since any bytes arrived, including part of an unfinished
upload; `unprocessed` messages were received but abandoned unACKed (the device replays them);
`undelivered` counts replies that found the socket already closed. `ping_rtt_seconds` is the last
server ping round trip. Fields read `-` when unknown, for example `keepalive_timeout` under the
rollback image. No line ever carries a token, a payload or a reason sent by the device.

When uvicorn closes a socket because no pong arrived, the protocol also logs
`ADD WebSocket keepalive timeout` with `read_paused`, `bytes_since_ping` and
`seconds_since_data`. Messages that take at least `ADD_SLOW_REQUEST_SECONDS` (default 2 s) log
`ADD slow device message` with the executor wait and the transaction time separately.

Reading a reconnect storm (correlate with the device's `ADD_RECONNECTED` logs and its heartbeat
RSSI; `read_paused` and `bytes_since_ping` come from the matching keepalive line):

| Session end | Meaning |
| --- | --- |
| `end=keepalive_timeout`, `read_paused=true` | ADD was not reading: check `queue_full` and `ADD slow device message`. |
| `end=keepalive_timeout`, `bytes_since_ping` above 0 | The device was sending, usually its full user snapshot, and could not answer pings for 60 s: a slow or lossy path to that site. |
| `end=keepalive_timeout`, `bytes_since_ping=0` | Nothing arrived for the whole deadline: the device or its path went silent, often after an abort whose TCP close never reached ADD. |
| `end=connection_lost` | The TCP connection dropped. Zone Lite drops a failed send without a close frame, so its 5 s send-stall abort looks like this. |
| `end=superseded` (`4001`) | The device reconnected before ADD noticed the old socket had died: a device-side abort. |
| `end=server_close` | ADD closed it; `close_code` and `reason` say why (`4400` too large, `4403` wrong connector, `1013` HIL interruption or database unavailable, `1011` delivery or internal failure). |
| `end=closed` | Any other close code: a close frame from the device, or an operator-started HIL interruption (`1013`). |
| `end=server_shutdown` (`1012`) | API restart or deploy. |
| `in_flight_seconds` of 20 s or more at any end | ADD itself was slow; check the matching `ADD slow device message` line. |

## Alert response

| Alert/state | Immediate action | Do not do |
| --- | --- | --- |
| ADD does not open at all, or an email "[ADD server] ..." arrived | Read the email. The [server guard](../deploy/server-guard/README.md) repairs a dead Docker by itself within minutes; if it gives up, follow "When Docker stays dead" there | Do not run `wsl --shutdown`, reset Docker, or restart Windows as a first try |
| ESP offline | Check branch power/internet; retain queued commands | Do not repeatedly restart ZKT |
| ZKT flapping/retry wait | Observe next retry and last good time; check LAN/power | Do not probe port 4370 manually in a loop |
| Duplicate serial quarantine | Find duplicate physical/config mapping; keep both read-only | Do not override write block |
| Duplicate user CNIC | Open Identity Review. If HR confirms one employee has multiple terminal records, use the audited same-employee resolution; otherwise correct the wrong CNIC on the specific user | Do not infer equality from the last digits of a CNIC, incomplete punch history, or name similarity alone; never delete punches |
| Partial/truncated snapshot | Wait for stable complete snapshot; inspect logs/memory | Do not create/edit/delete users |
| Admin revoke overdue | Keep command active; restore terminal reachability; verify privilege 0 | Do not grant a second lease |
| ORDS backlog | Check the configured ADD ORDS route/TLS/auth; preserve flash queue | Do not erase connector storage |
| Command retrying | Read pre/postcondition and ZKT state; allow bounded retry | Do not issue duplicates |
| Terminal clock drift | Confirm ESP SNTP, then controlled terminal correction | Do not alter stored punches |

## Twenty-four-hour observation gate

For the first production connector and after protocol changes, retain a 24-hour observation record:

- ESP online percentage and reconnect count;
- ZKT state transitions, flap quiet periods, and connection attempts per hour;
- live punches versus terminal count delta and reconcile outcome;
- ADD/ORDS outbox high-water marks and oldest age;
- command/lease results and any overdue revoke;
- heap low-water mark, resets, watchdogs, and flash journal recovery;
- scheduled restart slot completion exactly once per slot;
- public UI/API availability and database backup success.

Acceptance requires no lost/duplicate attendance, no tight retry loop, no unexplained ESP reset, no
unrevoked privilege, and bounded recovery after each simulated/observed outage.
