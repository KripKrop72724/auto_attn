set define off
set serveroutput on
whenever sqlerror exit failure rollback

/*
  CNIC change: move punches the dashboard names from an old CNIC to a new
  CNIC in HR_RAW_ATTN_CAPTURE_EVENTS (design: docs/cnic-change.md).

  This script only CREATES its own new objects:
  - table SLIC_ZKT_CNIC_CHANGE_LOG (primary key SLIC_ZKT_CNIC_CHANGE_LOG_PK,
    indexes SLIC_ZKT_CNIC_CHANGE_LOG_I1 and _I2): one row per punch moved;
  - package SLIC_ZKT_CNIC_CHANGE_API (get_capabilities, post_preview,
    post_change);
  - REST module add_cnic_change at /add_cnic_change/ with three routes:
    GET capabilities, POST preview, POST changes.

  It never creates over, replaces, recompiles, alters, drops or locks any
  existing object, and installing changes no row of data. The existing REST
  module at /raw_attn_capture_event/ is not touched.

  What the package does when the dashboard calls it (never at install time):
  - accepts only the dashboard repair credential. The script copies the user
    name and the password digest from the installed
    SLIC_ZKT_IDENTITY_REPAIR_API body, so nobody types or sees them;
  - POST changes: for each named punch (by EVENT_UID) it checks the row is a
    biometric punch of the named terminal and terminal user, changes CNIC from
    the old to the new value, sets DATASYNC = 0, writes one log row, and calls
    SLIC_ZKT_RECOMPUTE_DAILY_FLAGS once for the old and new CNIC on the
    stored ATTENDANCE_DATE of those punches, and on no other day. HR's own
    5-minute sync then applies the punch to the new employee.
    That procedure is used as it is. It also sets DATASYNC = 0 on the other
    flagged punches of those days; where such a punch still has the two
    flags it had, the package puts its DATASYNC back. So a punch the request
    does not move (a phone punch, a punch answered REVIEW, another person's
    punch) is left exactly as it was, unless moving a punch really changed
    which punch is the first or the last of that day;
  - it holds back while HR's sync job PR_SYNC_ATTN_FROM_RAW_JOB is running:
    that job reads a punch first and marks it as synced later, so a punch
    moved in between could be marked without reaching the new employee. The
    request then changes nothing and answers 500 with oracle_sqlcode -20953,
    and the dashboard asks again. The package looks before it starts and
    again just before it commits. It reports ready = false if that job is no
    longer a job of this schema under that name;
  - it only reads HR_EMPLOYEE and HR_EMPLOYEE_ATTENDANCE, never changes a
    MOBILE row's CNIC, and never returns a name or a CNIC;
  - old_employee_days counts the punches this change moved: in this request,
    or in an earlier delivery of the same request (same change_id) that the
    log shows, so a repeat after a lost answer gives the same number;
  - the package keeps no state (every package-level constant is a literal),
    so a session that used it before a reinstall does not get ORA-04068;
  - locks: every affected employee-day is locked first, in the order
    SLIC_ZKT_RECOMPUTE_DAILY_FLAGS uses (CNIC, then date, then punch time),
    and without waiting. If another session holds one of those rows the
    request lets go of everything, tries again a few times and then answers
    500 with oracle_sqlcode -54, and the dashboard asks again later. So a
    request does not queue behind a live punch or HR's sync, and taking its
    locks cannot be part of a deadlock.

  Guards: nothing is created (ORA-20960 to ORA-20966) unless the tables have
  the expected columns, SLIC_ZKT_RECOMPUTE_DAILY_FLAGS and SLIC_ZKT_TRUTH_API
  are VALID, PR_SYNC_ATTN_FROM_RAW_JOB is a scheduler job of this schema, the
  credential can be read, the new names are free or are this script's own,
  package ORDS can be called, and the block is run by the schema's own user
  (package ORDS defines routes for the user who runs it, so a DBA login that
  only switches its current schema to this one is refused). If the new
  package does not compile, or the REST routes cannot be defined, what this
  run created is removed again (or the previous version of this package is
  put back) and ORA-20969 or ORA-20968 says so with the cause. Running the
  script again is safe, in the full or in the compact form, whichever was
  used before: it reports "already installed" and changes nothing.

  How to apply, as the schema that owns HR_RAW_ATTN_CAPTURE_EVENTS (the APEX
  parsing schema, SLIC_HRM):
  - APEX > SQL Workshop > SQL Commands: paste only the block from DECLARE to
    the final END; and Run. The SET and WHENEVER lines above it are for
    SQL*Plus. DBMS Output lines starting with cnic_change_ report each step.
    The block is about 42,000 characters. If SQL Commands refuses that size,
    "python3 tests/oracle/run_cnic_change_checks.py --write-paste DIR" writes
    the same block without comment lines and indentation (under 32,767
    characters); CI proves that form as well.
  - Look first: 20261204_cnic_change_api_preflight.sql (read-only queries).
  - Undo: 20261204_cnic_change_api_rollback.sql removes the REST module and
    the package, and the log table only when it is empty. It removes nothing
    when it cannot see the REST module.
*/
declare
  -- REQUIRED: the REST routes must be defined, and the script stops when
  -- package ORDS is missing. Only the CI runner changes this value, for its
  -- test database without ORDS; the script refuses that value when ORDS exists.
  c_rest_mode constant varchar2(30) := 'REQUIRED';
  c_api constant varchar2(30) := 'SLIC_ZKT_CNIC_CHANGE_API';
  c_log constant varchar2(30) := 'SLIC_ZKT_CNIC_CHANGE_LOG';
  c_raw constant varchar2(30) := 'HR_RAW_ATTN_CAPTURE_EVENTS';
  c_day constant varchar2(30) := 'HR_EMPLOYEE_ATTENDANCE';
  c_marker constant varchar2(30) := 'cnic_change_api_marker';
  c_log_columns constant varchar2(400) :=
    'LOG_ID=NUMBER|CHANGE_ID=VARCHAR2(36)|EVENT_UID=VARCHAR2(150)|RAW_CAPTURE_ID=NUMBER'
    || '|DEVICE_SERIAL=VARCHAR2(400)|USER_ID=VARCHAR2(200)|OLD_CNIC=NUMBER|NEW_CNIC=NUMBER'
    || '|OLD_DATASYNC=NUMBER|ATTENDANCE_DATE=DATE|REQUESTED_BY=VARCHAR2(120)'
    || '|CHANGED_AT=TIMESTAMP(6) WITH TIME ZONE';
  -- The schema being changed: the APEX parsing schema (SLIC_HRM).
  l_owner constant varchar2(128) := sys_context('userenv', 'current_schema');

  c_spec constant varchar2(32767) := q'~create or replace package slic_zkt_cnic_change_api authid definer as
  -- Moves punches the dashboard names from an old CNIC to a new CNIC
  -- (docs/cnic-change.md, REST contract 1).
  c_installed_by constant varchar2(60) := 'cnic_change_api_marker 20261204_cnic_change_api.sql';
  procedure get_capabilities;
  procedure post_preview(p_body in clob);
  procedure post_change(p_body in clob);
end slic_zkt_cnic_change_api;~';

  c_body constant varchar2(32767) := q'~create or replace package body slic_zkt_cnic_change_api as
  c_add_api_username constant varchar2(128) := 'CNIC_CHANGE_USERNAME_GOES_HERE';
  c_add_api_password_sha256 constant varchar2(64) := 'CNIC_CHANGE_DIGEST_GOES_HERE';
  -- Every constant here is a plain literal, so the package keeps no state
  -- and no session meets ORA-04068 after it is installed again.
  c_batch_limit constant pls_integer := 100;
  c_lock_attempts constant pls_integer := 5;
  e_response_sent exception;
  e_row_locked exception;
  pragma exception_init(e_row_locked, -54);

  function sha256(p_value in varchar2) return varchar2 is
    l_digest varchar2(64);
  begin
    select lower(rawtohex(standard_hash(nvl(p_value, chr(0)), 'SHA256')))
      into l_digest
      from dual;
    return l_digest;
  end sha256;

  procedure send_json(p_status in number, p_body in clob) is
    l_offset pls_integer := 1;
    l_length pls_integer := nvl(dbms_lob.getlength(p_body), 0);
    l_reason varchar2(30);
  begin
    l_reason := case p_status
      when 200 then 'OK'
      when 400 then 'Bad Request'
      when 401 then 'Unauthorized'
      when 409 then 'Conflict'
      else 'Internal Server Error'
    end;
    owa_util.status_line(p_status, l_reason, false);
    owa_util.mime_header('application/json', false);
    owa_util.http_header_close;
    while l_offset <= l_length loop
      htp.prn(dbms_lob.substr(p_body, 8000, l_offset));
      l_offset := l_offset + 8000;
    end loop;
  end send_json;

  procedure fail(p_status in number, p_code in varchar2) is
  begin
    send_json(p_status, '{"success": false, "error_code": "' || p_code || '"}');
    raise e_response_sent;
  end fail;

  -- Any other error: undo the whole request and say only where it failed.
  procedure send_failure(p_sqlcode in number, p_backtrace in varchar2) is
    l_line varchar2(12) := regexp_substr(p_backtrace, 'line ([0-9]+)', 1, 1, 'i', 1);
  begin
    rollback;
    send_json(
      500,
      '{"success": false, "error_code": "CNIC_CHANGE_FAILED", "oracle_sqlcode": '
      || to_char(p_sqlcode) || ', "failure_line": ' || nvl(l_line, 'null') || '}');
  end send_failure;

  procedure require_add_auth is
    l_username varchar2(512);
    l_password varchar2(1024);
  begin
    l_username := coalesce(
      owa_util.get_cgi_env('HTTP_X_API_USERNAME'),
      owa_util.get_cgi_env('X_API_USERNAME'),
      owa_util.get_cgi_env('X-API-Username'),
      owa_util.get_cgi_env('x-api-username'));
    l_password := coalesce(
      owa_util.get_cgi_env('HTTP_X_API_PASSWORD'),
      owa_util.get_cgi_env('X_API_PASSWORD'),
      owa_util.get_cgi_env('X-API-Password'),
      owa_util.get_cgi_env('x-api-password'));
    if nvl(l_username, chr(0)) <> c_add_api_username
       or sha256(nvl(l_password, chr(0))) <> lower(c_add_api_password_sha256) then
      fail(401, 'ADD_ONLY_AUTH_REQUIRED');
    end if;
  end require_add_auth;

  function json_bool(p_value in boolean) return varchar2 is
  begin
    return case when p_value then 'true' else 'false' end;
  end json_bool;

  -- A JSON string member, or null when it is missing or not a string.
  function str(p_object in json_object_t, p_key in varchar2) return varchar2 is
    l_element json_element_t := p_object.get(p_key);
  begin
    if l_element is null or not l_element.is_string then
      return null;
    end if;
    return p_object.get_string(p_key);
  end str;

  -- A CNIC arrives as 13 digits of text; the column is a NUMBER.
  function cnic_number(p_text in varchar2) return number is
  begin
    if p_text is null or length(p_text) <> 13 or not regexp_like(p_text, '^[0-9]{13}$') then
      return null;
    end if;
    return to_number(p_text, '9999999999999');
  end cnic_number;

  function in_hr(p_cnic in number) return boolean is
    l_count number;
  begin
    select count(*) into l_count from hr_employee e where e.cnic = p_cnic;
    return l_count = 1;
  end in_hr;

  -- The log table, a VALID recompute procedure, and the HR sync job under
  -- the name stop_if_sync_runs looks for.
  function ready return boolean is
    l_count number;
  begin
    select (select count(*) from user_tables where table_name = 'SLIC_ZKT_CNIC_CHANGE_LOG')
           * (select count(*) from user_scheduler_jobs where job_name = 'PR_SYNC_ATTN_FROM_RAW_JOB')
           * (select count(*) from user_objects
               where object_name = 'SLIC_ZKT_RECOMPUTE_DAILY_FLAGS'
                 and object_type = 'PROCEDURE' and status = 'VALID')
      into l_count
      from dual;
    return l_count = 1;
  end ready;

  -- The HR sync reads a punch first and marks it as synced later. A punch
  -- moved in between could be marked without ever reaching the new employee.
  -- So no request starts, and none commits, while that job (every 5 minutes)
  -- or the daily job that runs the same sync each morning is running. The
  -- request then answers 500 with oracle_sqlcode -20953 and changes nothing,
  -- and the dashboard asks again.
  procedure stop_if_sync_runs is
    l_count number;
  begin
    select count(*) into l_count from user_scheduler_running_jobs
     where job_name in ('PR_SYNC_ATTN_FROM_RAW_JOB', 'HR_ATTENDANCE_DAILY_JOB');
    if l_count > 0 then
      raise_application_error(-20953, 'The HR sync job is running.');
    end if;
  end stop_if_sync_runs;

  procedure get_capabilities is
  begin
    require_add_auth;
    send_json(
      200,
      '{"contract_version": "1", "add_only_auth": true, "batch_limit": ' || c_batch_limit
      || ', "ready": ' || json_bool(ready) || '}');
  exception
    when e_response_sent then
      null;
    when others then
      send_failure(sqlcode, dbms_utility.format_error_backtrace);
  end get_capabilities;

  procedure post_preview(p_body in clob) is
    l_request json_object_t;
    l_old number;
    l_new number;
    l_rows number;
    l_unsynced number;
  begin
    require_add_auth;
    begin
      l_request := json_object_t.parse(p_body);
      if nvl(str(l_request, 'contract_version'), '?') <> '1' then
        fail(400, 'CONTRACT_VERSION_UNSUPPORTED');
      end if;
      l_old := cnic_number(str(l_request, 'old_cnic'));
      l_new := cnic_number(str(l_request, 'new_cnic'));
    exception
      when e_response_sent then
        raise;
      when others then
        l_old := null;
    end;
    if l_old is null or l_new is null then
      fail(400, 'INVALID_REQUEST');
    end if;
    -- Biometric rows only; reads through the (CNIC, ATTENDANCE_DATE) index.
    select count(*), count(case when nvl(d.datasync, 0) <> 1 then 1 end)
      into l_rows, l_unsynced
      from hr_raw_attn_capture_events d
     where d.cnic = l_old
       and nvl(d.source, 'BIOMETRIC') = 'BIOMETRIC';
    send_json(
      200,
      '{"success": true, "old_cnic_in_hr": ' || json_bool(in_hr(l_old))
      || ', "new_cnic_in_hr": ' || json_bool(in_hr(l_new))
      || ', "old_cnic_rows": ' || to_char(l_rows)
      || ', "old_cnic_unsynced_rows": ' || to_char(l_unsynced) || '}');
  exception
    when e_response_sent then
      null;
    when others then
      send_failure(sqlcode, dbms_utility.format_error_backtrace);
  end post_preview;

  procedure post_change(p_body in clob) is
    type t_item is record (
      event_uid varchar2(150),
      old_text varchar2(13),
      old_cnic number,
      state varchar2(20),
      code varchar2(20),
      raw_id number,
      old_datasync number,
      att_date date,
      punch_time date,
      moved boolean
    );
    type t_was is record (flags varchar2(9), datasync number);
    type t_items is table of t_item index by pls_integer;
    type t_flags is table of boolean index by varchar2(200);
    type t_locked is table of t_was index by varchar2(40);
    type t_numbers is table of number;
    type t_texts is table of varchar2(13);
    type t_dates is table of date;
    -- Written with CHR so this text holds no colon followed by a letter,
    -- which APEX SQL Commands would take for a bind variable.
    c_colon constant varchar2(1) := chr(58);
    l_request json_object_t;
    l_array json_array_t;
    l_element json_element_t;
    l_object json_object_t;
    l_results json_array_t := json_array_t();
    l_response json_object_t := json_object_t();
    l_item t_item;
    l_items t_items;
    l_first t_items;
    l_seen t_flags;
    l_checked t_flags;
    l_locked t_locked;
    l_was t_was;
    l_key varchar2(40);
    l_change_id varchar2(36);
    l_requested_by varchar2(120);
    l_serial varchar2(400);
    l_user_id varchar2(200);
    l_new_text varchar2(13);
    l_new number;
    l_uid varchar2(32767);
    l_attempt pls_integer := 0;
    l_stable boolean;
    l_updated pls_integer := 0;
    l_old_in_hr boolean := false;
    l_days number;
    l_events clob;
    l_json clob;

    -- Reads one named row without locking it and decides its state.
    procedure look(p_item in out nocopy t_item) is
      l_cnic number;
      l_row_serial hr_raw_attn_capture_events.device_serial%type;
      l_row_user hr_raw_attn_capture_events.user_id%type;
      l_source hr_raw_attn_capture_events.source%type;
    begin
      p_item.code := null;
      select d.raw_capture_id, d.cnic, d.device_serial, d.user_id, d.source, d.datasync,
             d.attendance_date, cast(d.event_timestamp as date)
        into p_item.raw_id, l_cnic, l_row_serial, l_row_user, l_source, p_item.old_datasync,
             p_item.att_date, p_item.punch_time
        from hr_raw_attn_capture_events d
       where d.event_uid = p_item.event_uid;
      if nvl(l_source, 'BIOMETRIC') <> 'BIOMETRIC' then
        p_item.state := 'REVIEW';
        p_item.code := 'NOT_BIOMETRIC';
      elsif l_row_serial is null or l_row_serial <> l_serial or l_row_user <> l_user_id then
        p_item.state := 'REVIEW';
        p_item.code := 'SOURCE_MISMATCH';
      elsif l_cnic = l_new then
        p_item.state := 'ALREADY';
      elsif l_cnic <> p_item.old_cnic then
        p_item.state := 'REVIEW';
        p_item.code := 'OTHER_CNIC';
      else
        p_item.state := 'UPDATED';
      end if;
    exception
      when no_data_found then
        p_item.state := 'NOT_IN_ORACLE';
        p_item.raw_id := null;
    end look;

    -- The request body for SLIC_ZKT_RECOMPUTE_DAILY_FLAGS. The flags of a
    -- punch belong to its stored ATTENDANCE_DATE, so that day is named (at
    -- noon, Pakistan time) for the old and for the new CNIC, and no other day.
    function events_json return clob is
      l_text clob;
      l_noon varchar2(60);
    begin
      for i in 1 .. l_items.count loop
        if l_items(i).state = 'UPDATED' then
          l_noon := '", "timestamp": "' || to_char(l_items(i).att_date, 'YYYY-MM-DD') || 'T12'
            || c_colon || '00' || c_colon || '00+05' || c_colon || '00"}';
          l_text := l_text || case when l_text is not null then ',' end
            || '{"cnic": "' || l_items(i).old_text || l_noon
            || ',{"cnic": "' || l_new_text || l_noon;
        end if;
      end loop;
      return '{"events": [' || l_text || ']}';
    end events_json;

    -- Locks every affected employee-day, old and new CNIC alike, before any
    -- row changes, and remembers the flags and DATASYNC of each row. The
    -- query is the one SLIC_ZKT_RECOMPUTE_DAILY_FLAGS uses, so the order is
    -- the same (CNIC text, date, punch time). NOWAIT: this request never
    -- waits for a lock, so it cannot be part of a deadlock.
    procedure lock_days is
      l_cnics t_texts;
      l_dates t_dates;
      l_ids t_numbers;
      l_marks t_texts;
      l_syncs t_numbers;
    begin
      l_events := events_json;
      select distinct
             trim(j.cnic) cnic,
             slic_zkt_truth_api.attendance_date_for(
               slic_zkt_truth_api.parse_event_timestamp(j.event_timestamp)
             ) attendance_date
        bulk collect into l_cnics, l_dates
        from json_table(
               l_events,
               '$.events[*]'
               columns
                 cnic varchar2(13) path '$.cnic' null on error,
                 event_timestamp varchar2(80) path '$.timestamp' null on error
             ) j
       where trim(j.cnic) is not null
         and slic_zkt_truth_api.parse_event_timestamp(j.event_timestamp) is not null
       order by cnic, attendance_date;
      for i in 1 .. l_cnics.count loop
        select d.raw_capture_id, d.check_in || '/' || d.check_out, d.datasync
          bulk collect into l_ids, l_marks, l_syncs
          from hr_raw_attn_capture_events d
         where d.cnic = to_number(l_cnics(i))
           and d.attendance_date = l_dates(i)
         order by d.event_timestamp, d.event_uid
           for update nowait;
        for k in 1 .. l_ids.count loop
          l_was.flags := l_marks(k);
          l_was.datasync := l_syncs(k);
          l_locked(to_char(l_ids(k))) := l_was;
        end loop;
      end loop;
    end lock_days;

    -- Read only. Days of the employee who has the old CNIC whose check-in or
    -- check-out time is a punch moved by this request: HR corrects those days.
    -- A punch counts when this request moved it now, or when the log shows
    -- that an earlier delivery of the same request moved it (its answer was
    -- lost), so a repeat gives the number the lost answer carried.
    function old_employee_days return number is
      l_found t_flags;
      l_times t_flags;
      l_done t_flags;
      l_employee number;
      l_low date;
      l_high date;
      l_logged number;
    begin
      for i in 1 .. l_items.count loop
        l_logged := 0;
        if l_items(i).state = 'ALREADY' then
          select count(*) into l_logged from slic_zkt_cnic_change_log g
           where g.event_uid = l_items(i).event_uid and g.change_id = l_change_id
             and g.old_cnic = l_items(i).old_cnic and g.new_cnic = l_new;
        end if;
        l_items(i).moved := l_items(i).state = 'UPDATED' or l_logged > 0;
      end loop;
      for i in 1 .. l_items.count loop
        if l_items(i).moved and not l_done.exists(l_items(i).old_text) then
          l_done(l_items(i).old_text) := true;
          begin
            select e.employee_id
              into l_employee
              from hr_employee e
             where e.cnic = l_items(i).old_cnic;
          exception
            when no_data_found or too_many_rows then
              l_employee := null;
          end;
          if l_employee is not null then
            l_times.delete;
            l_low := null;
            l_high := null;
            for k in 1 .. l_items.count loop
              if l_items(k).moved and l_items(k).old_cnic = l_items(i).old_cnic then
                l_times(to_char(l_items(k).punch_time, 'YYYYMMDDHH24MISS')) := true;
                l_low := least(nvl(l_low, l_items(k).punch_time), l_items(k).punch_time);
                l_high := greatest(nvl(l_high, l_items(k).punch_time), l_items(k).punch_time);
              end if;
            end loop;
            for a in (
              select h.attendance_date, h.check_in_time, h.check_out_time
                from hr_employee_attendance h
               where h.employee_id = l_employee
                 and h.attendance_date >= trunc(l_low) - 1
                 and h.attendance_date < trunc(l_high) + 1
            ) loop
              -- The calendar day of the punch, or the day before (night shifts).
              if (a.check_in_time is not null
                  and l_times.exists(to_char(a.check_in_time, 'YYYYMMDDHH24MISS'))
                  and trunc(a.check_in_time) - trunc(a.attendance_date) in (0, 1))
                 or (a.check_out_time is not null
                     and l_times.exists(to_char(a.check_out_time, 'YYYYMMDDHH24MISS'))
                     and trunc(a.check_out_time) - trunc(a.attendance_date) in (0, 1)) then
                l_found(to_char(l_employee) || ' ' || to_char(a.attendance_date, 'YYYYMMDD')) := true;
              end if;
            end loop;
          end if;
        end if;
      end loop;
      return l_found.count;
    end old_employee_days;
  begin
    require_add_auth;
    if not ready then
      fail(409, 'NOT_READY');
    end if;

    -- 1. Check the whole request before anything is read or locked.
    begin
      l_request := json_object_t.parse(p_body);
      if nvl(str(l_request, 'contract_version'), '?') <> '1' then
        fail(400, 'CONTRACT_VERSION_UNSUPPORTED');
      end if;
      l_change_id := str(l_request, 'change_id');
      l_requested_by := str(l_request, 'requested_by');
      l_serial := str(l_request, 'device_serial');
      l_user_id := str(l_request, 'user_id');
      l_new_text := str(l_request, 'new_cnic');
      l_new := cnic_number(l_new_text);
      if l_new is null or l_serial is null or l_user_id is null or l_requested_by is null
         or l_change_id is null
         or not regexp_like(l_change_id, '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$')
         or not l_request.has('items') then
        fail(400, 'INVALID_REQUEST');
      end if;
      l_array := l_request.get_array('items');
      if l_array is null then
        fail(400, 'INVALID_REQUEST');
      end if;
      if l_array.get_size < 1 or l_array.get_size > c_batch_limit then
        fail(400, 'BATCH_LIMIT');
      end if;
      for i in 0 .. l_array.get_size - 1 loop
        l_element := l_array.get(i);
        if l_element is null or not l_element.is_object then
          fail(400, 'INVALID_ITEM');
        end if;
        l_object := treat(l_element as json_object_t);
        l_uid := str(l_object, 'event_uid');
        l_item.old_text := null;
        l_item.old_cnic := cnic_number(str(l_object, 'old_cnic'));
        if l_uid is null or lengthb(l_uid) > 150 or l_item.old_cnic is null
           or l_item.old_cnic = l_new then
          fail(400, 'INVALID_ITEM');
        end if;
        if l_seen.exists(l_uid) then
          fail(400, 'DUPLICATE_EVENT_UID');
        end if;
        l_seen(l_uid) := true;
        l_item.event_uid := l_uid;
        l_item.old_text := str(l_object, 'old_cnic');
        l_items(i + 1) := l_item;
      end loop;
    exception
      when e_response_sent then
        raise;
      when others then
        fail(400, 'INVALID_REQUEST');
    end;
    stop_if_sync_runs;

    -- 2. Read the named rows, lock their employee-days, then read them again.
    -- A row to be moved must be one this request locked and must read the
    -- same before and after the lock; otherwise let go and start again.
    loop
      l_attempt := l_attempt + 1;
      l_locked.delete;
      l_stable := true;
      begin
        for i in 1 .. l_items.count loop
          look(l_items(i));
        end loop;
        l_first := l_items;
        lock_days;
        for i in 1 .. l_items.count loop
          look(l_items(i));
          if l_items(i).state = 'UPDATED'
             and (l_first(i).state <> 'UPDATED'
                  or l_first(i).raw_id <> l_items(i).raw_id
                  or l_first(i).att_date <> l_items(i).att_date
                  or not l_locked.exists(to_char(l_items(i).raw_id))) then
            l_stable := false;
          end if;
        end loop;
      exception
        when e_row_locked then
          if l_attempt >= c_lock_attempts then
            raise;
          end if;
          l_stable := false;
      end;
      exit when l_stable;
      rollback;
      if l_attempt >= c_lock_attempts then
        raise_application_error(-20951, 'The named punches kept changing.');
      end if;
      dbms_session.sleep(l_attempt / 10);
    end loop;

    -- 3. Move the punches and write the log.
    for i in 1 .. l_items.count loop
      if l_items(i).state = 'UPDATED' then
        update hr_raw_attn_capture_events d
           set d.cnic = l_new,
               d.datasync = 0
         where d.raw_capture_id = l_items(i).raw_id
           and d.cnic = l_items(i).old_cnic;
        if sql%rowcount <> 1 then
          raise_application_error(-20952, 'A locked punch was not updated.');
        end if;
        insert into slic_zkt_cnic_change_log (
          change_id, event_uid, raw_capture_id, device_serial, user_id,
          old_cnic, new_cnic, old_datasync, attendance_date, requested_by
        ) values (
          l_change_id, l_items(i).event_uid, l_items(i).raw_id, l_serial, l_user_id,
          l_items(i).old_cnic, l_new, l_items(i).old_datasync, l_items(i).att_date, l_requested_by
        );
        l_locked.delete(to_char(l_items(i).raw_id));
        l_updated := l_updated + 1;
      end if;
    end loop;

    -- 4. Recompute the CHECK_IN and CHECK_OUT flags of those days, once. The
    -- procedure also sets DATASYNC = 0 on every flagged punch of those days.
    -- Where a punch this request did not move still has the two flags it
    -- had, its DATASYNC is put back, so that punch is left exactly as it was.
    -- Only a punch that had a flag can be one of those.
    if l_updated > 0 then
      l_events := events_json;
      execute immediate 'begin slic_zkt_recompute_daily_flags(' || c_colon || 'events); end;'
        using l_events;
      l_key := l_locked.first;
      while l_key is not null loop
        l_was := l_locked(l_key);
        if nvl(l_was.datasync, 1) <> 0 and l_was.flags <> 'F/F' then
          update hr_raw_attn_capture_events d
             set d.datasync = l_was.datasync
           where d.raw_capture_id = to_number(l_key)
             and d.check_in || '/' || d.check_out = l_was.flags
             and d.datasync = 0;
        end if;
        l_key := l_locked.next(l_key);
      end loop;
    end if;

    -- 5. Build the answer, commit, then write it.
    for i in 1 .. l_items.count loop
      if not l_checked.exists(l_items(i).old_text) then
        l_checked(l_items(i).old_text) := true;
        l_old_in_hr := l_old_in_hr or in_hr(l_items(i).old_cnic);
      end if;
      l_object := json_object_t();
      l_object.put('event_uid', l_items(i).event_uid);
      l_object.put('state', l_items(i).state);
      if l_items(i).code is not null then
        l_object.put('code', l_items(i).code);
      end if;
      l_results.append(l_object);
    end loop;
    l_days := old_employee_days;
    l_response.put('success', true);
    l_response.put('new_cnic_in_hr', in_hr(l_new));
    l_response.put('old_cnic_in_hr', l_old_in_hr);
    l_response.put('results', l_results);
    l_response.put('old_employee_days', l_days);
    l_json := l_response.to_clob;
    stop_if_sync_runs;
    commit;
    send_json(200, l_json);
  exception
    when e_response_sent then
      rollback;
    when others then
      send_failure(sqlcode, dbms_utility.format_error_backtrace);
  end post_change;
end slic_zkt_cnic_change_api;~';

  type t_route is record (pattern varchar2(30), method varchar2(10), source varchar2(200));
  type t_routes is table of t_route index by pls_integer;
  l_routes t_routes;
  l_stage varchar2(10) := 'check';
  l_head varchar2(32767);
  l_user varchar2(32767);
  l_digest varchar2(32767);
  l_new_body clob;
  l_old_spec clob;
  l_old_body clob;
  l_columns varchar2(4000);
  l_count number;
  l_ords boolean;
  l_rest varchar2(10) := 'ABSENT';
  l_table_created boolean := false;
  l_package_changed boolean := false;
  l_changed boolean := false;
  l_undone varchar2(200);
  l_cause varchar2(600);
  l_errors varchar2(2000);

  procedure say(p_text in varchar2) is
  begin
    dbms_output.put_line('cnic_change_' || p_text);
  end say;

  procedure stop(p_code in pls_integer, p_text in varchar2) is
  begin
    raise_application_error(p_code, p_text || ' Nothing was created.');
  end stop;

  function lit(p_text in varchar2) return varchar2 is
  begin
    return '''' || replace(p_text, '''', '''''') || '''';
  end lit;

  function count_of(p_query in varchar2) return number is
    l_n number;
  begin
    execute immediate p_query into l_n;
    return l_n;
  end count_of;

  function status_of(p_name in varchar2, p_type in varchar2) return varchar2 is
    l_status varchar2(30);
  begin
    select status into l_status from all_objects
     where owner = l_owner and object_name = p_name and object_type = p_type;
    return l_status;
  exception
    when no_data_found then
      return 'ABSENT';
  end status_of;

  function source_of(p_name in varchar2, p_type in varchar2, p_lines in number default 1e9)
    return clob
  is
    l_source clob;
  begin
    for s in (
      select a.text from all_source a
       where a.owner = l_owner and a.name = p_name and a.type = p_type and a.line <= p_lines
       order by a.line
    ) loop
      l_source := l_source || s.text;
    end loop;
    return l_source;
  end source_of;

  -- Same source text, whatever the comment lines, line breaks and spacing:
  -- the full and the compact form of this block install the same package.
  function same(p_installed in clob, p_ddl in clob) return boolean is
    function bare(p_text in clob) return clob is
    begin
      return regexp_replace(regexp_replace(regexp_replace(
        p_text, '^\s*-{2}.*$', '', 1, 0, 'm'), '\s+', ''), '^createorreplace', '', 1, 1, 'i');
    end bare;
  begin
    if p_installed is null or p_ddl is null then
      return false;
    end if;
    return nvl(dbms_lob.compare(bare(p_installed), bare(p_ddl)), 1) = 0;
  end same;

  procedure need_col(p_table in varchar2, p_column in varchar2, p_type in varchar2) is
  begin
    select count(*) into l_count from all_tab_columns
     where owner = l_owner and table_name = p_table and column_name = p_column
       and data_type like p_type;
    if l_count <> 1 then
      stop(-20960, p_table || '.' || p_column || ' is missing or is not ' || p_type || '.');
    end if;
  end need_col;

  procedure need_valid(p_name in varchar2, p_type in varchar2) is
  begin
    if status_of(p_name, p_type) <> 'VALID' then
      stop(-20961, p_name || ' ' || lower(p_type) || ' is ' || status_of(p_name, p_type) || ', not VALID.');
    end if;
  end need_valid;

  -- ORA-24344 = created with compile errors; the status check reports them.
  procedure run_ddl(p_ddl in clob) is
  begin
    execute immediate p_ddl;
  exception
    when others then
      if sqlcode <> -24344 then
        raise;
      end if;
  end run_ddl;

  function compile_errors return varchar2 is
    l_text varchar2(1000);
  begin
    for e in (
      select a.type, a.line, a.text from all_errors a
       where a.owner = l_owner and a.name = c_api and a.attribute = 'ERROR'
       order by a.type, a.sequence
    ) loop
      exit when nvl(length(l_text), 0) > 600;
      l_text := substr(l_text || ' ' || lower(e.type) || ' line ' || e.line || ' '
        || replace(replace(e.text, chr(10), ' '), chr(13), ' '), 1, 1000);
    end loop;
    return case when l_text is not null then ' Compile errors:' || l_text end;
  end compile_errors;

  function ords_available return boolean is
  begin
    execute immediate 'declare l_type varchar2(100) := ords.source_type_plsql; begin null; end;';
    return true;
  exception
    when others then
      return false;
  end ords_available;

  procedure add_route(p_pattern in varchar2, p_method in varchar2, p_call in varchar2) is
    l_route t_route;
  begin
    l_route.pattern := p_pattern;
    l_route.method := p_method;
    l_route.source := 'begin slic_zkt_cnic_change_api.' || p_call || '; end;';
    l_routes(l_routes.count + 1) := l_route;
  end add_route;

  -- ABSENT, SAME (ours and exactly as defined here), DIFFERENT (ours, to be
  -- defined again) or FOREIGN (the name or the URI prefix is not ours).
  -- Read through dynamic SQL: the test database has no ORDS views.
  function rest_state return varchar2 is
    l_named constant varchar2(200) := 'select count(*) from user_ords_modules where ';
    l_from constant varchar2(300) := 'select count(*) from user_ords_modules m'
      || ' join user_ords_templates t on t.module_id = m.id'
      || ' join user_ords_handlers h on h.template_id = t.id where m.name = ''add_cnic_change''';
    l_like constant varchar2(200) := 'lower(name) = ''add_cnic_change'''
      || ' or trim(both ''/'' from lower(uri_prefix)) = ''add_cnic_change''';
    l_match varchar2(4000);
  begin
    if count_of(l_named || l_like) = 0 then
      return 'ABSENT';
    end if;
    if count_of(l_named || l_like) <> 1
       or count_of(l_named || 'name = ''add_cnic_change'' and uri_prefix = ''/add_cnic_change/''') <> 1
       or count_of(l_from || ' and instr(lower(h.source), ''slic_zkt_cnic_change_api.'') = 0') <> 0 then
      return 'FOREIGN';
    end if;
    -- A route is the same when its source is, whatever the spacing and case.
    for i in 1 .. l_routes.count loop
      l_match := l_match || case when i > 1 then ' or ' end
        || '(t.uri_template = ' || lit(l_routes(i).pattern) || ' and h.method = ' || lit(l_routes(i).method)
        || ' and regexp_replace(lower(dbms_lob.substr(h.source, 2000, 1)), ''\s+'') = '
        || lit(regexp_replace(lower(l_routes(i).source), '\s+')) || ')';
    end loop;
    if count_of(l_from) = l_routes.count
       and count_of(l_from || ' and (' || l_match || ')') = l_routes.count then
      return 'SAME';
    end if;
    return 'DIFFERENT';
  end rest_state;

  -- Removes what this run created, or puts back the previous version of the
  -- package this script made. Never touches anything else.
  procedure undo is
    procedure note(p_text in varchar2) is
    begin
      l_undone := case when l_undone is null then p_text else l_undone || ' and ' || p_text end;
    end note;
  begin
    if l_package_changed and l_old_spec is not null then
      run_ddl(regexp_replace(l_old_spec, '^\s*package\s+"?slic_zkt_cnic_change_api"?',
        'create or replace package slic_zkt_cnic_change_api', 1, 1, 'i'));
      if l_old_body is not null then
        run_ddl(regexp_replace(l_old_body, '^\s*package\s+body\s+"?slic_zkt_cnic_change_api"?',
          'create or replace package body slic_zkt_cnic_change_api', 1, 1, 'i'));
      elsif status_of(c_api, 'PACKAGE BODY') <> 'ABSENT' then
        execute immediate 'drop package body slic_zkt_cnic_change_api';
      end if;
      note('the previous version of the package was put back');
    elsif l_package_changed and status_of(c_api, 'PACKAGE') <> 'ABSENT' then
      execute immediate 'drop package slic_zkt_cnic_change_api';
      note('the new package was dropped');
    end if;
    if l_table_created and count_of('select count(*) from slic_zkt_cnic_change_log') = 0 then
      execute immediate 'drop table slic_zkt_cnic_change_log purge';
      note('the new log table was dropped');
    end if;
  end undo;
begin
  say('schema=' || l_owner);
  add_route('capabilities', 'GET', 'get_capabilities');
  add_route('preview', 'POST', 'post_preview(' || chr(58) || 'body_text)');
  add_route('changes', 'POST', 'post_change(' || chr(58) || 'body_text)');

  -- 1. Checks. Nothing is created unless all of this holds.
  select count(*) into l_count from all_tables where owner = l_owner and table_name = c_raw;
  if l_count <> 1 then
    stop(-20960, c_raw || ' is not a table of this schema.');
  end if;
  need_col(c_raw, 'RAW_CAPTURE_ID', 'NUMBER');
  need_col(c_raw, 'EVENT_UID', 'VARCHAR2');
  need_col(c_raw, 'DEVICE_SERIAL', 'VARCHAR2');
  need_col(c_raw, 'USER_ID', 'VARCHAR2');
  need_col(c_raw, 'EVENT_TIMESTAMP', 'TIMESTAMP%WITH TIME ZONE');
  need_col(c_raw, 'ATTENDANCE_DATE', 'DATE');
  need_col(c_raw, 'DATASYNC', 'NUMBER');
  need_col(c_raw, 'SOURCE', 'VARCHAR2');
  need_col(c_raw, 'CNIC', 'NUMBER');
  need_col('HR_EMPLOYEE', 'EMPLOYEE_ID', 'NUMBER');
  need_col('HR_EMPLOYEE', 'CNIC', 'NUMBER');
  need_col(c_day, 'EMPLOYEE_ID', 'NUMBER');
  need_col(c_day, 'ATTENDANCE_DATE', 'DATE');
  need_col(c_day, 'CHECK_IN_TIME', 'DATE');
  need_col(c_day, 'CHECK_OUT_TIME', 'DATE');
  need_valid('SLIC_ZKT_RECOMPUTE_DAILY_FLAGS', 'PROCEDURE');
  need_valid('SLIC_ZKT_TRUTH_API', 'PACKAGE');
  need_valid('SLIC_ZKT_TRUTH_API', 'PACKAGE BODY');
  -- The package holds back while the HR sync job runs; it must find that job.
  select count(*) into l_count from all_scheduler_jobs
   where owner = l_owner and job_name = 'PR_SYNC_ATTN_FROM_RAW_JOB';
  if l_count <> 1 then
    stop(-20961, 'Scheduler job PR_SYNC_ATTN_FROM_RAW_JOB (the HR attendance sync) is not a'
      || ' job of this schema, so the new package could not tell when that sync runs.');
  end if;

  -- The dashboard repair credential, copied and never shown.
  l_head := dbms_lob.substr(source_of('SLIC_ZKT_IDENTITY_REPAIR_API', 'PACKAGE BODY', 12), 16000, 1);
  l_user := regexp_substr(l_head,
    'c_add_api_username\s+constant\s+varchar2\s*\(\s*\d+\s*\)\s*:=\s*''((''''|[^''])*)''', 1, 1, 'i', 1);
  l_digest := lower(regexp_substr(l_head,
    'c_add_api_password_sha256\s+constant\s+varchar2\s*\(\s*\d+\s*\)\s*:=\s*''([^'']*)''', 1, 1, 'i', 1));
  if l_user is null or l_digest is null or length(l_user) > 128
     or instr(l_user, chr(10)) > 0 or instr(l_user, chr(13)) > 0
     or not regexp_like(l_digest, '^[0-9a-f]{64}$')
     or instr(upper(l_user), 'REPLACE' || '_WITH') > 0 then
    stop(-20962, 'The dashboard repair credential could not be read from the'
      || ' SLIC_ZKT_IDENTITY_REPAIR_API package body.');
  end if;
  l_new_body := replace(replace(to_clob(c_body), 'CNIC_CHANGE_USERNAME_GOES_HERE', l_user),
    'CNIC_CHANGE_DIGEST_GOES_HERE', l_digest);

  -- The new names must be free, or be what this script created before.
  for o in (
    select object_name, object_type from all_objects
     where owner = l_owner
       and object_name in (c_api, c_log, c_log || '_PK', c_log || '_I1', c_log || '_I2')
  ) loop
    if not ((o.object_name = c_api and o.object_type in ('PACKAGE', 'PACKAGE BODY'))
            or (o.object_name = c_log and o.object_type = 'TABLE')
            or (o.object_name like c_log || '/_%' escape '/' and o.object_type = 'INDEX')) then
      stop(-20963, o.object_name || ' already exists as a ' || lower(o.object_type)
        || ' that is not this script''s own.');
    end if;
  end loop;
  l_old_spec := source_of(c_api, 'PACKAGE');
  l_old_body := source_of(c_api, 'PACKAGE BODY');
  if (l_old_spec is not null or l_old_body is not null) and nvl(instr(l_old_spec, c_marker), 0) = 0 then
    stop(-20963, c_api || ' already exists and is not this script''s own.');
  end if;
  select listagg(column_name || '=' || data_type
           || case when data_type = 'VARCHAR2' then '(' || char_length || ')' end, '|')
           within group (order by column_id)
    into l_columns
    from all_tab_columns
   where owner = l_owner and table_name = c_log;
  select count(*) into l_count from all_indexes
   where owner = l_owner and index_name like c_log || '/_%' escape '/'
     and (table_owner <> l_owner or table_name <> c_log);
  if l_columns <> c_log_columns or l_count <> 0 then
    stop(-20964, c_log || ' or an index named like it already exists and is not this'
      || ' script''s own.');
  end if;

  l_ords := ords_available;
  if (c_rest_mode = 'REQUIRED' and not l_ords)
     or (c_rest_mode <> 'REQUIRED' and (l_ords or c_rest_mode <> 'TEST_WITHOUT_ORDS')) then
    stop(-20965, 'Package ORDS ' || case when l_ords then 'is' else 'is not' end
      || ' available and c_rest_mode is ' || c_rest_mode
      || ', so the REST routes cannot be defined as required.');
  end if;
  -- Package ORDS works on the user who runs it, not on the current schema.
  if l_ords and sys_context('userenv', 'current_user') <> l_owner then
    stop(-20965, 'This block runs as ' || sys_context('userenv', 'current_user')
      || ' on schema ' || l_owner || '. Run it as ' || l_owner
      || ' itself, so the REST routes are defined in that schema.');
  end if;
  if l_ords then
    begin
      l_rest := rest_state;
    exception
      when others then
        stop(-20965, 'The REST modules of this schema cannot be read (' || sqlerrm || ').');
    end;
    if l_rest = 'FOREIGN' then
      stop(-20966, 'REST module add_cnic_change or URI prefix /add_cnic_change/ is already used'
        || ' by a module that is not this script''s own.');
    end if;
  end if;
  say('checks=passed; credential copied from slic_zkt_identity_repair_api (not shown)');

  -- 2. Log table.
  l_stage := 'table';
  if l_columns is null then
    execute immediate 'create table slic_zkt_cnic_change_log ('
      || ' log_id number generated always as identity,'
      || ' change_id varchar2(36) not null,'
      || ' event_uid varchar2(150) not null,'
      || ' raw_capture_id number not null,'
      || ' device_serial varchar2(400),'
      || ' user_id varchar2(200),'
      || ' old_cnic number not null,'
      || ' new_cnic number not null,'
      || ' old_datasync number,'
      || ' attendance_date date,'
      || ' requested_by varchar2(120),'
      || ' changed_at timestamp with time zone default systimestamp not null,'
      || ' constraint slic_zkt_cnic_change_log_pk primary key (log_id))';
    l_table_created := true;
    l_changed := true;
    say('log_table=created');
  else
    say('log_table=already present; not created');
  end if;
  if status_of(c_log || '_I1', 'INDEX') = 'ABSENT' then
    execute immediate 'create index slic_zkt_cnic_change_log_i1 on slic_zkt_cnic_change_log (change_id)';
    l_changed := true;
  end if;
  if status_of(c_log || '_I2', 'INDEX') = 'ABSENT' then
    execute immediate 'create index slic_zkt_cnic_change_log_i2 on slic_zkt_cnic_change_log'
      || ' (event_uid, changed_at)';
    l_changed := true;
  end if;

  -- 3. Package.
  l_stage := 'package';
  if same(l_old_spec, c_spec) and same(l_old_body, l_new_body)
     and status_of(c_api, 'PACKAGE') = 'VALID' and status_of(c_api, 'PACKAGE BODY') = 'VALID' then
    say('package=already installed; not replaced');
  else
    l_package_changed := true;
    run_ddl(c_spec);
    run_ddl(l_new_body);
    select count(*) into l_count from all_errors where owner = l_owner and name = c_api;
    if l_count <> 0 or status_of(c_api, 'PACKAGE') <> 'VALID'
       or status_of(c_api, 'PACKAGE BODY') <> 'VALID' then
      raise_application_error(-20969, 'The new package did not compile.');
    end if;
    l_changed := true;
    say('package=' || case when l_old_spec is null then 'created'
      else 'replaced (the previous version was this script''s own)' end);
  end if;

  -- 4. REST module of its own; the existing modules are not touched.
  l_stage := 'rest';
  if not l_ords then
    say('rest_module=SKIPPED, test database without ORDS (c_rest_mode=' || c_rest_mode || ')');
  elsif l_rest = 'SAME' then
    say('rest_module=already defined; not changed');
  else
    execute immediate 'begin ords.define_module(p_module_name => ''add_cnic_change'','
      || ' p_base_path => ''/add_cnic_change/'', p_items_per_page => 0, p_status => ''PUBLISHED'','
      || ' p_comments => ''CNIC change routes for the dashboard (20261204_cnic_change_api.sql)''); end;';
    for i in 1 .. l_routes.count loop
      execute immediate 'begin ords.define_template(p_module_name => ''add_cnic_change'','
        || ' p_pattern => ' || lit(l_routes(i).pattern) || ');'
        || ' ords.define_handler(p_module_name => ''add_cnic_change'','
        || ' p_pattern => ' || lit(l_routes(i).pattern) || ', p_method => ' || lit(l_routes(i).method)
        || ', p_source_type => ords.source_type_plsql, p_items_per_page => 0,'
        || ' p_source => ' || lit(l_routes(i).source) || '); end;';
    end loop;
    if rest_state <> 'SAME' then
      raise_application_error(-20968, 'The REST module does not read back as defined.');
    end if;
    commit;
    l_changed := true;
    say('rest_module=add_cnic_change defined at /add_cnic_change/ with ' || l_routes.count || ' routes');
  end if;

  say('result=' || case when l_changed then 'installed' else 'already installed; nothing changed' end);
  say('attendance_rows_changed=0');
exception
  when others then
    if l_stage = 'check' then
      raise;
    end if;
    l_cause := substr(sqlerrm, 1, 600);
    -- Undoing recompiles or drops the package, which clears its errors.
    l_errors := compile_errors;
    rollback;
    begin
      undo;
    exception
      when others then
        raise_application_error(-20967, substr('The CNIC change install failed at the ' || l_stage
          || ' step and the automatic undo also failed: ' || sqlerrm || ' First failure: '
          || l_cause || l_errors, 1, 2000));
    end;
    -- Say it in the error itself: a client may not show the DBMS Output of a
    -- block that ends in an error.
    raise_application_error(case l_stage when 'rest' then -20968 else -20969 end,
      substr('The CNIC change install failed at the ' || l_stage || ' step; '
        || nvl(l_undone, 'nothing had been created') || '. Cause: ' || l_cause || l_errors,
        1, 2000), true);
end;
/
