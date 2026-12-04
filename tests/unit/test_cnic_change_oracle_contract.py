"""Static checks of the CNIC change Oracle scripts (no database).

The owner's rule for the production HR database: this update may create its
own new objects and nothing else. These checks read the SQL text and fail when
a script could create over, alter, drop or write anything that is not its own.
The behaviour itself is proved on Oracle by tests/oracle/run_cnic_change_checks.py.
"""
from __future__ import annotations

import importlib.util
from pathlib import Path
import re

import pytest

ROOT = Path(__file__).resolve().parents[2]
ORACLE = ROOT / "deploy" / "add" / "oracle"
INSTALL = ORACLE / "20261204_cnic_change_api.sql"
ROLLBACK = ORACLE / "20261204_cnic_change_api_rollback.sql"
PREFLIGHT = ORACLE / "20261204_cnic_change_api_preflight.sql"
RUNNER = ROOT / "tests" / "oracle" / "run_cnic_change_checks.py"
OWN_NAME = re.compile(r"slic_zkt_cnic_change_(api|log(_pk|_i1|_i2)?)$")
ROW_CHANGE = r"\b(insert\s+into|merge\s+into|delete\s+from|update\s+\w+\s+set)\b"


def _runner():
    spec = importlib.util.spec_from_file_location("run_cnic_change_checks", RUNNER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


runner = _runner()


def _code(text: str) -> str:
    """SQL text in lower case without comments."""
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    return re.sub(r"--[^\n]*", "", text).lower()


def _blocks() -> dict[str, str]:
    """The text a person pastes: each script's one DECLARE ... END; block."""
    return {"install": runner.paste_block(INSTALL), "rollback": runner.paste_block(ROLLBACK)}


def _package_source() -> tuple[str, str]:
    """The package specification and body the install block carries as two literals."""
    text = INSTALL.read_text(encoding="utf-8")
    return runner.literal(text, "c_spec"), runner.literal(text, "c_body")


def _installer_code() -> dict[str, str]:
    """Each block's own code: without comments and without the package source."""
    blocks = _blocks()
    install, count = re.subn(r"q'~.*?~'", "''", blocks["install"], flags=re.S)
    assert count == 2 and "q'~" not in blocks["rollback"]
    return {"install": _code(install), "rollback": _code(blocks["rollback"])}


def test_each_script_is_one_pasteable_block() -> None:
    for path in (INSTALL, ROLLBACK):
        text = path.read_text(encoding="utf-8")
        block = runner.paste_block(path)
        assert block.startswith("declare\n") and block.endswith("\nend;")
        # Outside the block: only SQL*Plus settings, one comment and the "/".
        before, after = text.split(block)
        assert after.strip() == "/"
        outside = re.sub(r"/\*.*?\*/", "", before, flags=re.S)
        assert [line for line in outside.split("\n") if line.strip()] == [
            "set define off", "set serveroutput on", "whenever sqlerror exit failure rollback"]


def test_blocks_are_safe_to_paste_into_apex_sql_commands() -> None:
    for name, block in _blocks().items():
        for form in (block, runner.compact(block)):
            # APEX takes colon-name for a bind variable and ampersand-name for
            # a substitution, even inside a literal.
            assert runner.apex_syntax(form) == [], name
            assert runner.sqlplus_hazards(form) == [], name
            assert form.isascii(), name
        # A comment never holds a lone quote, so no tool that tracks quotes
        # can lose its place in the block.
        comments = [line for line in block.split("\n") if line.strip().startswith("--")]
        assert comments and not [line for line in comments if "'" in line], name
    install = _blocks()["install"]
    # The compact form (no comment lines, no indentation) fits a 32k statement.
    assert len(runner.compact(install)) < runner.COMPACT_LIMIT == 32767
    assert len(runner.compact(install)) < len(install)
    # The package source is quoted with q'~ ... ~' and is one PL/SQL literal each.
    for source in _package_source():
        assert "~" not in source and len(source.encode()) < 32767


def test_scripts_create_alter_and_drop_only_their_own_objects() -> None:
    statement_start = re.compile(
        r"\b(create|alter|drop|truncate|grant|revoke|rename|flashback|comment\s+on|"
        r"lock\s+table|purge\s+(?:table|index|recyclebin))\b")
    own_statement = re.compile(
        r"(?:create\s+or\s+replace\s+package\s+body|create\s+or\s+replace\s+package|"
        r"create\s+table|create\s+index|drop\s+package\s+body|drop\s+package|drop\s+table)"
        r"\s+([a-z0-9_$#\"]+)")
    for name, block in _blocks().items():
        code = _code(block)
        found = list(statement_start.finditer(code))
        assert found, name
        for match in found:
            statement = code[match.start():match.start() + 160]
            target = own_statement.match(statement)
            assert target, f"{name}: unexpected statement: {statement[:80]!r}"
            assert OWN_NAME.match(target.group(1)), f"{name}: touches {target.group(1)}"
        # An index is only ever created on the script's own table.
        for index in re.finditer(r"create\s+index\s+\w+\s+on\s+(\w+)", code):
            assert index.group(1) == "slic_zkt_cnic_change_log"
        # Nothing is recompiled, scheduled or granted.
        for word in ("dbms_utility.compile_schema", "dbms_ddl", "dbms_scheduler", "dbms_job",
                     "utl_recomp", "dbms_redefinition"):
            assert word not in code, (name, word)
    # The rollback drops the package and the table and creates nothing.
    rollback = _installer_code()["rollback"]
    assert "create" not in re.sub(r"install script made|not created", "", rollback)
    assert sorted(re.findall(r"'(drop [a-z_ ]+)'", rollback)) == [
        "drop package slic_zkt_cnic_change_api", "drop table slic_zkt_cnic_change_log purge"]


def test_preflight_only_reads() -> None:
    text = PREFLIGHT.read_text(encoding="utf-8")
    statements = [part.strip() for part in _code(text).split(";") if part.strip()]
    assert len(statements) == 15
    for statement in statements:
        assert statement.startswith("select "), statement[:60]
        assert not re.search(r"\b(insert|update|delete|merge|alter|drop|truncate|grant|begin|"
                             r"declare|execute|call)\b", statement), statement[:60]
        # Only the dictionary and the script's own log table are read.
        tables = re.findall(r"\b(?:from|join)\s+(\w+)", statement)
        assert tables, statement[:60]
        for table in tables:
            assert (table.startswith("user_")
                    or table in ("all_procedures", "dual", "slic_zkt_cnic_change_log")), table
    assert runner.apex_syntax(text) == []
    # It shows the two things the install refuses without: the HR sync job and
    # the user the statements run as.
    assert "from user_scheduler_jobs where job_name = 'pr_sync_attn_from_raw_job'" in " ".join(
        _code(text).split())
    assert "sys_context('userenv', 'current_user')" in _code(text)


def test_every_dynamic_statement_outside_the_package_is_known() -> None:
    allowed = (
        r"p_query into l_n",                                  # count_of: SELECT COUNT(*) only
        r"p_ddl",                                             # run_ddl: package source only
        r"'declare l_type varchar2\(100\) := ords\.source_type_plsql; begin null; end;'",
        r"'drop package body slic_zkt_cnic_change_api'",
        r"'drop package slic_zkt_cnic_change_api'",
        r"'drop table slic_zkt_cnic_change_log purge'",
        r"'create table slic_zkt_cnic_change_log \('",
        r"'create index slic_zkt_cnic_change_log_i1 on slic_zkt_cnic_change_log \(change_id\)'",
        r"'create index slic_zkt_cnic_change_log_i2 on slic_zkt_cnic_change_log'",
        r"'begin ords\.define_module\(p_module_name => ''add_cnic_change'','",
        r"'begin ords\.define_template\(p_module_name => ''add_cnic_change'','",
        r"'begin ords\.delete_module\(p_module_name => ''add_cnic_change''\); end;'",
    )
    for name, code in _installer_code().items():
        statements = re.findall(r"execute\s+immediate\s+(.{0,90})", code)
        assert statements, name
        for statement in statements:
            assert any(re.match(pattern, statement) for pattern in allowed), (name, statement)
        # count_of only ever receives SELECT COUNT(*) text, and run_ddl only the
        # package source or the previous source of the same package.
        for query in re.findall(r"count_of\((.{0,60})", code):
            assert re.match(r"p_query in varchar2|l_named|l_from|c_modules|'select count\(\*\)",
                            query), query
        for ddl in re.findall(r"run_ddl\((.{0,60})", code):
            assert re.match(r"p_ddl in clob|c_spec\)|l_new_body\)|"
                            r"regexp_replace\(l_old_(spec|body),", ddl), ddl
        # No row of any table is changed or locked by the scripts themselves.
        assert not re.search(ROW_CHANGE, code), name
        assert not re.search(r"\bfor\s+update\b", code), name


def test_package_writes_only_cnic_datasync_and_its_own_log() -> None:
    spec, body = _package_source()
    code = _code(body)
    assert not re.search(ROW_CHANGE, _code(spec))
    # Every row-changing statement in the package.
    writes = re.findall(r"\b(insert\s+into|merge\s+into|delete\s+from|(?<!for )update)\s+(\w+)",
                        code)
    assert sorted(writes) == [("insert into", "slic_zkt_cnic_change_log"),
                              ("update", "hr_raw_attn_capture_events"),
                              ("update", "hr_raw_attn_capture_events")]
    move, put_back = re.findall(r"update hr_raw_attn_capture_events d\s+set(.*?)where(.*?);",
                                code, flags=re.S)
    # The move: CNIC and DATASYNC of a named punch that still holds the old CNIC.
    assert " ".join(move[0].split()) == "d.cnic = l_new, d.datasync = 0"
    assert " ".join(move[1].split()) == (
        "d.raw_capture_id = l_items(i).raw_id and d.cnic = l_items(i).old_cnic")
    # After the recompute: DATASYNC only, back to what a punch this request
    # did not move had before, and only where its two flags are as they were.
    assert " ".join(put_back[0].split()) == "d.datasync = l_was.datasync"
    assert " ".join(put_back[1].split()) == (
        "d.raw_capture_id = to_number(l_key) and d.check_in || '/' || d.check_out = l_was.flags"
        " and d.datasync = 0")
    # Tried only for a punch that had a flag and was not at DATASYNC 0 already.
    assert re.search(r"if nvl\(l_was\.datasync, 1\) <> 0 and l_was\.flags <> 'f/f' then\s+"
                     r"update hr_raw_attn_capture_events d\s+set d\.datasync = l_was\.datasync",
                     code)
    # A moved punch is taken off that list before the recompute runs.
    assert (code.index("l_locked.delete(to_char(l_items(i).raw_id));")
            < code.index("slic_zkt_recompute_daily_flags(")
            < code.index("set d.datasync = l_was.datasync"))
    assert "select d.raw_capture_id, d.check_in || '/' || d.check_out, d.datasync" in code
    # One dynamic call, to the existing recompute procedure, and nothing else.
    assert re.findall(r"execute\s+immediate\s+(.{0,70})", code) == [
        "'begin slic_zkt_recompute_daily_flags(' || c_colon || 'events); end;'"]
    # A phone punch is judged before anything else and never reaches the update.
    assert code.index("'not_biometric'") < code.index("'source_mismatch'")
    assert code.index("'source_mismatch'") < code.index("'already'") < code.index("'other_cnic'")
    assert "nvl(l_source, 'biometric') <> 'biometric'" in code
    assert "nvl(d.source, 'biometric') = 'biometric'" in code
    # Rows are locked without waiting, in the recompute procedure's own order.
    locks = re.findall(r"order by ([^;]*?)\s+for update (\w+);", code)
    assert locks == [("d.event_timestamp, d.event_uid", "nowait")]
    assert "order by cnic, attendance_date;" in code
    assert "pragma exception_init(e_row_locked, -54);" in code
    # One transaction: a single commit, just before the answer is written.
    assert code.count("commit;") == 1
    assert re.search(r"commit;\s+send_json\(200, l_json\);", code)


def test_hr_tables_are_only_read() -> None:
    _, body = _package_source()
    code = _code(body)
    for table in ("hr_employee_attendance", "hr_employee"):
        uses = [found.start() for found in re.finditer(rf"\b{table}\b", code)]
        assert uses, table
        for start in uses:
            assert re.search(r"from\s+$", code[:start]), (table, code[start - 40:start + 30])
    # Outside the package the names appear only as text for dictionary look-ups.
    for name, outside in _installer_code().items():
        for found in re.finditer(r"hr_employee(_attendance)?\b", outside):
            assert outside[found.start() - 1] == "'", (name, outside[found.start() - 30:])
    # HR's own code and the August repair add-on are never called.
    for other in ("hr_attendance_pkg", "slic_zkt_downstream", "slic_zkt_id_repair",
                  "slic_zkt_identity_repair_api", "dbms_scheduler", "dbms_job"):
        assert other not in code, other
    # HR's sync job is only ever looked up by name in two dictionary views.
    flat = " ".join(code.split())
    assert flat.count("pr_sync") == 2
    assert "from user_scheduler_jobs where job_name = 'pr_sync_attn_from_raw_job'" in flat
    assert ("from user_scheduler_running_jobs where job_name in ('pr_sync_attn_from_raw_job',"
            " 'hr_attendance_daily_job')") in flat


def test_rest_routes_live_in_a_module_of_their_own() -> None:
    for name, block in _blocks().items():
        code = _code(block)
        calls = re.findall(r"ords\.(define_\w+|delete_\w+|enable_\w+|set_\w+|publish_\w+|"
                           r"create_\w+|drop_\w+|rename_\w+)\(([^)]*)", code)
        assert calls, name
        for call, arguments in calls:
            assert call in ("define_module", "define_template", "define_handler",
                            "delete_module"), call
            assert arguments.startswith("p_module_name => ''add_cnic_change''"), (name, call)
        # The existing module is never named, and nothing reaches into ORDS' own schema.
        assert "raw_attendance_capture" not in code and "/raw_attn_capture_event" not in code
        assert "ords_metadata" not in code and "apex_" not in code
    install = _installer_code()["install"]
    assert "p_base_path => ''/add_cnic_change/''" in install
    assert install.count("p_items_per_page => 0") == 2          # the module and every handler
    assert "add_route('capabilities', 'get', 'get_capabilities');" in install
    assert "add_route('preview', 'post', 'post_preview(' || chr(58) || 'body_text)');" in install
    assert "add_route('changes', 'post', 'post_change(' || chr(58) || 'body_text)');" in install
    assert install.count("add_route(") == 4                     # the procedure and three routes
    assert re.search(r"if rest_state <> 'same' then\s+raise_application_error", install)
    assert re.search(r"end if;\s+commit;", install) and install.count("commit;") == 1


def test_production_cannot_skip_the_rest_routes() -> None:
    block = _blocks()["install"]
    install = _installer_code()["install"]
    # The checked-in block requires ORDS; only the runner's one replacement changes that.
    assert block.count(runner.REST_REQUIRED) == 1
    assert block.count("TEST_WITHOUT_ORDS") == 1                # the refusal test, not a setting
    assert runner.without_ords(block).count("'TEST_WITHOUT_ORDS';") == 1
    with pytest.raises(SystemExit):
        runner.without_ords(block.replace("'REQUIRED'", "'OPTIONAL'"))
    # Missing ORDS stops the install before anything is created, and the test
    # value is refused whenever ORDS exists.
    assert "c_rest_mode = 'required' and not l_ords" in install
    assert ("c_rest_mode <> 'required' and (l_ords or c_rest_mode <> 'test_without_ords')"
            in install)
    refusal = install.index("c_rest_mode = 'required' and not l_ords")
    assert refusal < install.index("l_stage := 'table';") < install.index("create table")
    # The step is skipped only when ORDS is missing, and it says so.
    assert re.search(r"if not l_ords then\s+say\('rest_module=skipped", install)


def test_rollback_removes_nothing_when_it_cannot_see_the_rest_module() -> None:
    block = _blocks()["rollback"]
    rollback = _installer_code()["rollback"]
    # The same switch as the install, and the same single replacement by the runner.
    assert block.count(runner.REST_REQUIRED) == 1
    assert block.count("TEST_WITHOUT_ORDS") == 1
    assert runner.without_ords(block).count("'TEST_WITHOUT_ORDS';") == 1
    assert "(c_rest_mode = 'required' and not l_ords)" in rollback
    assert ("c_rest_mode <> 'required' and (l_ords or c_rest_mode <> 'test_without_ords')"
            in rollback)
    # Refused before the module, the package or the table is looked at or removed.
    refusal = rollback.index("refuse(-20955")
    assert refusal < rollback.index("refuse(-20956") < rollback.index("ords.delete_module")
    assert refusal < rollback.index("'drop package slic_zkt_cnic_change_api'")
    assert refusal < rollback.index("'drop table slic_zkt_cnic_change_log purge'")
    # Without ORDS the module is reported as not checked only in the test mode.
    assert re.search(r"else\s+say\('rest_module=not checked, test database without ords",
                     rollback)


def test_both_blocks_refuse_to_run_for_another_user_than_the_schema() -> None:
    # Package ORDS works on the user who runs it, the object checks on the
    # current schema. When the two differ nothing may be created or removed.
    codes = _installer_code()
    test = "if l_ords and sys_context('userenv', 'current_user') <> l_owner then"
    for name, first_change in (("install", "l_stage := 'table';"),
                               ("rollback", "ords.delete_module")):
        code = codes[name]
        assert code.count(test) == 1, name
        assert "l_owner constant varchar2(128) := sys_context('userenv', 'current_schema');" in code
        assert code.index("l_ords := ords_available;") < code.index(test) < code.index(
            first_change), name
    assert re.search(re.escape(test) + r"\s+stop\(-20965,", codes["install"])
    assert re.search(re.escape(test) + r"\s+refuse\(-20955,", codes["rollback"])
    assert codes["rollback"].index(test) < codes["rollback"].index("'drop package")


def test_package_keeps_no_state() -> None:
    # A package whose package-level items are all literal constants (and
    # exceptions) has no state, so replacing it never gives a session that
    # used it ORA-04068. A constant built from an expression, such as
    # chr(58), does not count as a literal.
    for source in _package_source():
        code = _code(source)
        head = re.split(r"\n\s*(?:function|procedure)\s", code, maxsplit=1)[0]
        declarations = [" ".join(part.split()) for part in head.split(";")[:-1]]
        declarations[0] = declarations[0].split(" as ", 1)[1]
        assert declarations
        for declaration in declarations:
            assert re.fullmatch(
                r"\w+ constant (?:varchar2\(\d+\)|pls_integer) := (?:'[^']*'|\d+)"
                r"|\w+ exception|pragma exception_init\(\w+, -\d+\)", declaration), declaration
    _, body = _package_source()
    code = _code(body)
    # The colon the package needs is a local constant of the one procedure that uses it.
    assert code.count("c_colon constant varchar2(1) := chr(58);") == 1
    assert code.index("procedure post_change(p_body in clob) is") < code.index("c_colon constant")
    assert "c_ts_format" not in code


def test_package_holds_back_while_the_hr_sync_job_runs() -> None:
    _, body = _package_source()
    code = _code(body)
    flat = " ".join(code.split())
    assert ("procedure stop_if_sync_runs is l_count number; begin select count(*) into l_count"
            " from user_scheduler_running_jobs where job_name in ('pr_sync_attn_from_raw_job',"
            " 'hr_attendance_daily_job'); if l_count > 0 then raise_application_error(-20953,") in flat
    # Looked at before anything is read or locked, and again as the last
    # thing before the one commit.
    assert code.count("stop_if_sync_runs;") == 3              # the END line and two calls
    change = code[code.index("procedure post_change(p_body in clob) is"):]
    assert change.count("stop_if_sync_runs;") == 2
    assert change.index("stop_if_sync_runs;") < change.index("look(l_items(i));")
    assert re.search(r"stop_if_sync_runs;\s+commit;\s+send_json\(200, l_json\);", change)
    # Not ready when that job is not a job of this schema; the install checks it too.
    assert "from user_scheduler_jobs where job_name = 'pr_sync_attn_from_raw_job'" in flat
    install = " ".join(_installer_code()["install"].split())
    assert ("from all_scheduler_jobs where owner = l_owner and job_name ="
            " 'pr_sync_attn_from_raw_job'; if l_count <> 1 then stop(-20961,") in install
    assert install.index("from all_scheduler_jobs") < install.index("l_stage := 'table';")


def test_only_the_stored_day_of_a_moved_punch_is_recomputed() -> None:
    _, body = _package_source()
    code = _code(body)
    # The day sent to the recompute procedure is the stored ATTENDANCE_DATE,
    # never a day worked out from the punch time.
    assert "to_char(l_items(i).att_date, 'yyyy-mm-dd') || 't12'" in code
    events = code[code.index("function events_json return clob is"):code.index("end events_json;")]
    assert "att_date" in events and "punch_time" not in events and "event_timestamp" not in events
    assert events.count("l_items(i).old_text || l_noon") == 1
    assert events.count("l_new_text || l_noon") == 1
    for gone in ("ts_text", "noon_text", "attendance_date_for(d.event_timestamp)"):
        assert gone not in code, gone


def test_old_employee_days_counts_what_this_change_moved() -> None:
    _, body = _package_source()
    code = _code(body)
    days = code[code.index("function old_employee_days return number is"):
                code.index("end old_employee_days;")]
    flat = " ".join(days.split())
    # A punch answered ALREADY counts when the log shows this change moved it.
    assert ("if l_items(i).state = 'already' then select count(*) into l_logged"
            " from slic_zkt_cnic_change_log g where g.event_uid = l_items(i).event_uid"
            " and g.change_id = l_change_id and g.old_cnic = l_items(i).old_cnic"
            " and g.new_cnic = l_new; end if;") in flat
    assert "l_items(i).moved := l_items(i).state = 'updated' or l_logged > 0;" in flat
    assert flat.count(".moved and ") == 2 and "state = 'updated' and" not in flat


def test_full_and_compact_blocks_install_the_same_package() -> None:
    def bare(text: str) -> str:
        # What the install script's same() compares.
        text = re.sub(r"^\s*--.*$", "", text, flags=re.M)
        return re.sub(r"^createorreplace", "", re.sub(r"\s+", "", text), flags=re.I)

    full, small = _package_source(), tuple(
        runner.literal(runner.compact(INSTALL.read_text(encoding="utf-8")), name)
        for name in ("c_spec", "c_body"))
    for whole, compact in zip(full, small):
        # The compact block drops the comment lines of the package as well ...
        assert re.sub(r"\s+", "", whole) != re.sub(r"\s+", "", compact)
        # ... so same() must not count them, or a second run in the other
        # form would replace the installed package.
        assert bare(whole) == bare(compact)
    install = _installer_code()["install"]
    # Written as -{2}: two hyphens in a row never stand inside a text literal,
    # so nothing that looks for comments can take the rest of the line for one.
    assert ("p_text, '^\\s*-{2}.*$', '', 1, 0, 'm'), '\\s+', ''), '^createorreplace', '', 1, 1, 'i');"
            in install)
    for block in _blocks().values():
        for line in block.split("\n"):
            assert "--" not in line or line.strip().startswith("--"), line
    assert "return nvl(dbms_lob.compare(bare(p_installed), bare(p_ddl)), 1) = 0;" in install
    # No comment follows code on a line of the package: only whole comment
    # lines differ between the two forms.
    for source in full:
        for line in source.split("\n"):
            if "--" in line and not line.strip().startswith("--"):
                raise AssertionError(line)


def test_answers_never_carry_oracle_error_text_names_or_cnics() -> None:
    spec, body = _package_source()
    code = _code(spec + body)
    for forbidden in ("sqlerrm", "format_error_stack", "employee_name", "dbms_output"):
        assert forbidden not in code, forbidden
    # format_error_backtrace is read only for the failing line number.
    assert code.count("dbms_utility.format_error_backtrace") == 3
    assert "regexp_substr(p_backtrace, 'line ([0-9]+)', 1, 1, 'i', 1)" in code
    # Every answer is written by send_json, and no CNIC value is put into one.
    answers = re.findall(r"send_json\(\s*(\d+|p_status),(.*?)\);", code, flags=re.S)
    assert [status for status, _ in answers] == ["p_status", "500", "200", "200", "200"]
    assert code.count("send_json(") == 6 and code.count("htp.") == 1
    for _, text in answers:
        assert "cnic_number" not in text and "old_text" not in text and "l_new_text" not in text
    assert not re.search(r"put\('(old_cnic|new_cnic|cnic|employee_name|name)'", code)
    # The contract's states, codes and keys.
    for word in ("'updated'", "'already'", "'not_in_oracle'", "'review'", "'source_mismatch'",
                 "'other_cnic'", "'not_biometric'", "'contract_version_unsupported'",
                 "'batch_limit'", "'invalid_request'", "'invalid_item'", "'duplicate_event_uid'",
                 "'add_only_auth_required'", "'not_ready'", "cnic_change_failed",
                 "oracle_sqlcode", "failure_line", "old_employee_days", "new_cnic_in_hr",
                 "old_cnic_in_hr", "old_cnic_rows", "old_cnic_unsynced_rows", "add_only_auth",
                 '"ready"', "to_number(p_text, '9999999999999')"):
        assert word in code, word
    assert "c_batch_limit constant pls_integer := 100;" in code
    assert "fail(401, 'add_only_auth_required');" in code and "fail(409, 'not_ready');" in code


def test_credential_is_copied_and_never_written_in_a_file() -> None:
    files = [INSTALL, ROLLBACK, PREFLIGHT, RUNNER, Path(__file__)]
    files += sorted((ROOT / "tests" / "oracle").glob("cnic_change_*.sql"))
    assert len(files) >= 11
    placeholders = ("REPLACE" + "_WITH_ADD_API_USERNAME",
                    "REPLACE" + "_WITH_ADD_64_CHARACTER_SHA256_HEX")
    for path in files:
        text = path.read_text(encoding="utf-8")
        for placeholder in placeholders:
            assert placeholder not in text, path.name
        # No password digest is written anywhere.
        assert not re.search(r"\b[0-9a-fA-F]{64}\b", text), path.name
    install = _installer_code()["install"]
    assert "source_of('slic_zkt_identity_repair_api', 'package body', 12)" in install
    assert "'replace' || '_with'" in install
    assert "regexp_like(l_digest, '^[0-9a-f]{64}$')" in install
    # The two values go into the package source and are never printed or raised.
    for value in ("l_user", "l_digest", "l_head", "l_new_body"):
        uses = re.findall(rf"[^\n]*\b{value}\b[^\n]*", install)
        assert uses, value
        for line in uses:
            assert not re.search(r"say\(|dbms_output|raise_application_error|stop\(", line), line
    text = INSTALL.read_text(encoding="utf-8")
    assert text.count("CNIC_CHANGE_USERNAME_GOES_HERE") == 2
    assert text.count("CNIC_CHANGE_DIGEST_GOES_HERE") == 2


def test_install_and_rollback_agree_on_what_is_theirs() -> None:
    codes = _installer_code()
    install, rollback = codes["install"], codes["rollback"]
    for text in ("c_api constant varchar2(30) := 'slic_zkt_cnic_change_api';",
                 "c_log constant varchar2(30) := 'slic_zkt_cnic_change_log';",
                 "c_marker constant varchar2(30) := 'cnic_change_api_marker';"):
        assert text in install and text in rollback, text
    pattern = r"c_log_columns constant varchar2\(400\) :=(.*?);"
    columns = re.search(pattern, install, flags=re.S).group(1)
    assert columns == re.search(pattern, rollback, flags=re.S).group(1)
    assert "".join(re.findall(r"'([^']*)'", columns)).split("|") == [
        "log_id=number", "change_id=varchar2(36)", "event_uid=varchar2(150)",
        "raw_capture_id=number", "device_serial=varchar2(400)", "user_id=varchar2(200)",
        "old_cnic=number", "new_cnic=number", "old_datasync=number", "attendance_date=date",
        "requested_by=varchar2(120)", "changed_at=timestamp(6) with time zone"]
    # The marker the scripts look for is in the package specification itself.
    spec, _ = _package_source()
    assert "'cnic_change_api_marker " in spec and "authid definer" in spec
    # Both refuse what is not theirs before they change anything.
    assert install.index("stop(-20963") < install.index("stop(-20964") < install.index(
        "stop(-20966") < install.index("l_stage := 'table';")
    assert rollback.index("refuse(-20958") < rollback.index("ords.delete_module") < rollback.index(
        "'drop package slic_zkt_cnic_change_api'")
    # Each error number of a refusal is used for one kind of reason only.
    assert sorted(set(re.findall(r"stop\((-\d+)", install))) == [
        "-20960", "-20961", "-20962", "-20963", "-20964", "-20965", "-20966"]
    assert sorted(set(re.findall(r"refuse\((-\d+)", rollback))) == [
        "-20955", "-20956", "-20957", "-20958"]
    # The rollback keeps a log that has rows.
    assert re.search(r"if l_count = 0 then\s+execute immediate 'drop table", rollback)
    assert "log_table=kept with" in rollback


def test_sources_are_well_formed() -> None:
    """Block words and brackets balance: a cheap guard against a lost END or bracket."""
    for source in _package_source() + tuple(_installer_code().values()):
        code = re.sub(r"'(?:[^']|'')*'", "''", _code(source))
        assert code.count("(") == code.count(")")
        words = re.findall(r"\b(end\s+if|end\s+loop|if|loop|case|begin|end)\b", code)
        depth = {"if": 0, "loop": 0, "case": 0, "begin": 0}
        for word in (" ".join(word.split()) for word in words):
            if word in depth:
                depth[word] += 1
            elif word != "end":
                depth[word.split()[1]] -= 1
                assert depth[word.split()[1]] >= 0
            elif depth["case"]:
                depth["case"] -= 1                      # the END of a CASE expression
            else:
                depth["begin"] -= 1
        assert depth["if"] == 0 and depth["loop"] == 0 and depth["case"] == 0
        # A package ends with one END more than it has BEGINs.
        is_package = code.lstrip().startswith("create or replace package")
        assert depth["begin"] == (-1 if is_package else 0)


def test_ci_proves_the_procedure_on_oracle() -> None:
    workflow = (ROOT / ".github" / "workflows" / "add-ci.yml").read_text(encoding="utf-8")
    job = workflow[workflow.index("\n  oracle-projection:"):workflow.index("\n  containers:")]
    recompute = job.index("run_recompute_checks.py --container zkt-oracle-ci")
    ours = job.index(
        "      - name: Prove the CNIC change procedure on synthetic data\n"
        "        run: python3 tests/oracle/run_cnic_change_checks.py --container zkt-oracle-ci\n")
    assert recompute < ours < job.index("oracle_test_container.py stop")
    assert job.count("run_cnic_change_checks.py") == 1


def test_runner_builds_every_session_from_the_real_files() -> None:
    setup, main_sql, ords_sql, guard_sql = runner.build_scripts()
    install, rollback = runner.paste_block(INSTALL), runner.paste_block(ROLLBACK)
    install_test, rollback_test = runner.without_ords(install), runner.without_ords(rollback)
    # The main proof pastes the checked-in blocks with only the one test line
    # changed: the install in full and in compact form, each after the other.
    assert main_sql.count(install_test) == 3 and main_sql.count(rollback_test) == 4
    assert main_sql.count(runner.compact(install_test)) == 2
    assert (main_sql.index(install_test) < main_sql.index(runner.compact(install_test))
            < main_sql.rindex(runner.compact(install_test)) < main_sql.rindex(install_test))
    assert install not in main_sql and rollback not in main_sql
    # The REST proof pastes the checked-in blocks, compact and otherwise
    # unchanged: once each as the DBA login (refused), the rest as the
    # schema's own user.
    small_install, small_rollback = runner.compact(install), runner.compact(rollback)
    assert ords_sql.count(small_install) == 7 and ords_sql.count(small_rollback) == 3
    assert ords_sql.count(runner.as_owner(small_install)) == 6
    assert ords_sql.count(runner.as_owner(small_rollback)) == 2
    assert runner.as_owner(small_install) == (
        "declare\n    l_block clob := q'!" + small_install + "!';\n"
        "begin\n    cnic_test_run_as_owner(l_block);\nend;")
    assert "!" not in small_install and "!" not in small_rollback
    assert "'TEST_WITHOUT_ORDS';" not in ords_sql
    # That user has only the rights preflight query 10 asks for.
    assert ("grant create table, create procedure, create sequence to cnic_chg_ords;\n"
            "create or replace procedure cnic_test_run_as_owner(p_block in clob) authid definer\n"
            in setup)
    # The guard proof runs each unchanged block once: without ORDS both must refuse.
    assert guard_sql.count(install) == 1 and guard_sql.count(install_test) == 8
    assert guard_sql.count(rollback) == 1 and guard_sql.count(rollback_test) == 2
    for script in (main_sql, ords_sql, guard_sql):
        assert "__CNIC_CHANGE_HELPERS__" not in script and "-- STEP" not in script
        assert script.rstrip().endswith("exit success commit")
    # Every test schema has a stand-in for the HR sync job, created disabled.
    assert setup.count(".PR_SYNC_ATTN_FROM_RAW_JOB',") == 3
    assert setup.count("enabled => false,") == 3 and "__SYNC_JOB" not in guard_sql
    # The real recompute procedure is the one the package calls in the proof.
    assert setup.count("create or replace procedure slic_zkt_recompute_daily_flags(") == 3
    assert setup.count("l_cnics(i)") >= 8
    assert "CNIC_CHANGE_CHECKS_PASSED" in main_sql
