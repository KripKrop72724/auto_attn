-- Synthetic punches for the CNIC change proof. Run with the test schema as
-- the current schema. No row comes from a real person or a real terminal.
--
-- CNICs: 3520212345678 "old 1" (no employee), 3520298765432 "old 2"
-- (employee 502), 3520212345671 "new" (employee 501), 3520211111117 "other".
-- The terminal user being corrected is user 1034 on SYNTH-TERMINAL-01.
declare
    l_id number := 1000;
    l_json clob;

    procedure punch(
        p_code in varchar2,
        p_cnic in number,
        p_time in varchar2,
        p_serial in varchar2 default 'SYNTH-TERMINAL-01',
        p_user in varchar2 default '1034',
        p_source in varchar2 default null,
        p_stored_day_shift in number default 0
    ) is
    begin
        l_id := l_id + 1;
        insert into hr_raw_attn_capture_events (
            raw_capture_id, event_uid, zone_id, device_id, device_serial, user_id,
            employee_name, event_timestamp, clock_diff_seconds, capture_type, trust_status,
            received_at, attendance_date, check_in, check_out, raw_punch, datasync, source, cnic
        ) values (
            l_id, rpad(p_code, 64, p_code), 'SYNTH-ZONE', 'SYNTH-DEVICE', p_serial, p_user,
            'Synthetic Person ' || p_code,
            from_tz(to_timestamp(p_time, 'YYYY-MM-DD HH24:MI:SS'), 'Asia/Karachi'), 0, 'LIVE',
            'TRUSTED_LIVE', systimestamp,
            trunc(to_date(p_time, 'YYYY-MM-DD HH24:MI:SS')) + p_stored_day_shift,
            'F', 'F', 'F', 1, p_source, p_cnic
        );
    end punch;

    procedure day_row(
        p_id in number, p_employee in number, p_day in varchar2,
        p_check_in in varchar2, p_check_out in varchar2
    ) is
    begin
        insert into hr_employee_attendance (
            attendance_id, employee_id, attendance_date, check_in_time, check_out_time, marked_by
        ) values (
            p_id, p_employee, to_date(p_day, 'YYYY-MM-DD'),
            to_date(p_check_in, 'YYYY-MM-DD HH24:MI:SS'),
            to_date(p_check_out, 'YYYY-MM-DD HH24:MI:SS'), 'BIOMETRIC'
        );
    end day_row;
begin
    insert into hr_employee (employee_id, cnic, employee_name)
    values (501, 3520212345671, 'Synthetic New');
    insert into hr_employee (employee_id, cnic, employee_name)
    values (502, 3520298765432, 'Synthetic Old Two');
    insert into hr_employee (employee_id, cnic, employee_name)
    values (503, 3520200000003, 'Synthetic Bystander');

    -- 3 Nov 2025: two punches to move, another terminal user and a phone
    -- punch under the old CNIC, and one punch already under the new CNIC.
    punch('a1', 3520212345678, '2025-11-03 09:00:10');
    punch('a2', 3520212345678, '2025-11-03 17:30:20');
    punch('a3', 3520212345678, '2025-11-03 12:00:00', p_user => '2000');
    punch('a4', 3520212345678, '2025-11-03 08:00:00', p_serial => null, p_user => 'M-77',
          p_source => 'MOBILE');
    punch('a5', 3520212345671, '2025-11-03 13:00:00', p_serial => 'SYNTH-TERMINAL-02',
          p_user => '77');
    -- Punches to move from both old CNICs, one of them after midnight.
    punch('b1', 3520212345678, '2025-11-04 08:55:00');
    punch('b2', 3520298765432, '2025-11-04 07:00:00');
    punch('b3', 3520298765432, '2025-11-06 00:30:00');
    -- Stored under the day before the day its time gives.
    punch('b4', 3520212345678, '2025-11-08 00:20:00', p_stored_day_shift => -1);
    -- Bystanders on the day b4's time gives (8 Nov), where b4 is not stored:
    -- one under the new CNIC and one under the old CNIC. That day is not part
    -- of the change, so neither may be locked or changed in any column.
    punch('b5', 3520212345671, '2025-11-08 10:00:00', p_serial => 'SYNTH-TERMINAL-02',
          p_user => '77');
    punch('b6', 3520212345678, '2025-11-08 11:00:00', p_user => '2000');
    -- Named by the request but never to be changed, each alone on its day.
    punch('c1', 3520212345671, '2025-11-10 18:00:00');
    punch('c2', 3520211111117, '2025-11-10 09:00:00');
    punch('c3', 3520212345678, '2025-11-11 09:00:00', p_source => 'MOBILE');
    punch('c4', 3520212345678, '2025-11-12 09:00:00', p_serial => null);
    punch('c5', 3520212345678, '2025-11-13 09:00:00', p_serial => 'SYNTH-TERMINAL-09');
    punch('c6', 3520212345678, '2025-11-14 09:00:00', p_user => '9999');
    -- Named by the request, not to be changed, and on a day another punch
    -- (b1) is moved away from. It is the first punch of that day before and
    -- after, so not one column of it may change, DATASYNC included.
    punch('c7', 3520212345678, '2025-11-04 06:00:00', p_user => '9999');
    -- SOURCE spelled out as BIOMETRIC: to be moved like a null SOURCE.
    punch('c8', 3520212345678, '2025-11-15 09:00:00', p_source => 'BIOMETRIC');
    -- A bystander nobody names.
    punch('d1', 3520200000003, '2025-11-16 09:00:00', p_serial => 'SYNTH-TERMINAL-02',
          p_user => '5');

    -- HR attendance days. Employee 502 (old 2): two days built from b2 and
    -- b3, one day with b2's time two days late, and another employee's day.
    day_row(1, 502, '2025-11-04', '2025-11-04 07:00:00', '2025-11-04 16:00:00');
    day_row(2, 502, '2025-11-05', '2025-11-05 20:00:00', '2025-11-06 00:30:00');
    day_row(3, 502, '2025-11-06', '2025-11-04 07:00:00', null);
    day_row(4, 503, '2025-11-04', '2025-11-04 07:00:00', null);
    day_row(5, 501, '2025-11-03', '2025-11-03 09:00:10', '2025-11-03 17:30:20');

    -- Start from flags the real procedure computed, naming every stored day.
    select '{"events":['
           || listagg(
                  '{"cnic":"' || to_char(cnic) || '","timestamp":"'
                  || to_char(attendance_date, 'YYYY-MM-DD') || 'T12:00:00+05:00"}',
                  ','
              ) within group (order by raw_capture_id)
           || ']}'
      into l_json
      from hr_raw_attn_capture_events;
    slic_zkt_recompute_daily_flags(l_json);
    update hr_raw_attn_capture_events set datasync = 1;
    update hr_raw_attn_capture_events set datasync = null where event_uid = rpad('b1', 64, 'b1');
    update hr_raw_attn_capture_events set datasync = 0 where event_uid = rpad('a3', 64, 'a3');
    commit;
end;
/
