-- Check blocks for the REST step of the CNIC change install
-- (run_cnic_change_checks.py). The test schema holds a stand-in for ORDS
-- (cnic_change_ords_stub.sql) with the existing module in it, and the real
-- install and rollback scripts run unchanged between these steps: as the
-- schema's own user with only its own rights, the way APEX runs them. These
-- check blocks run as the DBA login of the test container.

-- STEP ords_snapshot
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    :cnic_before := schema_digest(false);
    :cnic_stamp := other_modules;
    require(:cnic_stamp like '2/%', 'the existing module is not in place: ' || :cnic_stamp);
    dbms_output.put_line('cnic_change_test=snapshot taken');
end;
/

-- STEP ords_not_owner
-- The install and the rollback were just run by the DBA login with the test
-- schema as its current schema. Package ORDS would work on the DBA's own
-- schema then, so both must have refused.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    require(our_objects = 0, 'an install by another user created something');
    require(schema_digest(false) = :cnic_before, 'a run by another user changed something');
    require(other_modules = :cnic_stamp, 'the existing REST module changed');
    dbms_output.put_line('cnic_change_test=another user was refused');
end;
/

-- STEP ords_installed
-- After the install: a module of its own with exactly the three routes, and
-- the existing module untouched.
declare
    l_count number;
    -- __CNIC_CHANGE_HELPERS__
begin
    require(our_objects = 6 and our_objects(true) = 6, 'objects after the install');
    select count(*) into l_count from user_ords_modules m
     where m.name = 'add_cnic_change' and m.uri_prefix = '/add_cnic_change/'
       and m.items_per_page = 0 and m.status = 'PUBLISHED';
    require(l_count = 1, 'module add_cnic_change is not defined at /add_cnic_change/');
    select count(*) into l_count
      from user_ords_modules m
      join user_ords_templates t on t.module_id = m.id
     where m.name = 'add_cnic_change';
    require(l_count = 3, 'expected 3 route templates, found ' || l_count);
    select count(*) into l_count
      from user_ords_modules m
      join user_ords_templates t on t.module_id = m.id
      join user_ords_handlers h on h.template_id = t.id
     where m.name = 'add_cnic_change'
       and h.source_type = 'plsql/block'
       and h.items_per_page = 0
       and ((t.uri_template = 'capabilities' and h.method = 'GET'
             and dbms_lob.compare(h.source, to_clob(
                     'begin slic_zkt_cnic_change_api.get_capabilities; end;')) = 0)
            or (t.uri_template = 'preview' and h.method = 'POST'
                and dbms_lob.compare(h.source, to_clob(
                        'begin slic_zkt_cnic_change_api.post_preview(:body_text); end;')) = 0)
            or (t.uri_template = 'changes' and h.method = 'POST'
                and dbms_lob.compare(h.source, to_clob(
                        'begin slic_zkt_cnic_change_api.post_change(:body_text); end;')) = 0));
    require(l_count = 3, 'the 3 routes are not exactly as specified: ' || l_count);
    require(other_modules = :cnic_stamp, 'the existing REST module changed');

    -- Run each route's stored source the way ORDS would.
    for route in (
        select t.uri_template, dbms_lob.substr(h.source, 4000, 1) source
          from user_ords_modules m
          join user_ords_templates t on t.module_id = m.id
          join user_ords_handlers h on h.template_id = t.id
         where m.name = 'add_cnic_change'
         order by t.uri_template
    ) loop
        serve(
            route.source,
            case route.uri_template
                when 'preview' then
                    '{"contract_version":"1","old_cnic":"3520212345678","new_cnic":"3520212345671"}'
                when 'changes' then '{"contract_version":"1"}'
            end,
            c_password, c_username
        );
        require(g_status = case route.uri_template when 'changes' then '400' else '200' end,
                'route ' || route.uri_template || ': ' || substr(g_text, 1, 300));
    end loop;
    dbms_output.put_line('cnic_change_test=REST module checked');
end;
/

-- STEP ords_tamper
-- After the second install (which must have changed nothing): take one route
-- away, so the next install has to define the module again.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    require(other_modules = :cnic_stamp, 'the existing REST module changed');
    delete from user_ords_handlers h
     where h.template_id in (
               select t.id
                 from user_ords_templates t
                 join user_ords_modules m on m.id = t.module_id
                where m.name = 'add_cnic_change' and t.uri_template = 'preview'
           );
    require(sql%rowcount = 1, 'the preview route was not there');
    commit;
    dbms_output.put_line('cnic_change_test=one route removed');
end;
/

-- STEP ords_repaired
declare
    l_count number;
    -- __CNIC_CHANGE_HELPERS__
begin
    select count(*) into l_count
      from user_ords_modules m
      join user_ords_templates t on t.module_id = m.id
      join user_ords_handlers h on h.template_id = t.id
     where m.name = 'add_cnic_change';
    require(l_count = 3, 'the install did not define the module again: ' || l_count);
    require(other_modules = :cnic_stamp, 'the existing REST module changed');
    http('capabilities');
    require(g_status = '200' and g_json.get_boolean('ready'), 'capabilities after the repair');
    dbms_output.put_line('cnic_change_test=REST module repaired');
end;
/

-- STEP ords_removed
-- After the rollback: everything is exactly as before the install.
declare
    l_count number;
    -- __CNIC_CHANGE_HELPERS__
begin
    select count(*) into l_count from user_ords_modules m where m.name = 'add_cnic_change';
    require(l_count = 0 and our_objects = 0, 'the rollback left something behind');
    require(schema_digest(false) = :cnic_before,
            'not as before the install: ' || schema_digest(false) || ' / ' || :cnic_before);
    dbms_output.put_line('CNIC_CHANGE_ORDS_PASSED');
end;
/

-- STEP ords_break_rest
-- Make the REST step itself fail: the stand-in refuses the third route,
-- after the log table, the package and two routes are in place.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    execute immediate 'create or replace trigger cnic_test_break_rest'
        || ' before insert on user_ords_handlers for each row'
        || ' begin if dbms_lob.instr(:new.source, ''post_change'') > 0 then'
        || ' raise_application_error(-20999, ''CNIC change test, this route cannot be defined'');'
        || ' end if; end;';
    :cnic_before := schema_digest(false);
    dbms_output.put_line('cnic_change_test=the REST step is set to fail');
end;
/

-- STEP ords_rest_undone
-- The install must have failed at its REST step and removed what it had
-- created: no module, no package, no log table, everything else as it was.
declare
    l_count number;
    -- __CNIC_CHANGE_HELPERS__
begin
    select count(*) into l_count from user_ords_modules m
     where m.name = 'add_cnic_change' or m.uri_prefix = '/add_cnic_change/';
    require(l_count = 0, 'the failed REST step left its module behind');
    require(our_objects = 0, 'the failed REST step left an object behind');
    require(schema_digest(false) = :cnic_before,
            'not as before the failed install: ' || schema_digest(false) || ' / ' || :cnic_before);
    require(other_modules = :cnic_stamp, 'the existing REST module changed');
    execute immediate 'drop trigger cnic_test_break_rest';
    dbms_output.put_line('CNIC_CHANGE_ORDS_UNDO_PASSED');
end;
/

-- STEP ords_foreign_prefix
-- Somebody else's module already sits at /add_cnic_change/.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    insert into user_ords_modules (id, name, uri_prefix, items_per_page, status)
    values (900, 'someone_elses_module', '/add_cnic_change/', 0, 'PUBLISHED');
    commit;
    :cnic_before := schema_digest(false);
end;
/

-- STEP ords_foreign_module
-- The install must have refused. Now a module with the new name exists but
-- calls another package.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    require(schema_digest(false) = :cnic_before, 'a refused install changed something');
    delete from user_ords_modules m where m.id = 900;
    ords.define_module(
        p_module_name => 'add_cnic_change',
        p_base_path => '/add_cnic_change/',
        p_items_per_page => 0
    );
    ords.define_template(p_module_name => 'add_cnic_change', p_pattern => 'changes');
    ords.define_handler(
        p_module_name => 'add_cnic_change',
        p_pattern => 'changes',
        p_method => 'POST',
        p_source_type => ords.source_type_plsql,
        p_source => 'begin some_other_package.run(:body_text); end;'
    );
    commit;
    :cnic_before := schema_digest(false);
end;
/

-- STEP ords_refusals_done
-- The rollback and the install must both have refused.
declare
    -- __CNIC_CHANGE_HELPERS__
begin
    require(schema_digest(false) = :cnic_before, 'a refused rollback or install changed something');
    ords.delete_module(p_module_name => 'add_cnic_change');
    commit;
    dbms_output.put_line('CNIC_CHANGE_ORDS_REFUSALS_PASSED');
end;
/
