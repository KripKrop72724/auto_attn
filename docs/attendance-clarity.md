# Attendance clarity release: contract

Owner order, 11 Dec 2026. One release, classic screens first (served at `/`), the newer
screens (`/new`) kept working. This file is the contract between the parallel tracks:
names, meanings and file ownership. If something here is wrong against the code, fix the
code to the intent and say so in your report; do not silently pick another name.

## 1. What the owner asked for

1. No hiding of CNICs anywhere in ADD (done in the foundation commit this release starts from).
2. Attendance page: filters that are exact and combine in every useful way, several
   devices at once, fast search with intelligent suggestions, and a much better, fluid screen.
3. Punches like "Ali Raza-900001234567" (CNIC now on the synced user) must be released
   automatically, and every held punch of that kind must be recognised and released.
4. "Why N punches were skipped" must be understandable to a layman: why a punch is held and
   what to do now.
5. One click "select all" in the review section when forcing punches to ORDS.

## 2. Facts from production (read on 11 Dec 2026, read-only)

* 337,170 punches are held (`BLOCKED_IDENTITY` or `WAITING_FOR_SNAPSHOT`). About 249,000
  have no CNIC on the machine user at all, about 60,000 have no matching machine user,
  about 420 are CNIC conflicts, 52 are unresolved duplicate CNICs.
* About 26,500 held punches of 310 people on 19 machines have a saved NAME, no saved CNIC,
  and exactly one active machine user who now has a CNIC. The row says "CNIC on synced
  user", but the filter, the one-click release and the automatic release all ignore them,
  because `unknown_synced_cnic_expression()` required an empty `display_name`.
  All are punch-time state `NONE` (no CNIC on record at punch time; the CNIC was added
  later). 22,588 are LF-ZONE-MIRPUR-01 history (Hikvision), Sep 2024 to Nov 2026.
* The owner's case: saved name "Ali Raza-900001234567" (12 digits: the machine name field
  cut the CNIC), today's user "Ali Raza" with CNIC 90000-1234567-x. Two blockers:
  (a) never selected (named punch), (b) `names_differ` says the names differ, so even if
  selected the automation would not decide.
* How the saved name compares with today's name for those 310 people (punch counts):
  same name 17,800; same letters with spaces removed 811; written shorter (cut off, a
  word dropped, an initial for a word, e.g. "Sohail Afzal" / "Sohail Af", "Muhammad Imran
  Khan" / "Imran", "Muhammad Arsalan Aziz" / "MArsalanAziz") 6,328; really different or a
  spelling variant 142 (27 people). The "really different" group contains true ID reuse
  (two unrelated names), so the name check must stay.
* The attendance list with `ords_status=BLOCKED_IDENTITY&limit=500` takes 0.7 to 8 s per
  page in production. `q` is a leading-wildcard ILIKE over the whole table.

Never copy real employee names or CNICs into the repository. Tests use invented names of
the same shape.

## 3. Decisions

### 3.1 One rule for "CNIC on synced user" (foundation commit)

`attendance_cnic_link.py`:

* `synced_cnic_available_expression()`: no CNIC saved with the punch AND exactly one
  active, present machine user for the punch's `(zkt_device_id, user_id)` AND that user has
  a CNIC. Any delivery status. This is the row label rule.
* `held_synced_cnic_expression()`: the above AND `ords_status IN
  UNKNOWN_SYNCED_HELD_STATUSES` AND `oracle_confirmed_at IS NULL`. The saved name no
  longer matters. This is what the filter, the counts, the one-click release and the
  automatic release use.
* `unknown_synced_cnic_expression` stays as an alias of `held_synced_cnic_expression`
  (query parameter `unknown_synced_cnic` and the function name are pinned by callers and by
  `scripts/check_frontend_openapi_contract.py`).
* `cnic_not_linked_expression()` unchanged in meaning.

Plain name on screen for this class: **"Held · CNIC on synced user"** (the old words
"Unknown identity" are wrong for a named punch). A held punch with no saved name still
shows "Unknown identity" as the person when no machine user name is available.

### 3.2 Same person, written differently (track B2)

`attendance_release_safety.names_differ(saved, current, *, current_cnic=None)` returns
False (same person) when any of these holds, else True:

* R1 equal after today's normalisation (unchanged), or equal letters once spaces and
  punctuation are removed ("Rashid Mehmood" / "rashidmehmood").
* R2 CNIC digits in the name: a trailing run of 6 or more digits, with or without a
  separator before it ("Ali Raza-900001234567", "asif3740512345671", "Asif 37405-1234567-1";
  an "S" shift marker before the digits is allowed), is removed from each name before
  comparing. Safety condition: let `d` be the digits removed from a name. When
  `current_cnic` is known and `current_cnic` does not start with `d[:13]`, the names
  differ (those digits are another person's CNIC, a mistyped one, or not a CNIC at all: a
  person decides). When `current_cnic` is not known the digits are simply ignored. The
  digits never become a CNIC and `identity.py` parsing does not change.
* R3 written shorter (after R2 removed any digits): let `T` be the letters-only tokens of
  the name with more letters and `s` the letters-only compact string (no spaces) of the
  other name; `s` needs at least 4 letters. Same person if `compact(T)` starts with `s`, or
  if `s` can be cut into pieces where each piece is a prefix of a different token of `T`,
  taken in order (tokens may be skipped), and at least one piece has 4 or more letters.
  The same: "Sohail Afzal" / "Sohail Af" (cut off), "Adnan Qureshi" / "Adnan",
  "Muhammad Imran Khan" / "Imran", "Muhammad Irfan" / "MIrfan" ("m" + "irfan"),
  "Mumtaz Ahmed" / "MumtaAhmed". Different: "Muhammad Ali" / "M.Ali" (no piece of 4
  letters), "Faisal Hayat" / "Kamran Azam", "Amoos Gill" / "Amous" (spelling), "Kamal" /
  "Akmal", "Ijaz Khan" / "Ejaz". Spelling variants are deliberately left to a person.
* Empty or missing saved name: never differs (unchanged).

Amended after the review of 11 Dec 2026 (track B2 fix, agreed by the owner the
same day; details in `docs/attendance-release-rules.md` section 1):

* R3: when deciding whether a cut-off or a piece is long enough (4 letters),
  count only letters inside words of the longer name that are NOT common name
  words (`attendance_release_safety.NAME_COMMON_WORDS`: muhammad, mohammad,
  muhammed, mohammed, mohd, md, m, abdul, syed, hafiz, malik, sheikh, shaikh,
  ghulam, chaudhry, chaudhary, choudhry, chaudary, rana, raja, mian, haji,
  khan, shah, ali, ahmed, ahmad, hussain). The "Muhammad" at the start of a
  word typed run together ("MuhammadAsif") does not count either. Reason: on
  24-byte terminals ADD itself cuts today's name to 10 bytes (8 for a shift
  worker) when it writes the CNIC, so the roster says "Muhammad A" or
  "Muhammad", which is "written shorter" than every Muhammad's name. Every
  example above keeps its answer. Now different: "Muhammad Asif" /
  "Muhammad A", "Muhammad Tariq" / "Muhammad", "Hafiz Muhammad Tariq" /
  "Hafiz Muha", "Chaudhry Mushtaq" / "Chaudhry M", "Imran Khan" / "Khan",
  "Mehmood Khan" / "M Khan", and the three pairs the builder had accepted:
  "Muhammad Usman" / "Muhammad", "Muhammad Imran Khan" / "Muhammad Khan" and
  "M.I.Khan". Measured on production on 11 Dec 2026: 8 people (44 punches)
  move from automatic to "needs your decision" (group `DECIDE`).
* R3: a piece never runs across a space or punctuation of the shorter name. Every
  boundary between two words of the shorter name (as `_name_words` splits it, a change from
  small to capital letters included) is also a boundary between two pieces ("MIrfan" is
  "m" + "irfan", "MumtaAhmed" is "mumta" + "ahmed"). Inside a word typed all in small or all
  in capital letters a piece may end only after a whole word of the longer name or a single
  initial ("mirfan", "imtiazakbar"), so "SheikhAli", "sheikhali", "AbdulAtif" and "HajiSha"
  are different from "Sheikh Khalid", "Abdul Latif" and "Haji Ishaq", and "mumtaahmed" is
  left to a person. The plain cut-off (`compact(T)` starts
  with `s`) is unchanged. Reason (safety check of 11 Dec 2026): run together, "Sheikh Ali"
  is "shei" + "khali", the start of "Sheikh Khalid", so a different person with the same
  first word was "written shorter" and released automatically. Every example above keeps its
  answer. Now different: "Sheikh Khalid" / "Sheikh Ali", "Abdul Latif" / "Abdul Atif",
  "Saleem Malik" / "Saleem Ali", and against ADD's own cut of today's name "Haji Ishaq" /
  "Haji Sha" (a shift worker "Haji Shahid") and "Sheikh Hamid" / "Sheikh Ami" ("Sheikh
  Amir").
* A name saved with the punch while today's user has no name at all: differs
  (nothing to compare is not "the same").

`NAME_DIFFERS` keeps its meaning and every consumer keeps using it: `quick_decisions`
(the automation decides `CURRENT` for `NONE` only without it), the dialog grouping, the
evidence tokens. The live snapshot proof in `service.py` (exact name equality) is NOT
changed in this release.

Volume: about 24,900 punches become automatic, about 140 stay for a person. Pacing and
back-pressure are unchanged (batch 50, 5 s, 1,500 in flight).

### 3.3 Retry rules (track B2)

* New nullable column `retry_from` (timestamptz) on `add_unknown_identity_auto_release`,
  migration `20261211_0066_auto_release_retry` (revision id at most 32 characters, down
  revision `20261204_0065_cnic_change`). The migration sets `retry_from = now()` and clears
  `scan_head_id`, `scan_cursor_id`, `scan_idle_until`, `idle_head_id`, so the first pass
  after this deploy checks every held punch again at once. The cutoff everywhere becomes
  `max(now - retry_hours, retry_from)`.
* `POST /api/v2/unknown-identity-auto-release/retry-skipped` body `{idempotency_key}`
  (CSRF, no password; audited like the drain): sets the same fields. Button "Check skipped
  punches again now".
* Skips that fix themselves (`SOURCE_CHANGED`, `CNIC_CHOICE_STALE`, `AUTO_RELEASE_PENDING`,
  `ALREADY_DELIVERING`, `TERMINAL_NEWEST_RECORD_UNCONFIRMED`, `PUNCH_TIME_CNIC_DIFFERS`)
  do not wait 24 h: they are eligible again on the next pass.
* One bad punch must not stall the releaser: on an unexpected exception from a batch, retry
  it one punch at a time and record the failing punch as tried.

Amended after the review of 11 Dec 2026 (track B2 fix):

* A skip that fixes itself is checked again on the next pass, but a punch is skipped that
  way at most 3 times in a retry window. Some such skips never clear (a stopped force
  release is the punch's latest approval); the punch is then saved with the releaser's own
  code `STILL_WAITING` (group `TECH`) and waits the retry window like any other skip.
* When every punch of a batch of 5 or more fails, nothing is recorded as tried and the
  error is raised (a fault in the checks, not in one punch).

### 3.4 Skip groups and plain words (track B2 backend, track F2 classic words)

Every skip or review code belongs to exactly one group. The backend owns the grouping
(`attendance_hold_reasons.py`, new: `GROUP_OF: dict[str, str]`, `group_of(code)`, unknown
codes are `TECH`; it also holds the plain sentence per code used by the status answer).
Do NOT add keys to `attendance_direct_ords.REASONS` and avoid new `RecoveryError` codes:
both are scanned by `scripts/export_word_codes.py`, and every new key forces new words in
the newer screens (`apps/add_frontend/src/words/`), which another track owns. If a new
`RecoveryError` code is unavoidable, list it in your report so the integrator regenerates
the code lists and adds the words.

| Group | Meaning for the operator | Codes |
|---|---|---|
| `DECIDE` | You can release these now: open them, select all, send | `CNIC_CHOICE_REQUIRED`, `PUNCH_TIME_CNIC_HELD_BY_OTHER` |
| `HR` | Ask HR who punched, then release them by hand with the "HR confirmed" tick (3.6) | `CNIC_CONFLICT` |
| `FIX` | Fix the person in Users first, then ADD sends them by itself | `IDENTITY_CONFLICT_UNRESOLVED`, `CNIC_MISSING`, `UNKNOWN_USER` |
| `WAIT` | Nothing to do: ADD tries again by itself | `SOURCE_CHANGED`, `CNIC_CHOICE_STALE`, `AUTO_RELEASE_PENDING`, `ALREADY_DELIVERING`, `TERMINAL_NEWEST_RECORD_UNCONFIRMED`, `PUNCH_TIME_CNIC_DIFFERS` |
| `NEVER` | Can never be sent, kept for the record | `CLOCK_INVALID`, `TIME_IMPOSSIBLE`, `INVALID_EVENT_UID` |
| `DONE` | Already handled another way: not counted as skipped | `SUPERSEDED`, `AUTO_RELEASED`, `ALREADY_CONFIRMED` |
| `TECH` | Needs a technical check | everything else (`PREVIOUS_POST_UNCERTAIN`, `PUNCH_TIME_RECORDS_TOO_MANY`, `PUNCH_TIME_CNIC_UNREADABLE`, `PUNCH_TIME_NAME_MISSING`, `SOURCE_MISSING`, ...) |

`GET /api/v2/unknown-identity-auto-release` `progress` changes (additive; old keys stay):

* `skipped_by_reason[]`: each entry `{code, reason, count, group}`. `reason` is never a
  title-cased code: every code gets a sentence. Counts only punches that are STILL held and
  not confirmed (join the event), and leaves out group `DONE`.
* `skipped_groups`: `[{group, count}]` in the order DECIDE, HR, FIX, TECH, NEVER, WAIT (zero
  counts omitted). `skipped_total` = sum of these.
* `needs_review`: only punches whose automatic approval ended `NEEDS_REVIEW` AND that are
  still not confirmed by Oracle.
* `retry_from`: ISO time or null.
* Top level (added after the review of 11 Dec 2026): `hr_confirmed_release_allowed`,
  false when the deployment turned the "HR confirmed" release (3.6) off; the screens then
  must not send the operator to the HR tick for the `HR` group.
* Stored item text and `_reason`'s fallback for stored text stay as they are (pinned by
  `tests/unit/test_attendance_words.py`).

Classic words live in `apps/add_frontend_classic/src/features/holdReasons.ts` (track F2
owns the content; the foundation commit creates the file with the types below and plain
first-draft words):

```ts
export type HoldGroup = 'DECIDE' | 'HR' | 'FIX' | 'WAIT' | 'NEVER' | 'TECH' | 'DONE'
export type HoldAction = 'SHOW_PUNCHES' | 'OPEN_USERS' | 'NONE'
export interface HoldWords { group: HoldGroup; title: string; why: string; todo: string; action: HoldAction }
/** Words for one skip / exclusion code; unknown codes get the TECH words. */
export function holdWords(code: string | null | undefined): HoldWords
export interface HoldGroupWords { group: HoldGroup; title: string; summary: string; todo: string; action: HoldAction; actionLabel: string }
export function holdGroupWords(group: HoldGroup): HoldGroupWords
/** What the ledger should show when a panel button is pressed. */
export interface HoldListTarget { skip?: string; review?: boolean }
```

Wording rules for classic: short sentences, no code names, say "punch", "machine", "ADD",
"Oracle"; each reason answers "why is it held" and "what do I do now" in one sentence each.

### 3.5 Attendance list API (track B1)

`GET /api/v1/attendance`: every existing parameter keeps its name and meaning. Additions:

| Parameter | Meaning |
|---|---|
| `q` | Person-aware. Split on whitespace; every word must match; `%`, `_`, `\` are literal. A word matches the name saved with the punch, the current name of the machine user for the punch's `(zkt_device_id, user_id)`, the user ID (exact, or prefix when 3+ characters), or the UID (exact). A value of exactly 13 digits (dashes or spaces allowed) matches by CNIC instead (see `cnic`). Must stay fast: resolve words against `add_device_users` first (small table), then match events by `(zkt_device_id, user_id)` pairs OR saved name. |
| `cnic` | Exact 13 digits. Now matches the CNIC saved with the punch, OR the punch's machine user holding that CNIC today, OR the captured CNIC hash. |
| `person` | Repeatable, `"<connector_id>:<user_id>"`: punches of that user ID on that machine (the machine's backup and replaced boards included, as `device_id` does). OR-ed. Max 50. |
| `identity` | Repeatable, OR-ed: `saved` (CNIC saved with the punch), `synced` (`synced_cnic_available_expression`), `held_synced` (`held_synced_cnic_expression`, same as `unknown_synced_cnic=true`), `not_linked` (`cnic_not_linked_expression`), `named`, `unnamed` (name saved with the punch or not). |
| `punch`, `source` | Now repeatable (one value keeps working). |
| `manual` | `only` or `exclude` (sends a person approved; what the automatic release sent does not count). `forced=true` stays an alias of `only`. |
| `auto_release_skip` | Repeatable, OR-ed: a group key in lower case (`decide`, `hr`, `fix`, `wait`, `never`, `tech`, `any`) or an exact code. Punches still held whose latest automatic-release attempt inside the retry window was skipped with a code of that group / that code. |
| `auto_release_review` | `true`: punches whose automatic approval ended `NEEDS_REVIEW` and that Oracle has not confirmed. |
| `after` | Only rows with `id > after` (cheap live refresh; no cursor needed). |

Behaviour fixes: a bad `from_time` / `to_time` answers 422, not 500; an unknown
`device_id` in a multi-device request is skipped, not 404 (a single unknown one still 404s);
contradictory combinations simply return nothing but must not error.

Row additions (additive): `identity_link`: `"SAVED" | "SYNCED" | "NOT_LINKED"` from the same
SQL expressions as the filters (so label and filter can never disagree); `person_name`: the
name to show for the punch (saved name, else approved identity name, else the machine
user's current name, else null) and `person_name_source`: `"PUNCH" | "APPROVAL" |
"MACHINE_USER" | null`; `auto_release`: `null` or `{status: "SKIPPED" | "NEEDS_REVIEW",
code, group, at}` for the latest automatic attempt on a punch that is still held.
`direct_ords_identity.current_cnic` already exists from the foundation.

New routes (same filter parameters as the list, shared builder in new module
`attendance_list.py` so list, count and ids can never disagree):

* `GET /api/v1/attendance/count` -> `{count, capped}`; counts at most 10,001 rows under a
  short statement timeout; `capped: true` means "10,000+". On timeout answer
  `{count: null, capped: true}`, never 500.
* `GET /api/v1/attendance/ids` -> `{event_ids, truncated}`: matching punches Oracle has not
  confirmed, newest first, at most 5,000 ids.
* `POST /api/v1/attendance/suggest` body `{q}` (2 to 100 characters; POST so a typed CNIC
  never lands in an access log) ->
  `{people: [{connector_id, device_name, zone_name, user_id, display_name, cnic}],
    devices: [{connector_id, display_name, zone_name}]}`; at most 8 people and 6 devices,
  best match first (exact, then prefix, then contains); people come from the machine user
  lists (all words must match name / user ID; 13 digits match the CNIC exactly; 4 to 12
  digits match `cnic_last4` suffix or a user ID); spare and removed boards and backup copies
  are left out as `people_read.search_people` does. `cnic` is the formatted full CNIC.

Performance budget: the list with any filter answers in under 1 s for a first page on the
production size (1.1 M events, 337 k held). Use id windows over the held partial indexes
for the correlated identity filters (the pattern of `_scan` in
`attendance_unknown_auto_release.py`), never a correlated sub-select over the whole table.
A `pg_trgm` index is allowed only if the `create_all` / `alembic check` trap described in
the attendance-api map is handled and the index is built CONCURRENTLY in a budgeted
migration; prefer not to need it. If B1 needs a migration it is `20261211_0067_...` with
down revision `20261211_0066_auto_release_retry` (B2 owns 0066; do not create two heads).

### 3.6 Direct ORDS (track B2 backend, track F2 classic)

* `GET /api/v2/attendance-direct-ords?exclude_automatic=true` leaves out the automatic
  releaser's runs (default false, old behaviour).
* `POST /api/v2/attendance-direct-ords` answers 503 `ADD_BUSY` with a retry hint when the
  scheduler lock is busy, like quick release does.
* Identity hints (`direct_ords_identity`) gain `current_name` (the machine user's name).
* Preview rows gain `name_check`: `"SAME" | "SHORTER" | "DIFFERENT" | null` (how the saved
  name compares with today's, for the dialog text).
* Request limits stay 500 punches per call. More than 500 means several saved runs.
* **HR-confirmed release for `CNIC_CONFLICT` (new, by hand only).** Today these punches can
  never be released from ADD, and the owner asks what can be done with them. New explicit
  choice `HR_CONFIRMED_CURRENT` in `cnic_choices` (same shape as the other choices: event
  id, choice, evidence digest): an administrator states that HR confirmed today's machine
  user made the punch; ADD then sends today's synced CNIC and today's name. Rules:
  only for punch-time state `CONFLICT` whose refusal code is `CNIC_CONFLICT` (never for
  `IDENTITY_CONFLICT_UNRESOLVED`, `PUNCH_TIME_RECORDS_TOO_MANY`, time refusals, invalid
  punch IDs, or `PREVIOUS_POST_UNCERTAIN`); never chosen by `quick_decisions`, the
  one-click release or the automatic release; always one decision group per punch; the
  approval saves the evidence tokens it accepted, so new contradicting evidence still stops
  it before delivery (`_revalidate`); the audit row and the item result record the choice.
  Preview rows for such punches carry `exclusion: null`, `decision_kind:
  "CONFIRM_HR"`, `cnic_choices: ["HR_CONFIRMED_CURRENT"]`, `default_cnic_choice: null`, the
  evidence fields (`other_cnics_masked` now full CNICs, `evidence_signals`, names, record
  times) and `hr_confirmation_required: true`. The list hint (`direct_ords_identity`) for
  them becomes `eligible: true`, `cnic_choice_required: true`, `exclusion: null`,
  `hr_confirmation_required: true`, so the row can be ticked. Setting
  `direct_ords_hr_confirmed_release_allowed` (env `ADD_DIRECT_ORDS_HR_CONFIRMED_RELEASE_ALLOWED`,
  default true) turns the whole option off: with it off everything behaves as today.
  The automatic release keeps skipping these with code `CNIC_CONFLICT`.

Dialog (classic `DirectOrdsSend.tsx`, track F2), the owner's "select all":

* "Confirm today's CNIC" section gets **Select all** (ticks every group; mixed state when
  some are ticked) and shows people and punch counts.
* "CNIC changed" section gets **Use the recommended CNIC for all** (applies each group's
  server recommendation; groups with no recommendation stay a per-group choice and are
  counted as "N still need your choice").
* The outcome is plain before approving: "Y will be sent · X will be skipped (by reason in
  plain words)"; the approve button says "Approve and send Y punches" and is disabled at 0.
* More than 500 selected punches: preview and approval run in chunks of 500 with one
  reason and one password, one idempotency key per chunk, combined progress, and a retry
  with the same key on `ADD_BUSY`.
* The full list of selected punches can be opened (virtual list), not only the first 20.
* New section "HR must confirm who punched" for `decision_kind === "CONFIRM_HR"` rows: one
  tick per punch with the evidence in plain words (who else ADD's records show, with the
  full CNICs and dates), and its own **Select all (HR confirmed every one)**. The general
  "Select all" of the "Confirm today's CNIC" section never ticks these. Unticked punches
  are skipped and stay held.

### 3.7 Classic Attendance page (track F1)

Rebuild of `AllAttendanceEvents`: filter model in `features/attendance/filters.ts` (pure,
unit-tested, URL round trip), filters kept in the page URL (never a CNIC in the URL),
several devices (`DeviceMultiSelect` built on `AnchoredLayer`), search box with a
suggestions combobox (`POST /api/v1/attendance/suggest`; picking a person sets `person`,
picking a device adds it to the devices), identity choices (`identity`), "Why held" choices
(`auto_release_skip`, `auto_release_review`), all existing filters, a live count
(`/count`), "Select all N matching" (`/ids`, sent in chunks by the dialog), previous rows
stay on screen while the next query loads, rows memoised and virtualised, popovers that
close with Escape and outside click, readable chips, clear empty states that name the
filters in play. Each held row shows one plain line "Why held · what to do" from
`holdWords(code)` where `code` is `row.auto_release?.code`, else
`row.direct_ords_identity?.exclusion`, else `CNIC_CHOICE_REQUIRED` when
`cnic_choice_required`. The row person name is `row.person_name` (muted "from the machine
user list" when `person_name_source === 'MACHINE_USER'`).

A row whose earlier approval stopped (`row.force_release?.needs_attention` and the punch is
held again) can be ticked and sent again (the backend already replaces a stopped approval);
today `canSelect` hides it.

The panel buttons call `onShowPunches(target: HoldListTarget)`; the page turns that into
filters (`skip` -> `auto_release_skip`, `review` -> `auto_release_review`) and scrolls the
list into view.

### 3.8 Newer screens `/new` (track N)

Keep them working with every API change; add the same two dialog controls (select all,
recommended for all) in `apps/add_frontend/src/features/DirectOrdsSend.tsx`; give every new
code and group plain words in `attendanceWords.ts` (this UI's word tests ban "ADD", "held",
"hold", "terminal", "punch", "operator", bare "Oracle"); rename the old "unknown identity"
wording to match 3.1.

## 4. File ownership

| Track | Owns (only these may be edited) |
|---|---|
| B1 backend list | `apps/add_backend/zk_add/attendance_list.py` (new), the attendance list/summary/count/ids/suggest routes in `web.py` (the block from `@app.get("/api/v1/attendance")` to just before `/api/v1/attendance/{event_id}/journey`, plus new routes placed directly after it), `people_read.py`, `attendance_groups.py`, `tests/unit/test_attendance_list*.py` (new), existing list tests (`test_add_backend.py` attendance list cases, `test_people_api.py`), migration 0067 if needed, `scripts/check_frontend_openapi_contract.py` |
| B2 backend release | `attendance_unknown_auto_release.py`, `attendance_release_safety.py`, `attendance_direct_ords.py`, `attendance_direct_ords_schemas.py`, `attendance_hold_reasons.py` (new), the `/api/v2/attendance-direct-ords*` and `/api/v2/unknown-identity-auto-release*` routes in `web.py`, `models.py` (`UnknownIdentityAutoRelease` only), `settings.py` (new settings for these features only), migration 0066, tests `test_unknown_identity_auto_release*.py`, `test_attendance_unknown_synced_release.py`, `test_attendance_direct_ords*.py`, `test_attendance_release_safety.py`, `test_attendance_words.py`, `test_word_codes.py`, `docs/` for these features |
| F1 classic page | `apps/add_frontend_classic/src/features/Attendance.tsx`, `Attendance.css`, `Attendance.test.tsx`, new files under `apps/add_frontend_classic/src/features/attendance/`, `src/lib/pagedWindow.ts`, `src/lib/devicePickers.ts`, `src/types.ts` (attendance list types only) |
| F2 classic release UI | `UnknownIdentityAutoRelease.tsx/.css/.test.tsx`, `unknownAutoRelease.ts`, `UnknownSyncedRelease.tsx`, `DirectOrdsSend.tsx` (+ its styles in a new `DirectOrdsSend.css`), `holdReasons.ts` (+ test), `ManualForceRelease.tsx`, new tests `DirectOrdsSend.test.tsx`, `src/types.ts` (direct ORDS and auto-release types only) |
| N new screens | `apps/add_frontend/**` |

`web.py` and `types.ts` are shared by two tracks each: stay inside your own block and do
not reformat or reorder anything else, so the merges stay clean. B1 imports B2's
`attendance_hold_reasons.group_of` and `GROUP_OF`; the foundation commit ships a first
version of that module so B1 can build against it (B2 owns later edits; B1 must not edit it).

## 5. Done means

* Every new behaviour has tests; the backend suite passes on SQLite and the
  `*_postgres.py` tests on PostgreSQL; both frontends pass tests, typecheck and build; the
  new UI passes lint and its bundle budget; `ruff` is clean; the word-code and OpenAPI
  contract scripts pass; the two frontends' `pnpm-lock.yaml` stay byte-identical.
* No new dependency in either frontend.
* No real names or CNICs in code, tests, fixtures or docs.
