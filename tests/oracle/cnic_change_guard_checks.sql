-- Check blocks for the refusals and the automatic undo of the CNIC change
-- install (run_cnic_change_checks.py). The runner changes the test schema
-- between these steps (a foreign object under one of the new names, an
-- unconfigured credential, a helper package the new package cannot compile
-- against) and runs the real scripts, which must refuse or undo.

-- STEP guard_snapshot
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    :cnic_before := schema_digest(false);
    dbms_output.put_line('cnic_change_test=snapshot taken');
end;
/

-- STEP guard_unchanged
-- After a run that must have refused, or failed and undone itself.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    require(schema_digest(false) = :cnic_before,
            'a refused or undone run left a change: ' || schema_digest(false) || ' / '
            || :cnic_before);
    dbms_output.put_line('cnic_change_test=nothing changed');
end;
/

-- STEP guard_installed
-- After a good install: remember the exact package source.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    require(our_objects = 6 and our_objects(true) = 6, 'objects after the install');
    select count(*) || '/' || sum(ora_hash(s.type || '|' || s.line || '|' || s.text))
      into :cnic_stamp
      from dba_source s
     where s.owner = c_owner and s.name = 'SLIC_ZKT_CNIC_CHANGE_API';
    http('capabilities');
    require(g_status = '200' and g_json.get_boolean('ready'), 'capabilities after the install');
    dbms_output.put_line('cnic_change_test=installed');
end;
/

-- STEP guard_kept
-- The unchanged rollback block was just run here, where package ORDS cannot
-- be called. It could not look at the REST module, so it must have removed
-- nothing.
declare
    l_source varchar2(200);
    -- __CNIC_CHANGE_HELPERS__
begin
    require(our_objects = 6 and our_objects(true) = 6, 'a refused rollback removed something');
    select count(*) || '/' || sum(ora_hash(s.type || '|' || s.line || '|' || s.text))
      into l_source
      from dba_source s
     where s.owner = c_owner and s.name = 'SLIC_ZKT_CNIC_CHANGE_API';
    require(l_source = :cnic_stamp, 'a refused rollback changed the package');
    dbms_output.put_line('cnic_change_test=rollback refused without ORDS');
end;
/

-- STEP guard_restored
-- After an upgrade that did not compile: the exact previous source is back
-- and the log table is still there.
declare
    l_source varchar2(200);
    l_count number;
    -- __CNIC_CHANGE_HELPERS__
begin
    select count(*) || '/' || sum(ora_hash(s.type || '|' || s.line || '|' || s.text))
      into l_source
      from dba_source s
     where s.owner = c_owner and s.name = 'SLIC_ZKT_CNIC_CHANGE_API';
    require(l_source = :cnic_stamp, 'the previous package source was not put back exactly');
    select count(*) into l_count from dba_tables t
     where t.owner = c_owner and t.table_name = 'SLIC_ZKT_CNIC_CHANGE_LOG';
    require(l_count = 1, 'the failed upgrade removed the log table');
    dbms_output.put_line('CNIC_CHANGE_RESTORE_PASSED');
end;
/

-- STEP guard_not_ready
-- The package now carries the rotated credential, and the runner has just
-- made SLIC_ZKT_RECOMPUTE_DAILY_FLAGS invalid.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    require(our_objects(true) = 6, 'the package must stay VALID while the recompute is not');
    http('capabilities', null, c_password);
    require(g_status = '401', 'the old password still works after the credential changed');
    http('capabilities', null, 'synthetic-rotated-password');
    require(g_status = '200' and not g_json.get_boolean('ready'),
            'capabilities with an invalid recompute: ' || substr(g_text, 1, 300));
    http('changes', '{"contract_version":"1"}', 'synthetic-rotated-password');
    require(g_status = '409' and g_json.get_string('error_code') = 'NOT_READY',
            'changes with an invalid recompute: ' || substr(g_text, 1, 300));
    dbms_output.put_line('cnic_change_test=not ready reported');
end;
/

-- STEP guard_no_sync_job
-- The recompute procedure is VALID again, and the runner has just dropped the
-- job the package takes for the HR sync. Without it the package could not
-- tell when that sync runs, so it is not ready.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    require(our_objects(true) = 6, 'the package must stay VALID without the job');
    http('capabilities', null, 'synthetic-rotated-password');
    require(g_status = '200' and not g_json.get_boolean('ready'),
            'capabilities without the HR sync job: ' || substr(g_text, 1, 300));
    http('changes', '{"contract_version":"1"}', 'synthetic-rotated-password');
    require(g_status = '409' and g_json.get_string('error_code') = 'NOT_READY',
            'changes without the HR sync job: ' || substr(g_text, 1, 300));
    dbms_output.put_line('cnic_change_test=not ready without the HR sync job');
end;
/

-- STEP guard_ready
-- The job is back.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    http('capabilities', null, 'synthetic-rotated-password');
    require(g_status = '200' and g_json.get_boolean('ready'),
            'capabilities with a valid recompute: ' || substr(g_text, 1, 300));
    dbms_output.put_line('CNIC_CHANGE_GUARDS_PASSED');
end;
/
