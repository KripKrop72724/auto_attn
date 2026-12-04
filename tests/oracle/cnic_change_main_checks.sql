-- Check blocks for the main CNIC change proof (run_cnic_change_checks.py).
-- The runner runs each STEP between runs of the real install and rollback
-- scripts, with the test schema (no ORDS) as the current schema.

-- STEP snapshot
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    :cnic_before := schema_digest(false);
    require(instr(:cnic_before, ' HR_RAW_ATTN_CAPTURE_EVENTS=20/') > 0
            and instr(:cnic_before, ' HR_EMPLOYEE_ATTENDANCE=5/') > 0,
            'fixture not loaded: ' || :cnic_before);
    require(our_objects = 0, 'objects of the install script exist before the install');
    dbms_output.put_line('cnic_change_test=snapshot taken');
end;
/

-- STEP installed
-- After the first install: only the new objects were added.
declare
    l_count number;
    -- __CNIC_CHANGE_HELPERS__
begin
    require(our_objects = 6 and our_objects(true) = 6,
            'expected the package, its body, the table and 3 indexes, all VALID: '
            || our_objects || '/' || our_objects(true));
    require(schema_digest(true) = :cnic_before, 'the install changed another object or a row');
    execute immediate 'select count(*) from slic_zkt_cnic_change_log' into l_count;
    require(l_count = 0, 'the new log table is not empty');
    -- A later DDL on these objects would move LAST_DDL_TIME by a full second.
    dbms_session.sleep(2);
    select listagg(o.object_name || ' ' || o.object_type || ' '
                   || to_char(o.last_ddl_time, 'YYYYMMDDHH24MISS'), ',')
               within group (order by o.object_name, o.object_type)
      into :cnic_stamp
      from dba_objects o
     where o.owner = c_owner and o.object_name like 'SLIC_ZKT_CNIC_CHANGE%';
    dbms_output.put_line('cnic_change_test=first install checked');
end;
/

-- STEP reinstalled
-- After the second install: nothing was created again.
declare
    l_stamp varchar2(4000);
    -- __CNIC_CHANGE_HELPERS__
begin
    select listagg(o.object_name || ' ' || o.object_type || ' '
                   || to_char(o.last_ddl_time, 'YYYYMMDDHH24MISS'), ',')
               within group (order by o.object_name, o.object_type)
      into l_stamp
      from dba_objects o
     where o.owner = c_owner and o.object_name like 'SLIC_ZKT_CNIC_CHANGE%';
    require(l_stamp = :cnic_stamp, 'the second install touched an object: ' || l_stamp);
    require(schema_digest(true) = :cnic_before, 'the second install changed something else');
    dbms_output.put_line('CNIC_CHANGE_INSTALL_IDEMPOTENT_PASSED');
end;
/

-- STEP removed
-- After the rollback with an empty log: the schema is exactly as before.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    require(our_objects = 0, 'the rollback left an object behind');
    require(schema_digest(false) = :cnic_before,
            'not as before the install: ' || schema_digest(false) || ' / ' || :cnic_before);
    dbms_output.put_line('CNIC_CHANGE_ROLLBACK_CLEAN_PASSED');
end;
/

-- STEP behaviour
-- The three routes, on the installed package.
declare
    c_old1 constant varchar2(13) := '3520212345678';
    c_old2 constant varchar2(13) := '3520298765432';
    c_new constant varchar2(13) := '3520212345671';
    c_change constant varchar2(36) := '0b6f6f0e-6c0c-4d5e-9a67-1f0e7f8a2b11';
    c_undo constant varchar2(36) := '7d2c1a4e-91b3-4f0a-8c55-3e9d2b6a7f10';
    c_other constant varchar2(36) := '3a9e5c70-2f41-4b8d-9d06-c1e7a4b5d892';
    c_moved constant varchar2(40) := 'a1 a2 b1 b2 b3 b4 c8';
    -- Named but not to be moved (c1 to c7), never named (d1, b5, b6), and a
    -- phone punch on a day two punches are moved away from (a4).
    c_untouched constant varchar2(40) := 'c1 c2 c3 c4 c5 c6 c7 d1 a4 b5 b6';
    type t_texts is table of varchar2(4000) index by varchar2(10);
    l_fixed t_texts;
    l_moving t_texts;
    l_main clob;
    l_many clob;
    l_raw varchar2(200);
    l_log varchar2(200);
    l_flags varchar2(200);
    l_events varchar2(4000);
    l_code varchar2(10);
    l_count number;
    l_id number;
    -- __CNIC_CHANGE_HELPERS__

    function item(p_code in varchar2, p_old in varchar2 default c_old1) return varchar2 is
    begin
        return '{"event_uid":"' || uid_of(p_code) || '","old_cnic":"' || p_old || '"}';
    end item;

    function change_request(
        p_items in clob,
        p_new in varchar2 default c_new,
        p_change in varchar2 default c_change
    ) return clob is
    begin
        return '{"contract_version":"1","change_id":"' || p_change
            || '","requested_by":"SyntheticAdmin","device_serial":"SYNTH-TERMINAL-01",'
            || '"user_id":"1034","new_cnic":"' || p_new || '","items":[' || p_items || ']}';
    end change_request;

    function preview_request(p_old in varchar2, p_new in varchar2) return varchar2 is
    begin
        return '{"contract_version":"1","old_cnic":"' || p_old || '","new_cnic":"' || p_new || '"}';
    end preview_request;

    -- The columns a CNIC change must never alter.
    function fixed_text(p_code in varchar2) return varchar2 is
        l_uid varchar2(64) := uid_of(p_code);
        l_text varchar2(4000);
    begin
        select d.raw_capture_id || '|' || d.event_uid || '|' || d.zone_id || '|' || d.device_id
               || '|' || d.device_serial || '|' || d.user_id || '|' || d.employee_name || '|'
               || to_char(d.event_timestamp, 'YYYY-MM-DD HH24:MI:SS.FF6 TZR') || '|'
               || d.clock_diff_seconds || '|' || d.capture_type || '|' || d.trust_status || '|'
               || to_char(d.received_at, 'YYYY-MM-DD HH24:MI:SS.FF6 TZR') || '|'
               || to_char(d.attendance_date, 'YYYY-MM-DD HH24:MI:SS') || '|' || d.raw_punch
               || '|' || d.source || '|' || d.latitude || '|' || d.longitude || '|' || d.address
               || '|' || d.spid
          into l_text
          from hr_raw_attn_capture_events d
         where d.event_uid = l_uid;
        return l_text;
    end fixed_text;

    -- CNIC, sync mark and the two daily flags.
    function moving_text(p_code in varchar2) return varchar2 is
        l_uid varchar2(64) := uid_of(p_code);
        l_text varchar2(200);
    begin
        select d.cnic || ' sync=' || nvl(to_char(d.datasync), 'null') || ' in=' || d.check_in
               || ' out=' || d.check_out
          into l_text
          from hr_raw_attn_capture_events d
         where d.event_uid = l_uid;
        return l_text;
    end moving_text;

    function flags_digest return varchar2 is
        l_text varchar2(200);
    begin
        select count(*) || '/' || sum(ora_hash(d.event_uid || d.cnic || d.check_in || d.check_out))
          into l_text
          from hr_raw_attn_capture_events d;
        return l_text;
    end flags_digest;

    -- The states of the last answer, in request order, for example
    -- "a1=UPDATED c2=REVIEW/OTHER_CNIC".
    function states return varchar2 is
        l_results json_array_t := g_json.get_array('results');
        l_one json_object_t;
        l_text varchar2(4000);
    begin
        for i in 0 .. l_results.get_size - 1 loop
            l_one := treat(l_results.get(i) as json_object_t);
            l_text := l_text || ' ' || substr(l_one.get_string('event_uid'), 1, 2) || '='
                || l_one.get_string('state')
                || case when l_one.has('code') then '/' || l_one.get_string('code') end;
        end loop;
        return ltrim(l_text);
    end states;

    function result_count return number is
        l_results json_array_t := g_json.get_array('results');
    begin
        return l_results.get_size;
    end result_count;

    procedure remember_rows is
    begin
        l_raw := table_digest('HR_RAW_ATTN_CAPTURE_EVENTS');
        l_log := table_digest('SLIC_ZKT_CNIC_CHANGE_LOG');
    end remember_rows;

    procedure expect_no_change(p_label in varchar2) is
    begin
        require(table_digest('HR_RAW_ATTN_CAPTURE_EVENTS') = l_raw
                and table_digest('SLIC_ZKT_CNIC_CHANGE_LOG') = l_log,
                p_label || ' changed a punch or wrote a log row');
    end expect_no_change;

    -- The last answer is this error, and no row changed.
    procedure expect_error(p_label in varchar2, p_status in varchar2, p_code in varchar2) is
    begin
        require(g_status = p_status and g_json.get_string('error_code') = p_code
                and not g_json.get_boolean('success'),
                p_label || ': expected ' || p_status || ' ' || p_code || ', got '
                || substr(g_text, 1, 300));
        expect_no_change(p_label);
    end expect_error;

    -- A request made while this session's own transaction holds a row lock.
    procedure http_in_own_transaction(p_request in clob) is
        pragma autonomous_transaction;
    begin
        http('changes', p_request);
        rollback;
    end http_in_own_transaction;
begin
    remember_rows;
    l_main := change_request(
        item('a1') || ',' || item('a2') || ',' || item('b1') || ',' || item('b2', c_old2) || ','
        || item('b3', c_old2) || ',' || item('b4') || ',' || item('c8') || ',' || item('c1') || ','
        || item('c2') || ',' || item('c3') || ',' || item('c4') || ',' || item('c5') || ','
        || item('c6') || ',' || item('c7') || ',' || item('ff'));

    -- Capabilities.
    http('capabilities');
    require(g_status = '200' and g_json.get_string('contract_version') = '1'
            and g_json.get_boolean('add_only_auth') and g_json.get_number('batch_limit') = 100
            and g_json.get_boolean('ready'),
            'capabilities: ' || substr(g_text, 1, 300));

    -- Wrong credentials: 401 on every route and nothing changes.
    http('capabilities', null, 'wrong-password');
    expect_error('capabilities with a wrong password', '401', 'ADD_ONLY_AUTH_REQUIRED');
    http('preview', preview_request(c_old1, c_new), 'wrong-password');
    expect_error('preview with a wrong password', '401', 'ADD_ONLY_AUTH_REQUIRED');
    http('changes', l_main, 'wrong-password');
    expect_error('changes with a wrong password', '401', 'ADD_ONLY_AUTH_REQUIRED');
    http('changes', l_main, null);
    expect_error('changes without a password', '401', 'ADD_ONLY_AUTH_REQUIRED');
    http('changes', l_main, c_password, 'synthetic-connector');
    expect_error('changes with another user name', '401', 'ADD_ONLY_AUTH_REQUIRED');

    -- Preview: booleans and counts over biometric punches only. Old 1 has 13
    -- punches, 2 of them from the phone app; 2 of the other 11 are not synced.
    http('preview', preview_request(c_old1, c_new));
    require(g_status = '200' and g_json.get_boolean('success')
            and not g_json.get_boolean('old_cnic_in_hr') and g_json.get_boolean('new_cnic_in_hr')
            and g_json.get_number('old_cnic_rows') = 11
            and g_json.get_number('old_cnic_unsynced_rows') = 2,
            'preview old 1: ' || substr(g_text, 1, 300));
    http('preview', preview_request(c_old2, c_old1));
    require(g_status = '200' and g_json.get_boolean('old_cnic_in_hr')
            and not g_json.get_boolean('new_cnic_in_hr')
            and g_json.get_number('old_cnic_rows') = 2
            and g_json.get_number('old_cnic_unsynced_rows') = 0,
            'preview old 2: ' || substr(g_text, 1, 300));
    http('preview', preview_request('35202', c_new));
    expect_error('preview with a short CNIC', '400', 'INVALID_REQUEST');
    http('preview', replace(preview_request(c_old1, c_new), '"contract_version":"1"',
                            '"contract_version":"2"'));
    expect_error('preview with another contract', '400', 'CONTRACT_VERSION_UNSUPPORTED');
    http('preview', 'not json');
    expect_error('preview that is not JSON', '400', 'INVALID_REQUEST');
    expect_no_change('preview');

    -- Malformed change requests: 400 and nothing changes.
    http('changes', replace(l_main, '"contract_version":"1"', '"contract_version":"2"'));
    expect_error('another contract version', '400', 'CONTRACT_VERSION_UNSUPPORTED');
    for i in 1 .. 101 loop
        l_code := 'f' || to_char(i, 'fm000');
        l_many := l_many || case when i > 1 then ',' end || item(l_code);
        if i = 100 then
            -- 100 punches is allowed; none of these exists.
            http('changes', change_request(l_many));
            require(g_status = '200' and result_count = 100
                    and regexp_count(g_text, 'NOT_IN_ORACLE') = 100
                    and g_json.get_number('old_employee_days') = 0,
                    '100 unknown punches: ' || substr(g_text, 1, 300));
            expect_no_change('100 unknown punches');
        end if;
    end loop;
    http('changes', change_request(l_many));
    expect_error('101 punches', '400', 'BATCH_LIMIT');
    http('changes', change_request(null));
    expect_error('no punches', '400', 'BATCH_LIMIT');
    http('changes', change_request(item('a1') || ',' || item('a2') || ',' || item('a1')));
    expect_error('the same punch twice', '400', 'DUPLICATE_EVENT_UID');
    http('changes', change_request(item('a1', c_new)));
    expect_error('old CNIC equal to the new CNIC', '400', 'INVALID_ITEM');
    http('changes', change_request(item('a1', '352021234567')));
    expect_error('old CNIC of 12 digits', '400', 'INVALID_ITEM');
    http('changes', change_request('17'));
    expect_error('a punch that is not an object', '400', 'INVALID_ITEM');
    http('changes', change_request('{"old_cnic":"' || c_old1 || '"}'));
    expect_error('a punch without an event UID', '400', 'INVALID_ITEM');
    http('changes', change_request(item('a1'), '35202-1234567'));
    expect_error('new CNIC that is not 13 digits', '400', 'INVALID_REQUEST');
    http('changes', change_request(item('a1'), c_new, 'not-a-change-id'));
    expect_error('a change ID that is not a UUID', '400', 'INVALID_REQUEST');
    http('changes', replace(l_main, '"device_serial":"SYNTH-TERMINAL-01",', ''));
    expect_error('no terminal serial', '400', 'INVALID_REQUEST');
    http('changes', '{"contract_version":"1",');
    expect_error('a body that is not JSON', '400', 'INVALID_REQUEST');
    http('changes', replace(change_request('@'), '[@]', '"a1"'));
    expect_error('punches that are not a list', '400', 'INVALID_REQUEST');
    http('changes', null);
    expect_error('an empty body', '400', 'INVALID_REQUEST');

    -- Another session holds a punch of an affected day (here: this session's
    -- own outer transaction). The request does not wait: it lets go, answers
    -- 500 with ORA-00054's code and changes nothing.
    select d.raw_capture_id into l_id from hr_raw_attn_capture_events d
     where d.event_uid = rpad('a5', 64, 'a5') for update;
    http_in_own_transaction(l_main);
    rollback;
    require(g_status = '500' and g_json.get_string('error_code') = 'CNIC_CHANGE_FAILED'
            and g_json.get_number('oracle_sqlcode') = -54
            and g_json.get_number('failure_line') > 0 and not g_json.get_boolean('success'),
            'request behind a row lock: ' || substr(g_text, 1, 300));
    expect_no_change('a request behind a row lock');

    -- The HR sync job is running when the request arrives (here: a job of
    -- the test schema with that name that only sleeps). The request does not
    -- start: it answers 500 with code -20953 and changes nothing, and the
    -- dashboard asks again later.
    sync_job('RUNNING');
    http('changes', l_main);
    require(g_status = '500' and g_json.get_string('error_code') = 'CNIC_CHANGE_FAILED'
            and g_json.get_number('oracle_sqlcode') = -20953
            and g_json.get_number('failure_line') > 0 and not g_json.get_boolean('success'),
            'request while the HR sync job runs: ' || substr(g_text, 1, 300));
    sync_job('STOPPED');
    expect_no_change('a request while the HR sync job runs');

    -- The HR sync job starts while the request is at work (here: a test
    -- trigger starts it when the first log row is written, after the first
    -- punch was moved). The request looks again just before it commits, so
    -- everything it did is undone and the answer is the same 500.
    sync_job('FRESH');
    execute immediate 'create or replace trigger cnic_test_sync_starts'
        || ' before insert on slic_zkt_cnic_change_log'
        || ' declare pragma autonomous_transaction; l_running number;'
        || ' begin dbms_scheduler.enable(''PR_SYNC_ATTN_FROM_RAW_JOB'');'
        || ' for i in 1 .. 600 loop'
        || ' select count(*) into l_running from user_scheduler_running_jobs'
        || ' where job_name = ''PR_SYNC_ATTN_FROM_RAW_JOB'';'
        || ' exit when l_running > 0; dbms_session.sleep(0.2); end loop;'
        || ' commit; end;';
    http('changes', l_main);
    execute immediate 'drop trigger cnic_test_sync_starts';
    require(g_status = '500' and g_json.get_string('error_code') = 'CNIC_CHANGE_FAILED'
            and g_json.get_number('oracle_sqlcode') = -20953 and not g_json.get_boolean('success'),
            'request the HR sync job starts in the middle of: ' || substr(g_text, 1, 300));
    sync_job('STOPPED');
    expect_no_change('a request the HR sync job starts in the middle of');

    -- The real request: 7 punches to move from two old CNICs, 8 to leave.
    for code in (
        select regexp_substr(c_moved || ' ' || c_untouched || ' a3 a5', '[^ ]+', 1, level) code
          from dual
       connect by level <= 20
    ) loop
        l_fixed(code.code) := fixed_text(code.code);
        l_moving(code.code) := moving_text(code.code);
    end loop;
    -- b4 is stored under 7 Nov although its time gives 8 Nov. Only the stored
    -- day is part of the change. So while another session (here: this
    -- session's own outer transaction) holds a punch of 8 Nov, the request
    -- still goes through, and nothing of 8 Nov is changed (checked below).
    select d.raw_capture_id into l_id from hr_raw_attn_capture_events d
     where d.event_uid = rpad('b5', 64, 'b5') for update;
    http_in_own_transaction(l_main);
    rollback;
    require(g_status = '200' and g_json.get_boolean('success'),
            'changes: ' || substr(g_text, 1, 300));
    require(states = 'a1=UPDATED a2=UPDATED b1=UPDATED b2=UPDATED b3=UPDATED b4=UPDATED'
            || ' c8=UPDATED c1=ALREADY c2=REVIEW/OTHER_CNIC c3=REVIEW/NOT_BIOMETRIC'
            || ' c4=REVIEW/SOURCE_MISMATCH c5=REVIEW/SOURCE_MISMATCH c6=REVIEW/SOURCE_MISMATCH'
            || ' c7=REVIEW/SOURCE_MISMATCH ff=NOT_IN_ORACLE',
            'states: ' || states);
    -- Old 2 is employee 502: two of that employee's days used b2 and b3.
    require(g_json.get_boolean('new_cnic_in_hr') and g_json.get_boolean('old_cnic_in_hr')
            and g_json.get_number('old_employee_days') = 2,
            'employee facts: ' || substr(g_text, 1, 200));

    -- Moved punches: new CNIC, DATASYNC 0, every other column as it was.
    for code in (
        select regexp_substr(c_moved, '[^ ]+', 1, level) code from dual connect by level <= 7
    ) loop
        require(fixed_text(code.code) = l_fixed(code.code),
                code.code || ' lost a fixed column: ' || fixed_text(code.code));
        require(moving_text(code.code) like c_new || ' sync=0 in=%',
                code.code || ' not moved: ' || moving_text(code.code));
    end loop;
    -- Every other named punch and every bystander: not one column changed,
    -- CNIC, DATASYNC and the two flags included. That covers a punch answered
    -- REVIEW on a day another punch left (c7), the phone punch that stays the
    -- first punch of its day (a4), and both punches of 8 Nov (b5, b6).
    for code in (
        select regexp_substr(c_untouched, '[^ ]+', 1, level) code from dual connect by level <= 11
    ) loop
        require(fixed_text(code.code) = l_fixed(code.code)
                and moving_text(code.code) = l_moving(code.code),
                code.code || ' changed: ' || moving_text(code.code));
    end loop;
    require(l_moving('a4') = c_old1 || ' sync=1 in=T out=F'
            and l_moving('c7') = c_old1 || ' sync=1 in=T out=F'
            and l_moving('b5') = c_new || ' sync=1 in=T out=F'
            and l_moving('b6') = c_old1 || ' sync=1 in=T out=F',
            'the fixture no longer has flagged, synced punches to leave alone');
    -- The two other punches nobody named stay under their CNIC. Moving a1 and
    -- a2 really changed their place in the day, so their flags changed and
    -- HR's sync reads them again.
    require(fixed_text('a3') = l_fixed('a3') and fixed_text('a5') = l_fixed('a5'),
            'an unnamed punch lost a fixed column');
    -- Daily flags of both CNICs after the move.
    require(moving_text('a1') = c_new || ' sync=0 in=T out=F'
            and moving_text('a2') = c_new || ' sync=0 in=F out=T'
            and moving_text('a5') = c_new || ' sync=0 in=F out=F'
            and moving_text('a3') = c_old1 || ' sync=0 in=F out=T'
            and moving_text('b2') = c_new || ' sync=0 in=T out=F'
            and moving_text('b1') = c_new || ' sync=0 in=F out=T'
            and moving_text('b3') = c_new || ' sync=0 in=T out=F'
            and moving_text('b4') = c_new || ' sync=0 in=T out=F'
            and moving_text('c8') = c_new || ' sync=0 in=T out=F',
            'daily flags after the move: a1 ' || moving_text('a1') || ', a2 ' || moving_text('a2')
            || ', a3 ' || moving_text('a3') || ', a4 ' || moving_text('a4') || ', a5 '
            || moving_text('a5') || ', b1 ' || moving_text('b1') || ', b2 ' || moving_text('b2')
            || ', b4 ' || moving_text('b4'));

    -- One log row per moved punch, with what it held before.
    select count(*),
           count(case when l.event_uid = rpad('a1', 64, 'a1') and l.old_cnic = to_number(c_old1)
                           and l.new_cnic = to_number(c_new) and l.old_datasync = 1
                           and l.attendance_date = date '2025-11-03'
                           and l.device_serial = 'SYNTH-TERMINAL-01' and l.user_id = '1034'
                           and l.requested_by = 'SyntheticAdmin' and l.changed_at is not null
                      then 1 end)
           + count(case when l.event_uid = rpad('b1', 64, 'b1') and l.old_datasync is null
                        then 1 end)
           + count(case when l.event_uid = rpad('b2', 64, 'b2')
                             and l.old_cnic = to_number(c_old2) then 1 end)
           + count(case when l.event_uid = rpad('b4', 64, 'b4')
                             and l.attendance_date = date '2025-11-07' then 1 end)
      into l_count, l_id
      from slic_zkt_cnic_change_log l
      join hr_raw_attn_capture_events d
        on d.event_uid = l.event_uid
       and d.raw_capture_id = l.raw_capture_id
     where l.change_id = c_change;
    require(l_count = 7 and l_id = 4, 'log rows: ' || l_count || ' rows, ' || l_id || ' as expected');
    select count(*), count(distinct l.event_uid) into l_count, l_id from slic_zkt_cnic_change_log l;
    require(l_count = 7 and l_id = 7, 'the log holds other rows');

    -- The flags equal what a fresh recompute of every stored day gives.
    remember_rows;
    l_flags := flags_digest;
    select '{"events":['
           || listagg(
                  '{"cnic":"' || to_char(d.cnic) || '","timestamp":"'
                  || to_char(d.attendance_date, 'YYYY-MM-DD') || 'T12:00:00+05:00"}',
                  ','
              ) within group (order by d.raw_capture_id)
           || ']}'
      into l_events
      from hr_raw_attn_capture_events d;
    slic_zkt_recompute_daily_flags(l_events);
    require(flags_digest = l_flags, 'a fresh recompute gives other daily flags');
    rollback;
    expect_no_change('the fresh recompute, once rolled back,');

    -- The same request again, as after a lost answer: everything moved
    -- answers ALREADY and nothing changes. The log shows that this change
    -- moved b2 and b3, so the answer carries the same 2 days for HR.
    http('changes', l_main);
    require(g_status = '200'
            and states = 'a1=ALREADY a2=ALREADY b1=ALREADY b2=ALREADY b3=ALREADY b4=ALREADY'
            || ' c8=ALREADY c1=ALREADY c2=REVIEW/OTHER_CNIC c3=REVIEW/NOT_BIOMETRIC'
            || ' c4=REVIEW/SOURCE_MISMATCH c5=REVIEW/SOURCE_MISMATCH c6=REVIEW/SOURCE_MISMATCH'
            || ' c7=REVIEW/SOURCE_MISMATCH ff=NOT_IN_ORACLE'
            and g_json.get_boolean('old_cnic_in_hr')
            and g_json.get_number('old_employee_days') = 2,
            'repeat: ' || states || ' ' || substr(g_text, 1, 200));
    expect_no_change('the repeated request');
    -- Another change naming the same punches moved none of them: 0 days.
    http('changes', replace(l_main, c_change, c_other));
    require(g_status = '200' and regexp_count(states, '=ALREADY') = 8
            and g_json.get_number('old_employee_days') = 0,
            'the same punches under another change: ' || substr(g_text, 1, 200));
    expect_no_change('the same punches under another change');

    -- Undo by the same route: a1 back from the new CNIC to old 1. The new
    -- CNIC is employee 501, whose 3 Nov day used a1 as its check-in.
    http('changes', change_request(item('a1', c_new), c_old1, c_undo));
    require(g_status = '200' and states = 'a1=UPDATED'
            and not g_json.get_boolean('new_cnic_in_hr') and g_json.get_boolean('old_cnic_in_hr')
            and g_json.get_number('old_employee_days') = 1,
            'undo: ' || substr(g_text, 1, 300));
    require(fixed_text('a1') = l_fixed('a1') and moving_text('a1') = c_old1 || ' sync=0 in=F out=F'
            and moving_text('a4') = l_moving('a4')
            and moving_text('a3') = c_old1 || ' sync=0 in=F out=T'
            and moving_text('a5') = c_new || ' sync=0 in=T out=F'
            and moving_text('a2') = c_new || ' sync=0 in=F out=T',
            'after the undo: a1 ' || moving_text('a1') || ', a4 ' || moving_text('a4')
            || ', a5 ' || moving_text('a5'));
    select count(*) into l_count from slic_zkt_cnic_change_log l
     where l.change_id = c_undo and l.event_uid = rpad('a1', 64, 'a1')
       and l.old_cnic = to_number(c_new) and l.new_cnic = to_number(c_old1)
       and l.old_datasync = 0;
    require(l_count = 1, 'the undo did not write its log row');

    -- For the rollback check: everything except the install script's objects.
    :cnic_before := schema_digest(true);
    dbms_output.put_line('CNIC_CHANGE_BEHAVIOUR_PASSED');
end;
/

-- STEP log_kept
-- After the rollback with a log that has rows: package gone, log kept.
declare
    l_count number;
    -- __CNIC_CHANGE_HELPERS__
begin
    select count(*) into l_count from dba_objects o
     where o.owner = c_owner and o.object_name = 'SLIC_ZKT_CNIC_CHANGE_API';
    require(l_count = 0, 'the rollback kept the package');
    execute immediate 'select count(*) from slic_zkt_cnic_change_log' into l_count;
    require(l_count = 8, 'the rollback did not keep the 8 log rows: ' || l_count);
    require(schema_digest(true) = :cnic_before, 'the rollback changed another object or a row');
    dbms_output.put_line('CNIC_CHANGE_ROLLBACK_KEEPS_LOG_PASSED');
end;
/

-- STEP final
-- After installing again over the kept log.
declare
    l_count number;
    -- __CNIC_CHANGE_HELPERS__
begin
    require(our_objects = 6 and our_objects(true) = 6, 'objects after the last install');
    execute immediate 'select count(*) from slic_zkt_cnic_change_log' into l_count;
    require(l_count = 8, 'the last install lost log rows: ' || l_count);
    require(schema_digest(true) = :cnic_before, 'the last install changed something else');
    -- This session called the package before it was dropped and created
    -- again. A package that kept state would now raise ORA-04068 once.
    http('capabilities');
    require(g_status = '200' and g_json.get_boolean('ready'), 'capabilities after the last install');
    dbms_output.put_line('CNIC_CHANGE_CHECKS_PASSED');
end;
/
