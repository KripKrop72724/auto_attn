    -- Shared declarations for the CNIC change check blocks. The runner puts
    -- this text into every block, after the block's own variables. Nothing
    -- here names the new package or the log table directly, so a block also
    -- compiles while they do not exist.
    c_username constant varchar2(60) := 'synthetic-cnic-change';
    c_password constant varchar2(60) := 'synthetic-cnic-change-password';
    c_owner constant varchar2(128) := sys_context('userenv', 'current_schema');
    g_status varchar2(10);
    g_text varchar2(32767);
    g_json json_object_t;

    procedure require(p_ok in boolean, p_message in varchar2) is
    begin
        if not nvl(p_ok, false) then
            raise_application_error(
                -20950,
                substr('CNIC_CHANGE_CHECK_FAILED ' || p_message, 1, 2000)
            );
        end if;
    end require;

    function uid_of(p_code in varchar2) return varchar2 is
    begin
        return rpad(p_code, 64, p_code);
    end uid_of;

    -- Runs one handler the way ORDS does: the request headers are in the CGI
    -- environment, the body is the bind body_text, and the answer is read
    -- back from the HTP buffer into g_status, g_text and g_json.
    procedure serve(
        p_handler in varchar2,
        p_request in clob,
        p_password in varchar2,
        p_username in varchar2
    ) is
        l_names owa.vc_arr;
        l_values owa.vc_arr;
        l_page htp.htbuf_arr;
        l_rows integer := 100000;
    begin
        htp.init;
        l_names(1) := 'HTTP_X_API_USERNAME';
        l_values(1) := p_username;
        l_names(2) := 'HTTP_X_API_PASSWORD';
        l_values(2) := p_password;
        owa.init_cgi_env(2, l_names, l_values);
        if instr(p_handler, ':body_text') > 0 then
            execute immediate p_handler using p_request;
        else
            execute immediate p_handler;
        end if;
        htp.get_page(l_page, l_rows);
        g_text := null;
        for i in 1 .. l_rows loop
            g_text := g_text || l_page(i);
        end loop;
        g_status := regexp_substr(g_text, 'Status: ([0-9]+)', 1, 1, null, 1);
        require(instr(g_text, 'application/json') > 0 and instr(g_text, '{') > 0,
                'not a JSON answer: ' || substr(g_text, 1, 300));
        g_json := json_object_t.parse(substr(g_text, instr(g_text, '{')));
        -- An answer never carries a CNIC, a name or Oracle's error text.
        require(not regexp_like(g_text, '[0-9]{13}') and instr(g_text, 'Synthetic') = 0
                and instr(g_text, 'ORA-') = 0,
                'answer reveals data: ' || substr(g_text, 1, 300));
    end serve;

    procedure http(
        p_route in varchar2,
        p_request in clob default null,
        p_password in varchar2 default c_password,
        p_username in varchar2 default c_username
    ) is
    begin
        serve(
            case p_route
                when 'capabilities' then 'begin slic_zkt_cnic_change_api.get_capabilities; end;'
                when 'preview' then 'begin slic_zkt_cnic_change_api.post_preview(:body_text); end;'
                else 'begin slic_zkt_cnic_change_api.post_change(:body_text); end;'
            end,
            p_request, p_password, p_username
        );
    end http;

    -- The stand-in for the HR sync job: a job of the test schema with that
    -- name that only sleeps. FRESH makes it new and disabled, RUNNING makes
    -- it new, starts it and waits until it runs, STOPPED stops it.
    procedure sync_job(p_state in varchar2) is
        l_name constant varchar2(200) := c_owner || '.PR_SYNC_ATTN_FROM_RAW_JOB';
        l_want constant number := case p_state when 'RUNNING' then 1 else 0 end;
        l_running number;
    begin
        if p_state = 'STOPPED' then
            dbms_scheduler.stop_job(l_name, force => true);
        else
            dbms_scheduler.drop_job(l_name, force => true);
            dbms_scheduler.create_job(
                job_name => l_name,
                job_type => 'PLSQL_BLOCK',
                job_action => 'begin dbms_session.sleep(300); end;',
                enabled => (p_state = 'RUNNING'),
                auto_drop => false
            );
        end if;
        for i in 1 .. 600 loop
            select count(*) into l_running
              from dba_scheduler_running_jobs r
             where r.owner = c_owner and r.job_name = 'PR_SYNC_ATTN_FROM_RAW_JOB';
            exit when l_running = l_want;
            dbms_session.sleep(0.2);
        end loop;
        require(l_running = l_want, 'the test sync job is not ' || lower(p_state));
    end sync_job;

    -- Row count and a hash over every column of every row of one table.
    function table_digest(p_table in varchar2) return varchar2 is
        l_columns varchar2(32767);
        l_result varchar2(200);
    begin
        for c in (
            select t.column_name, t.data_type, t.column_id
              from dba_tab_columns t
             where t.owner = c_owner and t.table_name = p_table
             order by t.column_id
        ) loop
            l_columns := l_columns || case when l_columns is not null then ' || ''.'' || ' end
                || 'ora_hash('
                || case
                       when c.data_type = 'CLOB'
                       then 'dbms_lob.substr("' || c.column_name || '", 2000, 1)'
                       else '"' || c.column_name || '"'
                   end
                || ', 4294967295, ' || c.column_id || ')';
        end loop;
        execute immediate 'select count(*) || ''/'' || nvl(sum(ora_hash(' || l_columns
            || ')), 0) from "' || c_owner || '"."' || p_table || '"'
            into l_result;
        return l_result;
    end table_digest;

    -- Every object, source line, column, index, constraint and trigger of the
    -- test schema and every row of its tables. With p_skip_ours the objects
    -- the install script creates are left out, so the result must equal the
    -- one taken before the install.
    function schema_digest(p_skip_ours in boolean) return varchar2 is
        l_skip varchar2(1) := case when p_skip_ours then 'Y' else 'N' end;
        l_text varchar2(4000);
        l_part varchar2(200);
    begin
        select count(*) || '/' || nvl(sum(ora_hash(o.object_name || '|' || o.object_type || '|' || o.status)), 0)
          into l_part
          from dba_objects o
         where o.owner = c_owner
           and (l_skip = 'N'
                or (o.object_name not like 'SLIC_ZKT_CNIC_CHANGE%' and o.object_name not like 'ISEQ$$%'));
        l_text := 'objects=' || l_part;
        select count(*) || '/' || nvl(sum(ora_hash(s.name || '|' || s.type || '|' || s.line || '|' || s.text)), 0)
          into l_part
          from dba_source s
         where s.owner = c_owner
           and (l_skip = 'N' or s.name not like 'SLIC_ZKT_CNIC_CHANGE%');
        l_text := l_text || ' source=' || l_part;
        select count(*) || '/' || nvl(sum(ora_hash(t.table_name || '|' || t.column_name || '|' || t.data_type
                   || '|' || t.data_length || '|' || t.nullable || '|' || t.column_id)), 0)
          into l_part
          from dba_tab_columns t
         where t.owner = c_owner
           and (l_skip = 'N' or t.table_name not like 'SLIC_ZKT_CNIC_CHANGE%');
        l_text := l_text || ' columns=' || l_part;
        select count(*) || '/' || nvl(sum(ora_hash(i.index_name || '|' || i.table_name || '|' || i.column_name
                   || '|' || i.column_position)), 0)
          into l_part
          from dba_ind_columns i
         where i.index_owner = c_owner
           and (l_skip = 'N' or i.table_name not like 'SLIC_ZKT_CNIC_CHANGE%');
        l_text := l_text || ' indexes=' || l_part;
        select count(*) || '/' || nvl(sum(ora_hash(k.constraint_name || '|' || k.constraint_type || '|'
                   || k.table_name || '|' || k.status)), 0)
          into l_part
          from dba_constraints k
         where k.owner = c_owner
           and (l_skip = 'N' or k.table_name not like 'SLIC_ZKT_CNIC_CHANGE%');
        l_text := l_text || ' constraints=' || l_part;
        select count(*) || '/' || nvl(sum(ora_hash(g.trigger_name || '|' || g.table_name || '|' || g.status)), 0)
          into l_part
          from dba_triggers g
         where g.owner = c_owner;
        l_text := l_text || ' triggers=' || l_part;
        for t in (
            select a.table_name
              from dba_tables a
             where a.owner = c_owner
               and (l_skip = 'N' or a.table_name not like 'SLIC_ZKT_CNIC_CHANGE%')
             order by a.table_name
        ) loop
            l_text := l_text || ' ' || t.table_name || '=' || table_digest(t.table_name);
        end loop;
        return l_text;
    end schema_digest;

    -- How many objects of the install script exist, and how many are VALID.
    function our_objects(p_valid_only in boolean default false) return number is
        l_valid varchar2(1) := case when p_valid_only then 'Y' else 'N' end;
        l_count number;
    begin
        select count(*)
          into l_count
          from dba_objects o
         where o.owner = c_owner
           and o.object_name like 'SLIC_ZKT_CNIC_CHANGE%'
           and (l_valid = 'N' or o.status = 'VALID');
        return l_count;
    end our_objects;

    -- Every route of every REST module except add_cnic_change (read through
    -- dynamic SQL: only the schema with the ORDS stand-in has these tables).
    function other_modules return varchar2 is
        l_text varchar2(200);
    begin
        execute immediate
            'select count(*) || ''/'' || nvl(sum(ora_hash(m.id || ''|'' || m.name || ''|'''
            || ' || m.uri_prefix || ''|'' || m.items_per_page || ''|'' || m.status || ''|'''
            || ' || t.id || ''|'' || t.uri_template || ''|'' || h.id || ''|'' || h.method'
            || ' || ''|'' || h.source_type || ''|'' || dbms_lob.substr(h.source, 2000, 1))), 0)'
            || ' from user_ords_modules m'
            || ' join user_ords_templates t on t.module_id = m.id'
            || ' join user_ords_handlers h on h.template_id = t.id'
            || ' where m.name <> ''add_cnic_change'''
            into l_text;
        return l_text;
    end other_modules;
