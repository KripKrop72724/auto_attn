# Public device status page and API

`https://attendancedevices.slichealth.com/status` shows management whether each attendance device
is **Online** or **Offline**, since when, and for an Offline device why, in plain words. It needs no sign-in, and neither does its API, so
other systems such as APEX dashboards can use it.

## What Online and Offline mean

- **Online**: the device's attendance is reaching ADD. Devices the dashboard shows as degraded or
  online with warnings are Online here too.
- **Offline**: ADD cannot receive the device's attendance. Either the ESP is not connected, or the
  ESP is up but cannot read its terminal: unreachable for more than 5 minutes, failing its checks,
  or no terminal bound. A connected Hikvision terminal whose attendance is not switched on yet is
  Offline too, because ADD takes no attendance from it.

An Offline device's "since" is when its attendance stopped. That is its last contact, or when its
terminal was lost. For a Hikvision terminal failing its checks, it is the terminal's last delivery
(last stream message or successful check), because that state changes every few seconds. While a
device stays offline, better evidence can move "since" earlier, but never before ADD last saw the
device online.

## Why a device is Offline

Each Offline device shows a short reason written for people who know nothing about the system.
The page shows the heading and the sentence; the API also gives a fixed `reason_code`.

| `reason_code` | Heading | Sentence | When |
| --- | --- | --- | --- |
| `no_internet` | No internet | The device may be switched off, or the internet at this place is not working. | The ESP is not connected to ADD. |
| `machine_not_responding` | Machine not responding | The attendance machine may be switched off or its cable unplugged. | The ESP is up but its terminal has been unreachable for more than 5 minutes. |
| `machine_records_changed` | Machine records changed | The attendance machine's saved records have changed, for example after a reset, so it needs to be checked. | A Hikvision terminal's records no longer match (`HIK_SOURCE_CHANGED`). |
| `machine_settings_wrong` | Wrong machine settings | The attendance machine's password or settings do not match, so its attendance cannot be read. | `HIK_AUTH` or `HIK_CONFIGURATION`. |
| `machine_problem` | Machine problem | The attendance machine is not giving its attendance properly, so it needs to be checked. | Any other terminal check failure. |
| `not_set_up` | Not set up yet | No attendance machine has been linked to this device yet. | The ESP is registered but has never connected to ADD, or no terminal is bound. |
| `attendance_off` | Attendance not switched on yet | The machine is connected, but its attendance is not taken in yet. | A Hikvision terminal whose attendance policy is not enabled (`PUT /api/v1/devices/{id}/hikvision-policy`). Its events are stored and are taken in after it is enabled. |

The reason is the latest one seen while the device looked offline, so a terminal whose state
flickers keeps its reason. Right after an ADD restart, a device that is coming back online has
no reason for up to a minute; the page then says "Coming back online."

A change shows only after it holds for 2 minutes (to Offline) or 1 minute (back to Online). This
way an ESP reconnect, a planned terminal restart or an ADD restart does not make a device flicker or
reset its "since". The settings are `ADD_PUBLIC_STATUS_OFFLINE_GRACE_SECONDS` and
`ADD_PUBLIC_STATUS_ONLINE_GRACE_SECONDS`.

Devices whose name starts with `LF` are State Life **Life** zone devices. All others are
**Health**. Names are shown in plain words: `LF-ZONE-BLD9-03` is "Building 9 · Device 3",
`LF-ZONE-G&PBLD8-01` is "Group & Pension Building 8", `ZONE-SLICTOWER-13FL` is
"SLIC Tower · 13th Floor" and `ZONE-SWAT-01` is "Swat". A device number shows only where a place
has several devices. No two devices of one zone have the same name: where one code is on two boards,
or two codes name one place, the later board takes the next free number; its `code` stays as it is.
Places whose code does not say their name are listed in `LOCATIONS` in `device_names.py` and
`deviceNames.ts`. Spare connectors are not listed. The naming rule lives in
`apps/add_backend/zk_add/device_names.py`, so the signed-in dashboard's device names
and Life/Health tags are the same as this page's.

## API

Every endpoint is read-only, needs no credentials and allows any origin. Add `?zone=life` or
`?zone=health` to any of them to get one zone only.

| Endpoint | Use |
| --- | --- |
| `GET /api/public/v1/status` | JSON snapshot. Suits APEX REST data sources and polling. |
| `GET /events/public/v1/status` | Server-sent events. An `event: status` frame carries the full snapshot whenever anything changes, and again every 30 seconds. |
| `wss://…/api/public/v1/status/ws` | WebSocket. Each text message is the full snapshot, sent on every change and every 30 seconds. |

ADD refreshes the snapshot every 10 seconds. At most 200 live connections (event streams plus
WebSockets) are served at once; beyond that, the event stream answers 503 with `Retry-After` and
the WebSocket closes with code 1013.

The page itself says **Live** while its figures are fresh. After 45 seconds without news it asks the
JSON endpoint, and it opens a new event stream when the old one is closed or stays silent. When the
figures are older than two minutes, it says so above the numbers and the running times stop. It counts
with ADD's clock (the `Date` of the JSON answer), so a wrong clock on the viewer's computer changes nothing.

```json
{
  "updated_at": "2026-10-24T11:30:00Z",
  "total": 20,
  "online": 15,
  "offline": 5,
  "zones": [
    {"zone": "life", "name": "Life", "total": 6, "online": 2, "offline": 4},
    {"zone": "health", "name": "Health", "total": 14, "online": 13, "offline": 1}
  ],
  "devices": [
    {
      "name": "Building 9 · Device 3",
      "location": "Building 9",
      "unit": "Device 3",
      "zone": "life",
      "code": "LF-ZONE-BLD9-03",
      "status": "offline",
      "since": "2026-10-21T10:17:52Z",
      "reason_code": "machine_not_responding",
      "reason": "Machine not responding",
      "reason_detail": "The attendance machine may be switched off or its cable unplugged."
    }
  ]
}
```

- `status` is `online` or `offline`. `since` is when that status began, in UTC.
- `code` is the device's name in ADD. `name` is the plain-words name the page shows; `location` and
  `unit` are its two parts (`unit` is null when only the place is shown).
- `reason_code`, `reason` and `reason_detail` say why an Offline device is offline (see the table
  above). They are null for an Online device.
- Devices are sorted by zone (Life first) and then by name.

The snapshot holds names and statuses only: no addresses, serial numbers, firmware, users or
attendance.
