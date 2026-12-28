# Held punches: what ADD releases by itself, and what a person releases

This page describes the release rules as they are built (backend, 11 Dec 2026).
The decisions behind them are in `docs/attendance-clarity.md`, sections 3.2 to
3.4 and 3.6. Every name and CNIC on this page is invented.

A "held punch" here is a punch with no CNIC saved on it whose terminal user has
a CNIC today ("Held · CNIC on synced user"), named or not.

## 1. Same person, written differently

Code: `attendance_release_safety.name_check(saved, current, *, current_cnic=None)`
and `names_differ(...)` (true when `name_check` answers `DIFFERENT`).

The name saved with a punch is compared with today's terminal user's name
before today's CNIC is sent without a person looking. The answer is one of:

| Answer | Meaning | What happens |
|---|---|---|
| none | no name was saved with the punch | nothing to compare; as before |
| `SAME` | the same name | ADD may decide by itself |
| `SHORTER` | one is the other written shorter | ADD may decide by itself |
| `DIFFERENT` | anything else | signal `NAME_DIFFERS`: a person decides, one punch at a time |

The steps, in this order:

1. No name saved with the punch: no answer (never different). A name saved
   with the punch while today's user has no name (a terminal name that is only
   `-<CNIC>`): `DIFFERENT`. There is nothing to compare the saved name with,
   and that is not the same as nothing against it.
2. The same as written (case, spaces and punctuation aside): `SAME`. Nothing
   was removed to make them match, so no digit check applies.
3. CNIC digits. A run of 6 or more digits at the end of a name is taken off,
   with or without a separator before it, with dashes, dots or single spaces
   inside it, and with ADD's `-S` shift marker before it:
   `Rana Javed-352029876543`, `asif3520298765431`, `Asif 35202-9876543-1`,
   `Asif-S-352029876543`. When today's CNIC is known, the first 13 of those
   digits must be the start of it; otherwise the answer is `DIFFERENT`
   whatever the letters say (another person's CNIC, a mistyped one, or no CNIC
   at all). When today's CNIC is not known the digits are ignored. The digits
   are only compared; they never become anyone's CNIC and the name parser
   (`identity.py`) is unchanged. This check comes before step 4, so a suffix
   today's normalisation already strips (`Name-<13 digits>`,
   `A.Saleem-A4230111028815`) is checked too.
4. Equal after today's normalisation (as before this release): `SAME`.
5. Equal letters once spaces and punctuation are removed
   (`Rashid Mehmood` / `rashidmehmood`): `SAME`.
6. Nothing but digits was left on one side, or a digit remains that is not a
   CNIC at the end (`Ali Khan 2`, `Ali 12 Khan`): `DIFFERENT`. A digit in a
   name tells two people apart.
7. Written shorter. Take the words of the name with more letters and the
   letters of the other name run together; that short form needs at least 4
   letters. `SHORTER` when the longer name run together starts with it and at
   least 4 of those letters count (`Sohail Afzal` / `Sohail Af`), or when it
   can be cut into pieces that each start a different word of the longer name,
   in order, words may be skipped, and at least one piece has 4 letters that
   count (`Muhammad Imran Khan` / `Imran`, `Muhammad Irfan` / `MIrfan`,
   `Mumtaz Ahmed` / `MumtaAhmed`). A piece never runs across a space or
   punctuation of the shorter name: each written word of it is cut into pieces
   of its own (added after the safety check of 11 Dec 2026). Run together,
   `Sheikh Ali` is `shei` + `khali`, the start of `Sheikh Khalid`; that piece
   takes the end of one written word and the start of the next, so the two are
   `DIFFERENT`. The same for `Abdul Latif` / `Abdul Atif` (`abdu` + `latif`),
   `Saleem Malik` / `Saleem Ali`, and against ADD's own cut of today's name:
   `Haji Ishaq` / `Haji Sha` (a shift worker `Haji Shahid`), `Sheikh Hamid` /
   `Sheikh Ami` (`Sheikh Amir`).

   Which letters count (added after the review of 11 Dec 2026, agreed by the
   owner the same day). Only letters inside words of the longer name that are
   not common name words count towards the 4. The words are
   `attendance_release_safety.NAME_COMMON_WORDS`: `muhammad`, `mohammad`,
   `muhammed`, `mohammed`, `mohd`, `md`, `m`, `abdul`, `syed`, `hafiz`,
   `malik`, `sheikh`, `shaikh`, `ghulam`, `chaudhry`, `chaudhary`, `choudhry`,
   `chaudary`, `rana`, `raja`, `mian`, `haji`, `khan`, `shah`, `ali`, `ahmed`,
   `ahmad`, `hussain`. A word of the longer name that starts with `Muhammad`
   (or one of its three other spellings) run together, such as
   `MuhammadAslam`, does not count for those first letters either. The
   reason: on a 24-byte terminal ADD itself cuts today's name to 10 bytes when
   it writes the CNIC into the name field (8 bytes for a shift worker), and the
   next user list saves the cut name. So `Muhammad Aslam` is on the roster as
   `Muhammad A`, a shift worker as `Muhammad`: "written shorter" than every
   Muhammad's name. Without this rule the punches of an earlier holder of the
   user ID (`Muhammad Asif`) were released under today's CNIC.
8. Everything else: `DIFFERENT`. Every spelling variant is left to a person
   (`Amoos Gill` / `Amous`, `Kamal` / `Akmal`, `Shoukat Ali` / `Shaukat`), and
   so is `Muhammad Ali` / `M.Ali` (no piece of 4 letters), a short form under
   4 letters (`Ali Khan` / `Ali`), and a match that rests on common name words
   alone: `Muhammad Asif` / `Muhammad A`, `Muhammad Tariq` / `Muhammad`,
   `Hafiz Muhammad Tariq` / `Hafiz Muha`, `Chaudhry Mushtaq` / `Chaudhry M`,
   `Imran Khan` / `Khan`, `Mehmood Khan` / `M Khan`, `Muhammad Usman` /
   `Muhammad`, `Muhammad Imran Khan` / `Muhammad Khan` and `M.I.Khan`,
   `MuhammadAsif` / `Muhammad A`.

What this costs: the same person's own punches are left to a person too when
today's roster name is such a cut (`Muhammad Aslam` saved, `Muhammad A` today),
because the cut name cannot say which Muhammad it is. Those punches are in the
`DECIDE` group: a person opens them, sees the name saved with each punch, and
sends them. Measured on production on 11 Dec 2026 with this word list: 8 people
(44 punches) move from automatic to "needs your decision". (The run-together
`Muhammad...` rule above was added afterwards; it can only move a few more
punches the same way.) `Muhammad Aslam` / `Muhammad Asla` (four other letters)
is still `SHORTER`, and so is every example of the contract (`Sohail Afzal` /
`Sohail Af`, `Adnan Qureshi` / `Adnan`, `Muhammad Imran Khan` / `Imran`,
`Muhammad Irfan` / `MIrfan`, `Mumtaz Ahmed` / `MumtaAhmed`).

Known limits of step 7, accepted with the rule: a name that only starts
another one cannot be told from a name the terminal cut off, so `Zahida` /
`Zahid`, `Abdullah` / `Abdul`, `Shahzad Ali` / `Shah` and `Imran Ali` /
`Imran` are `SHORTER` (`Abdullah` and `Shahzad` are not common words, so all
their letters count). A name typed with no space keeps the word boundaries
its writer showed with capitals (`SheikhAli` is `Sheikh Ali`, `MumtaAhmed` is
`Mumta Ahmed`); inside a word typed all in small or all in capital letters a
piece may end only after a whole word of the longer name or a single initial
(`mirfan`, `imtiazakbar`). So `SheikhAli` and `sheikhali` are `DIFFERENT`
from `Sheikh Khalid`, and `mumtaahmed` is `DIFFERENT` from `Mumtaz Ahmed`
(nothing shows where "Mumta" ends): a person decides. The list of
common words is a judgement: a word not in
it (a common given name) still counts. The name is soft evidence only: any
record of another CNIC or person at or near the punch time still refuses the
send whatever the names say.

Who uses the answer: the signal `NAME_DIFFERS` (one-click and automatic release
do not choose today's CNIC with it; the send dialog asks per punch) and the
preview field `name_check`. The live snapshot proof in `service.py` still
needs the exact name.

Every send of today's CNIC records the answer (the label only, no name) in its
audit row `ATTENDANCE_DIRECT_ORDS_QUEUED`, field `name_check`. So the punches
the automatic release sent on a name "written shorter" can be listed later:
audit rows with that action, actor `ADD automatic release` and
`name_check = SHORTER`; the row's target is the punch ID.

Tests: `tests/unit/test_attendance_release_safety_names.py`.

## 2. Released on HR's word (CNIC conflicts)

A punch whose records show another CNIC or person at or near the punch time is
refused as `CNIC_CONFLICT`. An administrator may state, punch by punch, that HR
confirmed today's terminal user made the punch: choice `HR_CONFIRMED_CURRENT`
in `cnic_choices` of `POST /api/v2/attendance-direct-ords` (event id, choice
and the preview's `evidence_digest`, with the usual reason and password). ADD
then sends today's CNIC with today's name.

* Offered only for `CNIC_CONFLICT`. Not for an unresolved duplicate CNIC, too
  many records, a refused time, an invalid punch ID, an earlier send that may
  be in Oracle, or any punch that asks for an ordinary CNIC choice: there the
  statement is ignored and the punch is skipped with its own code.
* Never preselected, never grouped: each such punch is its own decision
  (`decision_kind: "CONFIRM_HR"`, `decision_group: "row|<id>"`).
* Never chosen by ADD: the one-click release and the automatic release skip
  these punches with `CNIC_CONFLICT`, as before.
* The approval saves the other CNICs and people it was shown
  (`evidence_tokens`). Anything else found before queueing or before delivery
  stops it (`PUNCH_TIME_CNIC_DIFFERS`); a statement made against evidence that
  changed since the dialog was loaded is not applied (`CNIC_CHOICE_STALE`).
  A person whose CNIC ADD never had (a deleted holder with no CNIC) is saved
  by terminal user record (`UNKNOWN_HOLDER:<id>`), so a second such person
  found later stops the approval like any other new evidence.
* A punch made on another machine than the one today's people were read from
  (signal `OTHER_TERMINAL`, section 5) is refused the same way, unless that
  machine's own records name one person.
* Recorded: the item result and the decision proof carry
  `cnic_choice: "HR_CONFIRMED_CURRENT"`; the audit row
  `ATTENDANCE_DIRECT_ORDS_APPROVED` counts them in `hr_confirmed`.
* `ADD_DIRECT_ORDS_HR_CONFIRMED_RELEASE_ALLOWED=false` removes the option:
  previews and list hints answer as before this release, and approvals of
  this kind that are not delivered yet are stopped.

Preview rows for such a punch: `exclusion: null`, `cnic_choice_required: true`,
`hr_confirmation_required: true`, `cnic_choices: ["HR_CONFIRMED_CURRENT"]`,
`default_cnic_choice: null`, with `other_cnics_masked` (full CNICs),
`unknown_holder_names` (the names ADD kept of other holders whose CNIC it
never had; there is no CNIC to show for them), `evidence_signals`,
`display_name` (today's), `punch_display_name` (saved with the punch) and the
record times. List hint (`direct_ords_identity`):
`eligible: true`, `cnic_choice_required: true`, `exclusion: null`,
`hr_confirmation_required: true`, `cnic_source: "SYNCED_USER"`.

`punch_display_name` is filled on every preview row whose saved name is not
simply today's name (`name_check` `SHORTER` or `DIFFERENT`), not only for
`NAME_DIFFERS`. In the "Confirm today's CNIC" section a punch whose name is
written shorter gets a tick of its own per saved name
(`decision_group: "today|..."`), apart from the punches saved under today's
name, so the person ticking sees which name the match rests on.

Tests: `tests/unit/test_attendance_direct_ords_hr_confirmed.py`.

## 3. The automatic release: when a skipped punch is checked again

* After the retry window (`ADD_UNKNOWN_IDENTITY_AUTO_RELEASE_RETRY_HOURS`, 24).
* On the next pass (at most about 15 minutes) when the skip fixes itself:
  `SOURCE_CHANGED`, `CNIC_CHOICE_STALE`, `AUTO_RELEASE_PENDING`,
  `ALREADY_DELIVERING`, `TERMINAL_NEWEST_RECORD_UNCONFIRMED`,
  `PUNCH_TIME_CNIC_DIFFERS` (the `WAIT` group). At most 3 times in a retry
  window (`NEXT_PASS_CHECK_LIMIT`). Some of these never clear: a punch whose
  latest approval is a stopped force release answers `ALREADY_DELIVERING` on
  every check, and the newest record of a machine that is never read again
  stays unconfirmed. After three such skips (made when the batch was checked
  or later, when its approval was queued) the punch is not checked a fourth
  time: the next time it comes up the releaser saves it as `STILL_WAITING`
  (group `TECH`, its own small run, the reason it kept waiting for in the
  item's `waited_for`). The punch then waits the retry window like any other
  skip and the panel shows it as needing a technical check, not as "nothing
  to do". Without the limit one such punch got a new run and item on every
  pass, about 96 a day.
* At once after "Check skipped punches again now":
  `POST /api/v2/unknown-identity-auto-release/retry-skipped`, body
  `{idempotency_key}`, no password, audited as
  `ATTENDANCE_UNKNOWN_RETRY_SKIPPED_REQUESTED`. Answer: the status plus
  `outcome` (`STARTED`, or `ALREADY_REQUESTED` for the same key again).
* At once after a deploy that runs migration `20261211_0066_auto_release_retry`.

The last two set `retry_from` on the singleton row: checks made before that
moment no longer count as tried, the rest after a finished pass ends and the
next pass starts from the newest held punch. The same per-punch checks run
again; nothing is sent that they refuse.

A batch that fails with an unexpected error is looked at one punch at a time:
each punch is checked on its own in a savepoint that is rolled back, so
nothing of that search is saved and its locks are given back punch by punch.
A punch whose own check fails is saved as a skip with code `CHECK_FAILED`
(group `TECH`); the other punches are then released together as one ordinary
run. When every punch of a batch of 5 or more fails (`WHOLE_BATCH_FAULT_SIZE`)
the fault is not in one punch: nothing is saved, no punch uses up its retry
window, and the error is raised so the worker reports it on every step until
it is fixed (`last_error_code` stays `BATCH_FAILED`).

## 4. What the status answer counts

`GET /api/v2/unknown-identity-auto-release`, `progress`:

* `skipped_by_reason`: `{code, reason, count, group}`. Only punches still held
  and not confirmed, by their latest automatic check since the cutoff
  (`max(now - retry hours, retry_from)`), without the `DONE` group. `reason`
  is a plain sentence from `attendance_hold_reasons.SENTENCES`.
* `skipped_groups`: `{group, count}` in the order DECIDE, HR, FIX, TECH, NEVER,
  WAIT; `skipped_total` is their sum.
* `needs_review`: punches with an automatic approval that stopped for review
  and that Oracle has not confirmed (any age). This is the contract's meaning
  and the one the list filter `auto_release_review=true` uses, so the number
  is the number of rows that filter shows. A punch the releaser checked again
  later stays here until Oracle confirms it, and may be counted in a skip
  group as well.
* `retry_from`: when "check again" last took effect, or null.
* `backlog.remaining_estimate` ("Still to release"): the backlog without what
  was checked and not sent, what is queued and what another approval holds,
  plus what is queued or waiting for Oracle.
* `backlog.old` and `progress.old`: true when the last good count is older than
  five count intervals (at least five minutes). The numbers stay, with
  `counted_at` beside them, but no speed or finish time is worked out from
  them; when they are old after a failed count, the last error reads `COUNT_BUSY`
  until a count succeeds.

Top level: `hr_confirmed_release_allowed` (true or false) says whether this
ADD offers the "HR confirmed" release. When it is false the `HR` group
(`CNIC_CONFLICT`) cannot be sent from ADD at all; the screens must not point
the operator to the HR tick then.

The rows behind the two counts are `attendance_unknown_auto_release.not_sent_checks(cutoff, ...)`
and `needs_review_checks(...)` (count punches, not rows: a punch with two
stopped approvals has two); a list of "the punches skipped for this reason"
should select from the same rows. `_recent_skips(cutoff)` (this releaser's
SKIPPED items since the cutoff) is kept for the attendance list filter that
already builds on it.

Tests: `tests/unit/test_unknown_identity_auto_release.py`,
`tests/unit/test_unknown_identity_auto_release_retry.py`,
`tests/unit/test_auto_release_old_counts.py`.

## 5. When an ESP is put on another attendance machine

Code: `zk_add/terminal_change.py` (its first lines explain the reasons).

User IDs and UIDs are small numbers that every machine gives out again, so the
same number on another machine is somebody else. ADD notes which machine
today's people were read from (`add_zkt_devices.identity_snapshot_serial`) and
does this when a heartbeat names another one (ZKT machines):

* The people of the former machine are closed at once (`deleted_by` =
  `device:terminal-change:<its serial number>`, audit action
  `TERMINAL_CHANGED_PEOPLE_CLOSED`), and the new machine's list is ordered
  (`REFRESH_USERS`, at most one in five minutes, for one hour).
* Punches of the new machine wait until its list is there. One that names its
  person with a CNIC does not wait for the list. If it was set aside because
  nobody had confirmed the machine yet, it is sent after the confirmation when
  the machine's list names the same person and has not changed since the board
  came.
* The ESP is told again which people were removed, now those of its new
  machine only, before it gets any order.
* A changed list that comes while ADD cannot tell which machine the board is
  on is not stored but ordered again with the next heartbeat. After two
  minutes without one ADD takes it in any case. The two minutes start anew when
  the board was set up again or out of sight for longer than that in between,
  because it may be on another machine by then; and after an exchange with every
  break, until the new machine's list is there.
* Until the next list is stored, a punch that names nobody waits too; with the
  list it gets the name that its number has there, as other punches do when
  they arrive. A list that ADD refuses (a number twice, for example) starts no
  wait. A board that has stored its machine's serial number since it was last
  set up turns every other machine away by itself, so its lists are always
  taken at once.
* Held punches of the former machine are never matched with today's people by
  number: they wait for HR's word (section 2), or go out under the CNIC that
  the former machine's own records name.
* Back on its former machine, or on one that lists the same person with the
  same CNIC, UID, user ID and name, the board gets the same entries again.
  Whoever is no longer on the former machine's first complete list counts as
  removed, like anybody else whom a list leaves out.
* The page of past people counts, and its HR form changes, only punches of the
  machine that the person left.

A restart, a lost network, an unreadable serial number or a newly set up ESP
on the same machine change nothing. Every page of a Hikvision list names its
machine and another machine's list is refused, so Hikvision people are not
closed; the machine is noted with the list, for the held punches.

Boards that were moved before this rule existed: the update (migration 0067)
notes when the first list of today's machine came, and gives the people
removed by that list the serial number of their own machine. It can do so only
where ADD's history knows the former machine: its serial number was confirmed
and its people had CNICs. Everywhere else both stay as they were.

What to know:

* An approval that is sent only between the move and the new machine's list is
  stopped and has to be given again. The same can happen in the seconds in which
  ADD waits for a newer list of the board's own machine, also to one that was
  given shortly before and is not sent yet. The automatic release repeats its own
  after 24 hours.
* A punch that waited for a list and then goes out by itself does so with the
  next round of the automatic release, about 15 minutes after the list at the
  latest.
* A punch that waited gets the name its number has on the new list. When the
  number changed hands in between, that can be the new holder's name: go by the
  warnings in the dialog.
* When the board comes back to its machine and people were renamed there in
  the meantime, their older held punches need HR's word.
* Firmware 2.5.2 and older sends punches without a serial number. Such a punch
  in the seconds before the first heartbeat on the new machine is still
  matched with the former machine's people. A late one that carries its own
  CNIC is held. Never choose "HR confirmed" for it when the dialog says that
  the punch's own CNIC is another one: that sends it for today's person.

Tests: `tests/unit/test_terminal_change.py`.

## 6. A corrected CNIC is not sent again

Code: `zk_add/cnic_change_facts.py`, used by `attendance_direct_ords`; the
contract, with every case, is rule 5 of `docs/cnic-change-leftovers.md`. ADD's
records can name an old CNIC for the punch time that an operator corrected
since ("same person"), in one step or in several that lead to today's CNIC, on
either board of the machine. One click, the automatic release and "Release all
now" then send today's CNIC where it is an offered choice and the name saved
with the punch is not somebody else's (`NAME_DIFFERS`). The name ADD kept with
the old CNIC must be today's name too (or that written shorter): a user ID can
be given to the next person by changing only the name, and the answer is then
about the next person only. Otherwise the punch stays held for a person. It also stays held while
the correction is paused, and when the answers do not surely lead to today's
CNIC: the old number is known to be wrong then, but not whose punch it is.

The send dialog has the same CNIC chosen beforehand (none for a held punch),
and a person can still choose the other one. The newest answer that names the
old CNIC counts: "a different person" lifts the rule, a question nobody
answered changes nothing, and a correction with a start date does not cover the
punches before it. Preview field: `punch_time_cnic_corrected`. An answer, a
pause or a resume after an approval, before the punch is queued, stops that
approval (`CNIC_CHOICE_STALE`), so it is chosen again. The database guards do
not know these answers and need not: the one for approved punches only asks for
a saved approval, the one for punches ADD's own proof releases only ever lets
today's CNIC through.

Tests: `tests/unit/test_attendance_direct_ords_corrected_cnic.py`.
