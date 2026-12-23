# Server guard

On 22 December 2026 the ADD server ran out of memory. Docker's own backend died, and ADD was down for
17 minutes until a person noticed it. These scripts run on the server **outside Docker**, so they still
work when Docker is dead. They tell people early, repair Docker by themselves, and make sure there is
always a proven backup.

They never change ADD, its containers or its data, and they only watch the dialysis job.

## What runs

Everything lives in `C:\ProgramData\StateLife\ServerGuard` and runs from the Windows Task Scheduler.

| Task | When | What it does |
|---|---|---|
| `StateLife Server Guard` | every minute, as SYSTEM | Looks at Docker, ADD, memory, disks, the attendance boxes, the dialysis job, the backup and the sign-in of the Docker user. Sends the emails and starts the repair. |
| `StateLife Docker Repair` | only when the guard starts it, as the signed-in Docker user | Makes sure that Docker is really dead, closes what is left of it, and starts Docker Desktop again. |
| `StateLife ADD Nightly Backup` | 01:30, as SYSTEM | Backs up the ADD database, restores the backup once into a throwaway database as proof, copies it to a second computer, and removes old backups. |

The emails are sent by a small Google script (`relay/`) in the owner's Google account. The guard reports
to it every 5 minutes. When the reports stop for 15 minutes, Google sends an email by itself. That is
the only alarm that still works when the whole server is off or has no internet.

Google cannot open ADD to check it: the network lets nobody in from outside Pakistan. The server cannot
open its own public address either. So the guard counts how many attendance boxes are connected. They
are all over the country and use the same way in as everybody else.

## What the guard may do by itself

- **Start Docker again**, when Docker *and* ADD have not answered for three minutes and the Docker user
  is signed in: at most 3 times in 6 hours, at least 15 minutes apart. After that it asks for a person.
- **Start a stopped part of ADD again**, when it has been stopped for 5 minutes and no update is running.
- **Free the file memory that Docker holds**, at 86% memory use and at most every 30 minutes. This stops
  nothing.

It never restarts Windows, never signs anybody in, and never deletes Docker data. It never runs
`wsl --shutdown`: the Linux system `Ubuntu` beside Docker has live services of its own. Only Docker
Desktop keeps that system awake, so the repair holds it open while Docker is closed. Whoever closes
Docker Desktop by hand should do the same first: `wsl -d Ubuntu --exec sleep 3600` in a second window.

Docker and the dialysis job run only while the Docker user is signed in. **When you leave the server,
close the remote window. Do not sign out.** After a restart of Windows somebody must sign in as that user.

## When Docker stays dead

The guard says so in an email after its last try. These steps brought ADD back on 22 December 2026 in
about two minutes. Sign in to the server as the Docker user and open Windows PowerShell twice, **not** as
administrator.

1. In the first window, keep the Linux system beside Docker awake. Leave this window open:

   ```powershell
   wsl.exe -d Ubuntu --exec sleep 3600
   ```

2. In the second window, close what is left of Docker Desktop and start it again:

   ```powershell
   $session = (Get-Process -Id $PID).SessionId
   Get-Process | Where-Object { $_.SessionId -eq $session -and $_.ProcessName -match '^(Docker Desktop|com\.docker\..*|docker)$' } | Stop-Process -Force
   wsl.exe --terminate docker-desktop
   Start-Process 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
   ```

3. Wait two minutes, then open <http://127.0.0.1:8096/health/ready> on the server. ADD starts by itself
   with Docker. The attendance boxes keep their records while ADD is away and send them afterwards.

Never run `wsl --shutdown`, never choose "Reset to factory defaults" or "Clean / Purge data" in Docker
Desktop, and do not restart Windows as a first try: the dialysis job runs there too, and nothing starts
again before somebody signs in.

## Planned work

Tell the guard first, or it will send emails and may repair what you are working on. It forgets the
note by itself when the time is over (at most 12 hours).

```powershell
C:\ProgramData\StateLife\ServerGuard\bin\maintenance.ps1 -Minutes 60 -Reason 'Windows updates'
C:\ProgramData\StateLife\ServerGuard\bin\maintenance.ps1 -Off
```

An ADD deployment needs no note: the guard sees it.

## Looking and testing

In an administrator PowerShell window:

```powershell
C:\ProgramData\StateLife\ServerGuard\bin\guard.ps1 -DryRun     # shows every check, changes and sends nothing
C:\ProgramData\StateLife\ServerGuard\bin\guard.ps1 -SendTest   # sends one test email
C:\ProgramData\StateLife\ServerGuard\bin\backup.ps1 -DryRun    # checks everything a backup needs
Start-ScheduledTask 'StateLife ADD Nightly Backup'             # a full backup now, takes 1 to 2 hours
```

Logs are in `C:\ProgramData\StateLife\ServerGuard\logs`, those of the repair in `...\repair`.

## Install or update

Copy this folder to the server and run, in an administrator PowerShell window:

```powershell
.\install.ps1 -RelayUrl 'https://script.google.com/macros/s/<id>/exec'
```

The address is needed only the first time. It is a secret: whoever knows it can send emails to the
owner through it. It belongs into `config\guard.json` on the server and nowhere else.

An update keeps the settings. The new scripts are checked and tried first; when the new guard does not
start, the old version is put back. `uninstall.ps1` removes the tasks and keeps all files and backups. After
that, delete the two triggers of the Google script as well, or it keeps reporting that the server is silent.

**The second computer for the backups** needs a shared folder that a Windows user of that computer may
write to. Store its login once; it can only be read again on this server:

```powershell
.\set-offsite-login.ps1 -OffsiteDir '\\<computer>\<share>'
```

**The Google script:** the first lines of `relay/Code.gs` say how to set it up.

**If the database becomes much smaller on purpose**, for example after old telemetry was deleted, the
next backup is refused, because half the size usually means missing data. Set the number `bytes` in
`state\backup-status.json` to `1` and start the backup again.

## Restoring a backup

> Every night proves that the newest backup can be restored completely. The commands of steps 3 to 6
> run in every test on GitHub, on a small database with the same names. The swap on the live server
> itself was never done, so do it with a second person.

1. A backup is useless without the keys in
   `C:\ProgramData\StateLife\AttendanceDeviceDashboard\config\add.env`
   (`ADD_PII_FERNET_KEY`, `ADD_PII_LOOKUP_KEY`): the CNICs in the database are encrypted with them.
   They are not part of the backup. **Keep a copy of that file in a safe place outside this server.**
2. Find the newest good backup in
   `C:\ProgramData\StateLife\AttendanceDeviceDashboard\backups\nightly`, or on the second computer.
   Files that end in `.partial` were never proven, and neither were files from a run by hand with
   `-SkipRestoreProof`.
3. Tell the guard, and stop the parts of ADD that write to the database:

   ```powershell
   C:\ProgramData\StateLife\ServerGuard\bin\maintenance.ps1 -Minutes 360 -Reason 'restoring the ADD database'
   $add = 'attendance-device-dashboard'
   docker stop "$add-add-watchdog-1" "$add-add-api-1" "$add-add-provisioner-1"
   ```

4. Restore into a **new** database beside the old one (about an hour):

   ```powershell
   docker cp <backup file> "$add-postgres-1:/tmp/restore.dump"
   docker exec "$add-postgres-1" createdb -U add_service -T template0 attendance_devices_new
   docker exec "$add-postgres-1" pg_restore -U add_service -d attendance_devices_new -j 4 --exit-on-error /tmp/restore.dump
   docker exec "$add-postgres-1" vacuumdb -U add_service -d attendance_devices_new --analyze-only -j 4
   docker exec "$add-postgres-1" rm /tmp/restore.dump
   ```

   The line with `vacuumdb` must not be left out: a restored database knows nothing about its own data
   yet, and ADD would be very slow.

5. Swap the names. The old database stays, so this can be undone:

   ```powershell
   docker exec "$add-postgres-1" psql -U add_service -d postgres -c 'ALTER DATABASE attendance_devices RENAME TO attendance_devices_old'
   docker exec "$add-postgres-1" psql -U add_service -d postgres -c 'ALTER DATABASE attendance_devices_new RENAME TO attendance_devices'
   ```

6. Start ADD again, check it, and end the note for the guard:

   ```powershell
   docker start "$add-add-api-1" "$add-add-provisioner-1" "$add-add-watchdog-1"
   C:\ProgramData\StateLife\ServerGuard\bin\maintenance.ps1 -Off
   ```

7. What happened after the backup is missing in ADD. Attendance that had already reached Oracle is still
   there. Read the attendance machines completely again from ADD to bring the missing records back.

If the names of the database or its user were changed, `docker inspect` of the postgres container shows
them (`POSTGRES_DB`, `POSTGRES_USER`).

## What this does not solve

- Everything still runs on one server with one set of disks. A dead server means ADD is down until it is
  repaired. The second copy of the backup only saves the data.
- Nobody signs in after a restart of Windows by itself. The guard sends an email about it.
- When the internet line of the server is down, the guard cannot send. Google then reports the silence.

## Tests

`.github/workflows/server-guard.yml` runs all tests in Windows PowerShell 5.1, the version on the
server, including a real install, update and uninstall. By hand:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests\test-guard.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tests\test-backup.ps1
node tests/test-relay.mjs
```

Two more tests refuse to run anywhere but on a GitHub runner: `tests\test-install.ps1` registers real
tasks, and `tests/test-restore-guide.ps1` runs the commands of "Restoring a backup" with Docker.
