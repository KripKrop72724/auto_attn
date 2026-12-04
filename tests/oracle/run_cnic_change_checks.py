"""Prove the CNIC change install, package and rollback in an isolated Oracle test container.

Never accepts a DSN, production connection, credential or source-data export.
The container must carry our test label and sit alone on a labelled internal-only network.
Schemas CNIC_CHG_MAIN (no ORDS: the behaviour proof), CNIC_CHG_ORDS (a stand-in for ORDS: the
REST step) and CNIC_CHG_GUARD (refusals and the automatic undo) are recreated and filled only
with synthetic rows. The install and rollback blocks that run are the exact text of the deploy
files, as a person pastes them: from DECLARE to the final END;.
"""
from pathlib import Path
import argparse
import hashlib
import json
import re
import subprocess
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[2]
ORACLE = ROOT / "deploy/add/oracle"
TESTS = ROOT / "tests/oracle"
INSTALL = ORACLE / "20261204_cnic_change_api.sql"
ROLLBACK = ORACLE / "20261204_cnic_change_api_rollback.sql"
RECOMPUTE = ORACLE / "20261113_recompute_daily_flags_by_day.sql"
MAIN, ORDS, GUARD = "cnic_chg_main", "cnic_chg_ords", "cnic_chg_guard"
# These credentials exist only inside the disposable schemas.
USERNAME = "synthetic-cnic-change"
PASSWORD = "synthetic-cnic-change-password"
ROTATED_PASSWORD = "synthetic-rotated-password"
# The one line of the install block the runner may change, for the schemas
# without ORDS. The install script refuses the test value when ORDS exists.
REST_REQUIRED = "  c_rest_mode constant varchar2(30) := 'REQUIRED';"
REST_TEST = "  c_rest_mode constant varchar2(30) := 'TEST_WITHOUT_ORDS';"
# APEX SQL Commands runs one statement and may refuse a very long one.
COMPACT_LIMIT = 32767
# DBMS_OUTPUT is enabled per container, so switch to the PDB before enabling it.
HEADER = (
    "set echo off\nset feedback off\nset define off\nset linesize 32767\nset trimout on\n"
    "whenever sqlerror exit failure rollback\nalter session set container = FREEPDB1;\n"
    "set serveroutput on size unlimited format wrapped\n"
    "variable cnic_before varchar2(4000)\nvariable cnic_stamp varchar2(4000)\n"
)
STUB_RECOMPUTE = """create or replace procedure slic_zkt_recompute_daily_flags(
    p_body in clob
) authid definer
as
begin
    {body}
end slic_zkt_recompute_daily_flags;
/
"""


def require_isolated(container):
    inspected = subprocess.run(["docker", "inspect", container], check=True,
                               capture_output=True, text=True)
    info = json.loads(inspected.stdout)[0]
    networks = info["NetworkSettings"]["Networks"]
    if len(networks) != 1 or info["HostConfig"].get("PortBindings"):
        raise SystemExit("Refusing a test database with shared networking or published ports")
    network = json.loads(subprocess.check_output(
        ["docker", "network", "inspect", next(iter(networks))]))[0]
    if (info["Config"].get("Labels", {}).get("com.zkt.purpose") != "synthetic-qualification"
            or not network["Internal"]
            or network.get("Labels", {}).get("com.zkt.purpose") != "synthetic-qualification"
            or info["State"].get("Health", {}).get("Status") != "healthy"):
        raise SystemExit(
            "Refusing an unlabelled, externally networked or unhealthy Oracle test container")


def paste_block(path):
    """The one block a person pastes: from the DECLARE line to the final END; line."""
    lines = Path(path).read_text().split("\n")
    starts = [index for index, line in enumerate(lines) if line == "declare"]
    ends = [index for index, line in enumerate(lines) if line == "end;"]
    if len(starts) != 1 or len(ends) != 1 or ends[0] < starts[0]:
        raise SystemExit(f"{path}: expected exactly one top-level DECLARE ... END; block")
    if [line for line in lines[ends[0] + 1:] if line.strip()] != ["/"]:
        raise SystemExit(f"{path}: only the SQL*Plus '/' may follow the block")
    for line in lines[:starts[0]]:
        code = line.strip().lower()
        if code.startswith(("begin", "create", "alter", "drop", "insert", "update", "delete")):
            raise SystemExit(f"{path}: a statement stands before the block: {line}")
    return "\n".join(lines[starts[0]:ends[0] + 1])


def compact(block):
    """The same block without comment lines, blank lines and indentation."""
    lines = [line.strip() for line in block.split("\n")]
    return "\n".join(line for line in lines if line and not line.startswith("--"))


def without_ords(block):
    """The install block for a test schema that has no ORDS."""
    if block.count(REST_REQUIRED.strip()) != 1:
        raise SystemExit("The install block must set c_rest_mode to REQUIRED exactly once")
    return block.replace(REST_REQUIRED.strip(), REST_TEST.strip())


def apex_syntax(block):
    """Text APEX SQL Commands takes for a bind variable or a substitution, even in literals."""
    return re.findall(r":[A-Za-z0-9_]\w*|&\w*", block)


def sqlplus_hazards(block):
    """Lines SQL*Plus would not pass on as they are."""
    return [line for line in block.split("\n")
            if line.strip() in ("/", ".") or line.rstrip().endswith("-") or len(line) > 2000
            or line.startswith("#")]


def literal(text, name):
    found = re.findall(name + r" constant varchar2\(32767\) := q'~(.*?)~';", text, flags=re.S)
    if len(found) != 1:
        raise SystemExit(f"Expected exactly one {name} literal")
    return found[0]


def between(text, start, end):
    first = text.index(start)
    return text[first + len(start):text.index(end, first)]


def check_sources():
    """What must hold for the text a person pastes, before any database is used."""
    install, rollback = paste_block(INSTALL), paste_block(ROLLBACK)
    for name, block in (("install", install), ("rollback", rollback)):
        for form in (block, compact(block)):
            if apex_syntax(form):
                raise SystemExit(f"The {name} block must not contain APEX bind or substitution "
                                 f"syntax: {apex_syntax(form)[:5]}")
            if sqlplus_hazards(form):
                raise SystemExit(f"The {name} block has lines SQL*Plus would change: "
                                 f"{sqlplus_hazards(form)[:3]}")
        if len(compact(block)) >= COMPACT_LIMIT:
            raise SystemExit(f"The compact {name} block is {len(compact(block))} characters; "
                             f"it must stay under {COMPACT_LIMIT}")
    without_ords(install)
    without_ords(compact(install))
    for name in ("c_spec", "c_body"):
        if "~" in literal(INSTALL.read_text(), name):
            raise SystemExit(f"{name} must not contain the q-quote delimiter")
    return install, rollback


def steps(name):
    """The check blocks of one file by step name, with the shared declarations filled in."""
    helpers = (TESTS / "cnic_change_helpers.sql").read_text().rstrip("\n")
    text = (TESTS / name).read_text()
    found = {}
    for title, body in re.findall(r"^-- STEP (\w+)\n(.*?)(?=^-- STEP |\Z)", text, flags=re.S | re.M):
        if body.count("    -- __CNIC_CHANGE_HELPERS__\n") != 1 or title in found:
            raise SystemExit(f"{name}: step {title} must be unique and name the helpers once")
        found[title] = body.replace("    -- __CNIC_CHANGE_HELPERS__", helpers)
    return found


def identity_body(username, digest, split_line=False):
    """A stand-in SLIC_ZKT_IDENTITY_REPAIR_API body: only its first constants matter."""
    gap = "\n        " if split_line else " "
    return (
        "create or replace package body slic_zkt_identity_repair_api as\n"
        f"    c_add_api_username constant varchar2(128) := '{username}';\n"
        f"    c_add_api_password_sha256 constant varchar2(64) :={gap}'{digest}';\n"
        "    procedure get_capabilities is\n    begin\n        null;\n"
        "    end get_capabilities;\nend slic_zkt_identity_repair_api;\n/\n"
    )


def sha256(text):
    return hashlib.sha256(text.encode()).hexdigest()


def run(block):
    return block + "\n/\n"


def must_fail(block):
    """Run a block that has to end in an error; the runner checks which one."""
    return ("whenever sqlerror continue\n" + run(block)
            + "whenever sqlerror exit failure rollback\n")


def use(schema):
    return f"alter session set current_schema = {schema};\n"


def build_scripts():
    """Return the setup, main, ORDS and guard sqlplus scripts."""
    install, rollback = check_sources()
    install_test = without_ords(install)
    template = (TESTS / "cnic_change_schema.sql").read_text()
    truth_spec = between(template, "-- __TRUTH_API_SPEC_START__\n", "-- __TRUTH_API_SPEC_END__")
    date_for = "    function attendance_date_for(p_event_ts in timestamp with time zone) return date;\n"
    if truth_spec.count(date_for) != 1:
        raise SystemExit("Could not build the truth API without attendance_date_for")
    truth_spec_reduced = truth_spec.replace(date_for, "")
    truth_body = (TESTS / "recompute_truth_api_body.sql").read_text()
    real_recompute = literal(RECOMPUTE.read_text(), "c_per_day_ddl") + "\n/\n"
    stub_recompute = STUB_RECOMPUTE.format(body="null;")
    broken_recompute = STUB_RECOMPUTE.format(body="cnic_change_test_missing_object.run;")
    fixture = (TESTS / "cnic_change_fixture.sql").read_text()

    def schema(name, recompute, identity):
        return (template.replace("__SCHEMA__", name)
                .replace("-- __RECOMPUTE_PROCEDURE__", recompute)
                .replace("-- __TRUTH_API_BODY__", truth_body)
                .replace("-- __IDENTITY_REPAIR_BODY__", identity))

    setup = HEADER
    setup += schema(MAIN, real_recompute, identity_body(USERNAME, sha256(PASSWORD)))
    setup += use(MAIN) + fixture
    # Here the digest is in capitals on a line of its own, as the August
    # contract file lays the constant out.
    setup += schema(ORDS, real_recompute,
                    identity_body(USERNAME, sha256(PASSWORD).upper(), split_line=True))
    setup += use(ORDS) + (TESTS / "cnic_change_ords_stub.sql").read_text() + fixture
    setup += schema(GUARD, stub_recompute, identity_body(USERNAME, sha256(PASSWORD)))
    # SQL*Plus drops DBMS_OUTPUT of a failing block, so list errors first, then fail.
    setup += """
begin
    for broken in (
        select owner, object_name, object_type from dba_objects
         where owner like 'CNIC\\_CHG\\_%' escape '\\' and status <> 'VALID'
    ) loop
        dbms_output.put_line('INVALID ' || broken.owner || '.' || broken.object_name
            || ' ' || broken.object_type);
    end loop;
    for err in (select owner, name, type object_type, line, text from dba_errors
                 where owner like 'CNIC\\_CHG\\_%' escape '\\' order by owner, name, sequence) loop
        dbms_output.put_line(err.owner || '.' || err.name || ' ' || err.object_type || ' line '
            || err.line || ': ' || err.text);
    end loop;
end;
/
declare
    l_bad number;
begin
    select count(*) into l_bad from dba_objects
     where owner like 'CNIC\\_CHG\\_%' escape '\\' and status <> 'VALID';
    if l_bad > 0 then
        raise_application_error(-20940, 'CNIC change test schemas did not compile');
    end if;
end;
/
exit success commit
"""

    check = steps("cnic_change_main_checks.sql")
    main_sql = HEADER + use(MAIN)
    main_sql += check["snapshot"] + run(install_test) + check["installed"]
    main_sql += run(install_test) + check["reinstalled"]
    main_sql += run(rollback) + check["removed"] + run(rollback)
    main_sql += run(install_test) + check["behaviour"]
    main_sql += run(rollback) + check["log_kept"] + run(rollback)
    main_sql += run(install_test) + check["final"]
    main_sql += "exit success commit\n"

    # The REST step runs the compact form of the checked-in blocks, unchanged.
    check = steps("cnic_change_ords_checks.sql")
    small_install, small_rollback = compact(install), compact(rollback)
    ords_sql = HEADER + use(ORDS)
    ords_sql += check["ords_snapshot"] + run(small_install) + check["ords_installed"]
    ords_sql += run(small_install) + check["ords_tamper"]
    ords_sql += run(small_install) + check["ords_repaired"]
    ords_sql += run(small_rollback) + check["ords_removed"]
    ords_sql += check["ords_foreign_prefix"] + must_fail(small_install)
    ords_sql += check["ords_foreign_module"] + must_fail(small_rollback) + must_fail(small_install)
    ords_sql += check["ords_refusals_done"]
    ords_sql += "exit success commit\n"

    check = steps("cnic_change_guard_checks.sql")
    snapshot, unchanged = check["guard_snapshot"], check["guard_unchanged"]
    # Built here so the unconfigured values never appear in a checked-in file.
    unconfigured = identity_body("REPLACE" + "_WITH_ADD_API_USERNAME",
                                 "REPLACE" + "_WITH_ADD_64_CHARACTER_SHA256_HEX", split_line=True)
    configured = identity_body(USERNAME, sha256(PASSWORD))
    rotated = identity_body(USERNAME, sha256(ROTATED_PASSWORD))
    guard_sql = HEADER + use(GUARD)
    # The checked-in block needs ORDS: without it nothing may be created.
    guard_sql += snapshot + must_fail(install) + unchanged
    # A package of that name that is not ours.
    guard_sql += ("create or replace package slic_zkt_cnic_change_api as\n"
                  "    procedure something_else;\nend slic_zkt_cnic_change_api;\n/\n")
    guard_sql += snapshot + must_fail(install_test) + must_fail(rollback) + unchanged
    # A table of that name that is not ours.
    guard_sql += "drop package slic_zkt_cnic_change_api;\n"
    guard_sql += "create table slic_zkt_cnic_change_log (id number);\n"
    guard_sql += snapshot + must_fail(install_test) + must_fail(rollback) + unchanged
    # A credential that was never configured.
    guard_sql += "drop table slic_zkt_cnic_change_log purge;\n" + unconfigured
    guard_sql += snapshot + must_fail(install_test) + unchanged
    # A first install whose package body cannot compile: everything is removed again.
    guard_sql += configured + truth_spec_reduced + truth_body
    guard_sql += snapshot + must_fail(install_test) + unchanged
    # A good install, then an upgrade (new credential) that cannot compile:
    # the exact previous package is put back.
    guard_sql += truth_spec + truth_body + run(install_test) + check["guard_installed"]
    guard_sql += truth_spec_reduced + truth_body + rotated
    guard_sql += must_fail(install_test) + check["guard_restored"]
    # The upgrade goes through once the package can compile again.
    guard_sql += truth_spec + truth_body + run(install_test)
    guard_sql += broken_recompute + check["guard_not_ready"]
    guard_sql += stub_recompute + check["guard_ready"]
    guard_sql += "exit success commit\n"
    return setup, main_sql, ords_sql, guard_sql


def sqlplus(container, script, title):
    """Run one sqlplus session, streaming its output, and return (exit code, output)."""
    print(f"===== {title} =====", flush=True)
    started = time.monotonic()
    process = subprocess.Popen(
        ["docker", "exec", "-i", container, "sqlplus", "-s", "/ as sysdba"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    def feed():
        process.stdin.write(script)
        process.stdin.close()

    writer = threading.Thread(target=feed, daemon=True)
    writer.start()
    lines = []
    for line in process.stdout:
        lines.append(line)
        sys.stdout.write(line)
        sys.stdout.flush()
    writer.join()
    code = process.wait()
    print(f"===== {title}: exit {code} after {time.monotonic() - started:.0f} s =====",
          flush=True)
    return code, "".join(lines)


def judge(title, code, output, counts, contains):
    """Fail unless the session ended well and said exactly what was expected."""
    problems = [f"{text!r}: expected {count}, saw {output.count(text)}"
                for text, count in counts.items() if output.count(text) != count]
    problems += [f"missing {text!r}" for text in contains if text not in output]
    if "CNIC_CHANGE_CHECK_FAILED" in output or "SP2-" in output:
        problems.append("a check failed or SQL*Plus rejected a line")
    if code or problems:
        for problem in problems:
            print(f"Unexpected output in {title}:", problem)
        raise SystemExit(f"Oracle CNIC change checks failed in {title} (exit {code})")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--container")
    parser.add_argument("--write-sql", metavar="DIR",
                        help="only write the sqlplus scripts to DIR for review")
    parser.add_argument("--write-paste", metavar="DIR",
                        help="only write the install and rollback blocks to DIR as a person "
                             "pastes them into APEX SQL Commands, in full and in compact form")
    args = parser.parse_args()

    setup, main_sql, ords_sql, guard_sql = build_scripts()
    install, rollback = check_sources()
    print(f"Source checks passed: install block {len(install)} characters "
          f"({len(compact(install))} compact), rollback block {len(rollback)} characters; "
          "no bind or substitution syntax.", flush=True)
    if args.write_paste:
        folder = Path(args.write_paste)
        folder.mkdir(parents=True, exist_ok=True)
        for name, block in (("install", install), ("rollback", rollback)):
            (folder / f"cnic_change_{name}.sql").write_text(block + "\n")
            (folder / f"cnic_change_{name}_compact.sql").write_text(compact(block) + "\n")
        return
    if args.write_sql:
        folder = Path(args.write_sql)
        folder.mkdir(parents=True, exist_ok=True)
        for name, script in (("setup", setup), ("main", main_sql), ("ords", ords_sql),
                             ("guard", guard_sql)):
            (folder / f"cnic_change_{name}.sql").write_text(script)
        return
    if not args.container:
        raise SystemExit("--container is required")
    require_isolated(args.container)

    code, output = sqlplus(args.container, setup, "setup: MAIN, ORDS and GUARD schemas")
    judge("setup", code, output, {"INVALID ": 0}, ())

    code, output = sqlplus(args.container, main_sql,
                           "install, behaviour and rollback on synthetic punches (no ORDS)")
    judge("the main proof", code, output, {
        "cnic_change_result=installed": 3,
        "cnic_change_result=already installed; nothing changed": 1,
        "cnic_change_rest_module=SKIPPED": 4,
        "cnic_change_log_table=created": 2,
        "cnic_change_log_table=already present; not created": 2,
        "cnic_change_package=created": 3,
        "cnic_change_package=already installed; not replaced": 1,
        "cnic_change_package=dropped": 2,
        "cnic_change_package=not present; nothing dropped": 2,
        "cnic_change_log_table=dropped (it was empty)": 1,
        "cnic_change_log_table=not present; nothing dropped": 1,
        "cnic_change_log_table=KEPT with 8 rows": 2,
        "cnic_change_rest_module=not checked, package ORDS is not available here": 4,
        "cnic_change_attendance_rows_changed=0": 8,
        "ORA-": 0,
    }, ("CNIC_CHANGE_INSTALL_IDEMPOTENT_PASSED", "CNIC_CHANGE_ROLLBACK_CLEAN_PASSED",
        "CNIC_CHANGE_BEHAVIOUR_PASSED", "CNIC_CHANGE_ROLLBACK_KEEPS_LOG_PASSED",
        "CNIC_CHANGE_CHECKS_PASSED"))

    code, output = sqlplus(args.container, ords_sql,
                           "REST step against a stand-in for ORDS (compact blocks)")
    judge("the REST proof", code, output, {
        "cnic_change_rest_module=add_cnic_change defined at /add_cnic_change/ with 3 routes": 2,
        "cnic_change_rest_module=already defined; not changed": 1,
        "cnic_change_result=installed": 2,
        "cnic_change_result=already installed; nothing changed": 1,
        "cnic_change_package=created": 1,
        "cnic_change_package=already installed; not replaced": 2,
        "cnic_change_rest_module=add_cnic_change removed": 1,
        "cnic_change_rest_module=SKIPPED": 0,
        "ORA-20966": 2,
        "ORA-20956": 1,
    }, ("CNIC_CHANGE_ORDS_PASSED", "CNIC_CHANGE_ORDS_REFUSALS_PASSED"))

    code, output = sqlplus(args.container, guard_sql, "refusals and the automatic undo")
    judge("the guard proof", code, output, {
        "ORA-20965": 1,
        "ORA-20963": 1,
        "ORA-20957": 1,
        "ORA-20964": 1,
        "ORA-20958": 1,
        "ORA-20962": 1,
        "ORA-20967": 0,
        "cnic_change_result=installed": 2,
        "cnic_change_package=created": 1,
        "cnic_change_package=replaced": 1,
        "cnic_change_test=nothing changed": 5,
    }, ("the new package was dropped and the new log table was dropped",
        "the previous version of the package was put back",
        "Compile errors: package body line",
        "CNIC_CHANGE_RESTORE_PASSED", "CNIC_CHANGE_GUARDS_PASSED"))
    print("Oracle CNIC change checks passed: CNIC_CHANGE_CHECKS_PASSED, CNIC_CHANGE_ORDS_PASSED, "
          "CNIC_CHANGE_GUARDS_PASSED", flush=True)


if __name__ == "__main__":
    main()
