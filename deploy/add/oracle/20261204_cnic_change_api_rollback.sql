set define off
set serveroutput on
whenever sqlerror exit failure rollback

/*
  Undo 20261204_cnic_change_api.sql.

  Removes only that script's own objects:
  1. REST module add_cnic_change, only when it sits at /add_cnic_change/ and
     every handler in it calls SLIC_ZKT_CNIC_CHANGE_API.
  2. Package SLIC_ZKT_CNIC_CHANGE_API, only when it carries that script's
     marker.
  3. Table SLIC_ZKT_CNIC_CHANGE_LOG, only when it has that script's exact
     columns and holds no rows. A log with rows is the record of the punches
     that were moved: it is kept and the output says so.

  It looks at all three first. If any of them exists but is not that
  script's own, it stops (ORA-20956 to ORA-20958) and removes nothing. It
  also stops and removes nothing (ORA-20955) when package ORDS cannot be
  called, or when the block is run by another user than the schema's own:
  then it could not see the REST module, and dropping the package would
  leave the three routes published with nothing behind them. No other
  object is touched and no row of attendance data is changed: punches that
  were already moved stay under their new CNIC. Running it again is safe:
  it reports what is no longer there.

  Apply it like the install: as SLIC_HRM itself, in APEX SQL Workshop > SQL
  Commands, pasting only the block from DECLARE to the final END;.
*/
declare
  -- REQUIRED: the REST module is looked at first, and the script stops when
  -- package ORDS cannot be called. Only the CI runner changes this value, for
  -- its test database without ORDS; the script refuses that value when ORDS exists.
  c_rest_mode constant varchar2(30) := 'REQUIRED';
  c_api constant varchar2(30) := 'SLIC_ZKT_CNIC_CHANGE_API';
  c_log constant varchar2(30) := 'SLIC_ZKT_CNIC_CHANGE_LOG';
  c_marker constant varchar2(30) := 'cnic_change_api_marker';
  c_log_columns constant varchar2(400) :=
    'LOG_ID=NUMBER|CHANGE_ID=VARCHAR2(36)|EVENT_UID=VARCHAR2(150)|RAW_CAPTURE_ID=NUMBER'
    || '|DEVICE_SERIAL=VARCHAR2(400)|USER_ID=VARCHAR2(200)|OLD_CNIC=NUMBER|NEW_CNIC=NUMBER'
    || '|OLD_DATASYNC=NUMBER|ATTENDANCE_DATE=DATE|REQUESTED_BY=VARCHAR2(120)'
    || '|CHANGED_AT=TIMESTAMP(6) WITH TIME ZONE';
  c_modules constant varchar2(100) := 'select count(*) from user_ords_modules where ';
  -- The schema being changed: the APEX parsing schema (SLIC_HRM).
  l_owner constant varchar2(128) := sys_context('userenv', 'current_schema');
  l_spec clob;
  l_columns varchar2(4000);
  l_count number;
  l_ords boolean;
  l_module boolean := false;
  l_package boolean := false;
  l_table boolean := false;

  procedure say(p_text in varchar2) is
  begin
    dbms_output.put_line('cnic_change_' || p_text);
  end say;

  procedure refuse(p_code in pls_integer, p_text in varchar2) is
  begin
    raise_application_error(p_code, p_text || ' Nothing was removed.');
  end refuse;

  function count_of(p_query in varchar2) return number is
    l_n number;
  begin
    execute immediate p_query into l_n;
    return l_n;
  end count_of;

  function ords_available return boolean is
  begin
    execute immediate 'declare l_type varchar2(100) := ords.source_type_plsql; begin null; end;';
    return true;
  exception
    when others then
      return false;
  end ords_available;
begin
  say('schema=' || l_owner);

  -- 1. Look. Nothing is removed unless everything found was made by the
  -- install script, and unless the REST module can be seen from here.
  l_ords := ords_available;
  if (c_rest_mode = 'REQUIRED' and not l_ords)
     or (c_rest_mode <> 'REQUIRED' and (l_ords or c_rest_mode <> 'TEST_WITHOUT_ORDS')) then
    refuse(-20955, 'Package ORDS ' || case when l_ords then 'is' else 'is not' end
      || ' available and c_rest_mode is ' || c_rest_mode
      || ', so the REST module cannot be looked at and removed first.');
  end if;
  -- Package ORDS works on the user who runs it, not on the current schema.
  if l_ords and sys_context('userenv', 'current_user') <> l_owner then
    refuse(-20955, 'This block runs as ' || sys_context('userenv', 'current_user')
      || ' on schema ' || l_owner || '. Run it as ' || l_owner
      || ' itself, so the REST module of that schema is the one removed.');
  end if;
  if l_ords and count_of(c_modules || 'name = ''add_cnic_change''') > 0 then
    if count_of(c_modules || 'name = ''add_cnic_change'' and uri_prefix = ''/add_cnic_change/''') <> 1
       or count_of('select count(*) from user_ords_modules m'
            || ' join user_ords_templates t on t.module_id = m.id'
            || ' join user_ords_handlers h on h.template_id = t.id'
            || ' where m.name = ''add_cnic_change'''
            || ' and instr(lower(h.source), ''slic_zkt_cnic_change_api.'') = 0') <> 0 then
      refuse(-20956, 'REST module add_cnic_change is not the one the install script defined.');
    end if;
    l_module := true;
  end if;

  for o in (
    select a.object_name, a.object_type from all_objects a
     where a.owner = l_owner and a.object_name in (c_api, c_log)
  ) loop
    if o.object_name = c_api and o.object_type in ('PACKAGE', 'PACKAGE BODY') then
      l_package := true;
    elsif o.object_name = c_log and o.object_type = 'TABLE' then
      l_table := true;
    else
      refuse(-20957, o.object_name || ' is a ' || lower(o.object_type)
        || ' that is not the install script''s own.');
    end if;
  end loop;
  if l_package then
    for s in (
      select a.text from all_source a
       where a.owner = l_owner and a.name = c_api and a.type = 'PACKAGE'
       order by a.line
    ) loop
      l_spec := l_spec || s.text;
    end loop;
    if nvl(instr(l_spec, c_marker), 0) = 0 then
      refuse(-20957, c_api || ' is not the package the install script made.');
    end if;
  end if;
  if l_table then
    select listagg(column_name || '=' || data_type
             || case when data_type = 'VARCHAR2' then '(' || char_length || ')' end, '|')
             within group (order by column_id)
      into l_columns
      from all_tab_columns
     where owner = l_owner and table_name = c_log;
    if nvl(l_columns, '-') <> c_log_columns then
      refuse(-20958, c_log || ' is not the table the install script made.');
    end if;
  end if;

  -- 2. Remove: REST module, then the package, then the log table if empty.
  if l_module then
    execute immediate 'begin ords.delete_module(p_module_name => ''add_cnic_change''); end;';
    commit;
    say('rest_module=add_cnic_change removed');
  elsif l_ords then
    say('rest_module=not present; nothing removed');
  else
    say('rest_module=NOT CHECKED, test database without ORDS (c_rest_mode=' || c_rest_mode || ')');
  end if;

  if l_package then
    execute immediate 'drop package slic_zkt_cnic_change_api';
    say('package=dropped');
  else
    say('package=not present; nothing dropped');
  end if;

  if not l_table then
    say('log_table=not present; nothing dropped');
  else
    l_count := count_of('select count(*) from slic_zkt_cnic_change_log');
    if l_count = 0 then
      execute immediate 'drop table slic_zkt_cnic_change_log purge';
      say('log_table=dropped (it was empty)');
    else
      say('log_table=KEPT with ' || l_count || ' rows, the record of the punches that were moved');
    end if;
  end if;
  say('attendance_rows_changed=0');
end;
/
