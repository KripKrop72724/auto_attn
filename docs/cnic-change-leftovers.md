# CNIC change: the punches a correction left behind

Addition to `docs/cnic-change.md`. That page stays the contract for everything
not named here. Nothing changes in Oracle: the installed package
`SLIC_ZKT_CNIC_CHANGE_API` (contract version "1") is used as it is.

## What was wrong

A correction chose its punches by what the dashboard had saved: this
machine's serial, this user ID and the old CNIC on the punch. It missed

1. punches made on another machine (the machine at the place was replaced, or
   the person was enrolled on a second one);
2. punches held without a CNIC and sent later by a direct release. Oracle got
   a CNIC, the dashboard's punch kept none;
3. punches the dashboard already shows with the new CNIC while Oracle still
   has the old one (changed before this feature existed);
4. and the automatic release could still send the old CNIC of a person whose
   CNIC had been corrected.

The card then said "Past attendance corrected" although Oracle still held
punches under the old CNIC.

## Rule 1: Oracle is asked about every delivered punch of the person

`S` is the list of (terminal serial, terminal user ID) pairs a change covers:
its own pair, plus the pairs in the new column `punch_sources` (rule 2).

`freeze` selects, over `S`:

- **own items**, as today: punches whose saved CNIC is one of `from_hashes`;
- **check items**: punches whose saved CNIC is missing or is already the new
  CNIC, and that were delivered (`oracle_confirmed_at` or an acknowledged
  status), or whose direct release is on its way right now. A punch with any
  other saved CNIC is never chosen. The job's `from_date` applies to them.

A check item names the job's old CNIC to Oracle (then those of the changes it
carries on, on `OTHER_CNIC`). Oracle decides by what its row holds:

| answer | check item |
|---|---|
| `UPDATED` | the punch gets the new CNIC on the dashboard; counted as corrected |
| anything else | the item is removed again without a word: that punch was not under the old CNIC |

A check item never becomes `NEEDS_REVIEW` for an answer of Oracle, and never
appears in `total`, `remaining` or the percentage while it is pending. The job
JSON has the new `counts.checking` (pending check items). The job finishes only
when no item of either kind is pending. A check item whose punch is still being
sent (its outbox row is in a sending status) is not given up like other punches:
it is asked again every 5 minutes until 24 hours after the job started, and only
then removed. While only such items are left, the job's punches that need a look
can already be tried again. A crash repeats the batch; a repeated
`UPDATED` arrives as `ALREADY`, so an item whose request was sent keeps a mark
and an `ALREADY` after a repeat still gives the punch the new CNIC when the
dashboard has none saved. (`ALREADY` proves that Oracle holds the new CNIC.)

One request holds one (serial, user ID) pair, because Oracle checks both. The
serial and user ID come from the punch, not from the job. A direct release of a
punch without a serial was stored as serial `unknown`; for a punch without a
serial both the machine's serial and `unknown` are tried before a
`SOURCE_MISMATCH` counts.

A punch without a serial that the board got before it came to the machine it is
on (`terminal_changed_at`) is not this machine's: there the user ID was somebody
else's. It is never chosen, listed or counted here. This is the rule of
`terminal_change.made_here`. A machine whose serial is empty or `unknown` has no
serial: only the punches of its own board are its punches.

## Rule 2: punches of the person on other machines

They are never added silently. "Past CNICs…" lists them as groups of their own
and the operator starts each one. A group is (old CNIC, serial, user ID).
Punches made on this machine under another user ID are such groups too: what
follows about "another machine" goes for them as well.

Which old CNICs are looked for on other machines: the old CNIC of every change
an operator decided as "same person" that ended in the CNIC this person has
now, on any machine, followed back to the first one (A to B, then B to C: with
C, both B and A are looked for); and a CNIC the operator types (rule 3). Found by
the CNIC saved on the punch, or by the CNIC a direct release sent
(`proof.sent_cnic_hash` of the punch's newest decision; for an older approval
without that key `proof.current_cnic_hash` when `cnic_source` is
`SYNCED_USER`), through a new expression index.

A group of another machine is

- **blocked** when HR has an employee with the old CNIC
  (`OLD_CNIC_IN_HR`), Oracle cannot be asked (`ORACLE_NOT_ASKED`), or an
  active person with another name has the old CNIC on any machine
  (`OLD_CNIC_IN_USE`), or "a different person" was the last answer for that
  serial and user ID (`DIFFERENT_PERSON`);
- **to be confirmed** ("I checked: this is the same person") when a name on
  its punches is not the same name (`name_check` neither SAME nor SHORTER),
  no name is known, the user ID is not this person's user ID, or the active
  person with that serial and user ID has a CNIC that is neither the old one
  nor this person's (`OTHER_CNIC`; the text names that person);
- otherwise ready.

A board that was removed from ADD (`removed_at` set, or inactive) keeps its
people on record, and nobody can change their CNIC any more. Such a person
with the old CNIC and another name does not block: the group is to be confirmed
(`NAME_DIFFERS`, the text names that person). They never count for
`also_change_there`.

`DIFFERENT_PERSON` also blocks when the operators' newest answers, over all
machines, say that the old CNIC and the person's CNIC of today are two people.
The answers are followed to the end: later corrections of either CNIC do not
hide an earlier "a different person".
A group of this machine and this user ID is to be confirmed as well when a name
on its punches is not the same name (`NAME_DIFFERS`): they may be of whoever had
the user ID before. When it holds directly released punches, also when no name
is known (`NAME_UNKNOWN`): such a release may have sent that person's CNIC.

These are checked when listed and again when started. A blocked group can never
be started, not even confirmed. A confirmation counts only for the reasons and
names the operator was shown: when there is something else to check at the
start, the list is out of date (`CNIC_CHANGE_TOKEN_INVALID`). The audit row
`CNIC_CHANGE_CONFIRMED` of the change holds the reasons (`confirmed`), no names.

Nothing is started while the dashboard cannot tell whether the board is still
on the machine its people were read from (`terminal_change.in_doubt`; a board
that was never seen on a machine is not in doubt):
`CNIC_CHANGE_MACHINE_IN_DOUBT`.

`punch_sources` is JSON, `[{"serial": "...", "user_id": "..."}]`, null for none.
A change started for another machine's group has exactly that one pair and does
**not** cover its own pair. (Then `S` is only `punch_sources`.) Who the person
is, whether they still have the new CNIC (`hold_reason`) and which board shows
the card stay those of the person the operator opened. When "a different person"
is answered for that pair after the change was started, it goes on hold
(`DIFFERENT_PERSON`) and nothing more is sent. It is not a newer change of the
person's own punches: those can still be tried again, once it has finished.
The release before this one does not know `punch_sources`: going back to it
(the downgrade) pauses such changes when they are unfinished. Do not resume
them there.
Going back also leaves check items it does not know. Before running the previous
release with Oracle switched on, delete the pending ones:
`DELETE FROM add_cnic_change_items WHERE state = 'PENDING' AND result_code LIKE 'CHECK%';`

While a decided change of the same person is unfinished, another one cannot be
started by hand: 409 `CNIC_CHANGE_RUNNING`, "Another correction of this person
is still running. Wait until it has finished." (Before, it was replaced.) The
same code says "Another correction of this person is paused. Resume it first."
for a paused one, and "Another correction of this person is waiting for punches
that are still being sent to Oracle. Wait until it has finished. This can take up
to a day." when only such check items are left. The page shows the server's
sentence. One that is on hold with `DIFFERENT_PERSON` blocks no other start: the
start replaces it. Its card then says that its punches stay under the old CNIC
and why, and does not name "Past CNICs…", which refuses them.

When a paused change is replaced by one that does not carry it on, while it still
has check items, its card adds "N more punches were not checked in Oracle. Use
Past CNICs to correct them." It stops saying so once a later correction from the
same old CNIC has started for the same punches.

## Rule 3: a CNIC the operator types

`POST .../past-cnics/lookup` body `{"cnic": "<13 digits>"}` (never a URL) lists
the groups of that CNIC on every machine, and always one row for this
machine, also when the dashboard knows no punch under it (rule 1 finds them).
The own-machine row of a typed CNIC follows the blocked and to-be-confirmed rules above.

## Rule 4: the card tells the truth

New job columns `oracle_left_rows` and `oracle_left_checked_at`. After a decided
"same person" change has finished, the worker asks Oracle's `preview` for the
two CNICs and saves `old_cnic_rows`, together with `old_cnic_in_hr` and
`new_cnic_in_hr`. It never holds a correction up: only when no job is due, one
job at a time, at most one request every 2 seconds. Asked again when another
change of the same old CNIC finishes, and once a day for 30 days after it finished.
Changes finished before this release are checked the same way, once.

When `oracle_left_rows` > 0 and HR has no employee with the old CNIC, a finished
card says `status_text` "Corrected, more left in Oracle" and `detail_text` gets:
"Oracle still has N punches under the old CNIC that this correction did not
cover. Open Past CNICs… to see which of them the dashboard knows. Ask HR about
the others." When the change moved no
punch, the card says "Nothing corrected yet, more left in Oracle", and one that
found none (`total` 0) begins with "This correction found no punch to move
here." When HR has such an employee the punches may be that employee's own and
nothing is said. Phone app punches are not counted.
JSON: `oracle.left_rows` (number or null), `oracle.left_checked_at`.

Nothing is said either, and `left_rows` is null, when

- the change, one it carried on, or another correction of this user ID from the
  same old CNIC has a **start date**. The user ID was somebody else's before
  that day. Those punches stay under the old CNIC on purpose, and "Past CNICs…"
  would move them to the wrong person;
- the person has the old CNIC again;
- by the operator's answers a different person has the user ID now: "Past
  CNICs…" would open for that person;
- an active person with another name has the old CNIC on any machine today (the
  rule of `OLD_CNIC_IN_USE`): they may be that person's own;
- there are no more of them than punches that need a look on the same card. When
  there are more, the text says "Some of them may be the punches that need a
  look."

## Rule 5: a corrected CNIC is not sent again

This is about a held punch without a CNIC for which ADD's records name another
CNIC than today's (`DIFFERS` or `CHANGED_NEAR_PUNCH`). It asks the operators'
answers for this terminal user: those saved for the same row, and those for
the same user ID on the same machine (the other board). A question nobody
answered is no answer, and a correction of another machine's punches
(`punch_sources`) is none about this machine's.

The newest answer that names the CNIC decides. "Same person" leads to the CNIC
it was corrected to, and the newest answer that names that one decides in the
same way, until the CNIC the person has now is reached (A to B, later B to C).

| the answers | the punch |
|---|---|
| lead to today's CNIC | released with today's CNIC when that choice is offered, else held |
| the newest one is "a different person", or its start date is after the punch | as without this rule: released under the CNIC of the punch time |
| none | as without this rule |
| lead to another CNIC than today's (the next change was not answered, or is "a different person") | held |
| a correction on the way is paused, or was replaced by a change that did not go on with it | held |
| the correction came from the edit form and found no punch of its own: the form of the release before this one saved "same person" for it without asking | held |
| the name ADD kept with the CNIC of the punch time, or with a corrected CNIC after it, is not today's name, or a name is missing (the ID may have been handed on by changing only the name; ADD's record then keeps the name of the one before) | held |
| a CNIC corrected more than once: a later correction has a start date after the punch, or any answer "a different person" is about two of the CNICs on the way | held |
| "a different person", but the CNIC was corrected to a third one as well | held |

Held means that ADD sends neither CNIC by itself; a person can choose one that
is offered. A paused correction that goes on again counts again.

Today's CNIC is not sent by itself either when the name saved with the punch is
not today's name (`NAME_DIFFERS`). A correction that changed the name together
with the CNIC therefore leaves the held punches to a person: ADD cannot tell it
from an ID that was given to somebody else.

One click, the automatic release and "Release all now" follow this, and so does
the default choice of the send dialog. An answer, a pause or a resume between
the approval and the queueing stops the approval (`CNIC_CHOICE_STALE`), and the
punch is chosen again. After the queueing they no longer stop it.

Nothing else in the release rules changes; no punch that was held before is
released because of this rule unless today's CNIC was already an offered choice.
New preview field: `punch_time_cnic_corrected`, true only when the answers lead
to today's CNIC. For a punch held by the rows above it is false and
`default_cnic_choice` is null.

## API

`GET .../past-cnics` and the lookup answer
`{"current_cnic_masked": "...", "rows": [group, ...]}`. A group has all fields
it has today plus:

```json
{"kind": "THIS_MACHINE",
 "machine": {"serial": "ABC123", "device_name": "LF-ZONE-X-01", "connector_id": "uuid"},
 "user_id": "1034",
 "released": 22,
 "asks_oracle": true,
 "oracle_rows": null,
 "also_change_there": false,
 "blocked": null,
 "confirm": null}
```

- `kind`: `THIS_MACHINE` or `OTHER_MACHINE` (also for this machine's punches
  under another user ID; `machine.serial` is then this one's). `machine.device_name` and
  `connector_id` are of the board that captured the punches, null when unknown.
- `total` counts punches the dashboard knows to be under that CNIC: saved, or
  sent by a direct release (`released` is that part). It may be 0 for a typed
  CNIC; `first_at`, `last_at` and `display_name` are then null.
- `oracle_rows`: only for a lookup, how many punches Oracle has under the typed
  CNIC on all machines together (null when it could not be asked).
- `also_change_there`: true when this same person (the same name) still has the
  older CNIC on that other machine. New punches there go on arriving under it
  until it is changed there too; the screen says so. Never true for a blocked group.
- `blocked`: `{"code": "...", "text": "..."}` or null.
- `confirm`: `{"reasons": ["NAME_DIFFERS" | "NAME_UNKNOWN" | "OTHER_USER_ID" | "OTHER_CNIC"], "text": "..."}`
  or null.

`GET .../past-cnics` may ask Oracle (5 seconds at most, as the preview does), and
only when there is a group of another machine or user ID.

`POST .../cnic-changes` gains `"confirmed_same_person": false`. New refusals
(409 unless noted): `CNIC_CHANGE_RUNNING`, `CNIC_CHANGE_CONFIRM_REQUIRED`,
`OLD_CNIC_IN_HR`, `OLD_CNIC_IN_USE`, `DIFFERENT_PERSON`, `ORACLE_NOT_ASKED`,
`CNIC_CHANGE_MACHINE_IN_DOUBT`, `CNIC_UNCHANGED` (the typed CNIC is today's).
Tokens bind the serial, the user ID, the CNIC and what is to be confirmed as
well (`cnic-change-group-v3`); `BACKUP_READ_ONLY` stays.

The edit dialog's preview gains `elsewhere`: `{"punches": 141, "machines": 1}`,
the punches the dashboard knows under the current CNIC on other machines (saved
or released; not this machine's under another user ID). They are not moved by
the edit; the dialog and the card say so.
`punches.total` also counts released punches of this machine.

## Migration `20261228_0068_cnic_leftovers`

Adds three nullable columns to `add_cnic_change_jobs` (no default, no rewrite) and one expression
index on `add_attendance_force_release_decisions`, built CONCURRENTLY on PostgreSQL. No row is changed.
