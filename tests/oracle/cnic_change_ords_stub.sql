-- A stand-in for ORDS in one test schema (run_cnic_change_checks.py), so the
-- install script's REST step runs in CI: package ORDS with the four calls the
-- CNIC change scripts make, and tables with the names and columns of the
-- USER_ORDS_* views those scripts read. The real ORDS is not installed in the
-- test container. Run with the test schema as the current schema.
create table user_ords_modules (
    id number not null,
    name varchar2(255) not null,
    uri_prefix varchar2(255) not null,
    items_per_page number,
    status varchar2(30),
    comments varchar2(4000),
    constraint cnic_stub_modules_pk primary key (id),
    constraint cnic_stub_modules_uk unique (name)
);
create table user_ords_templates (
    id number not null,
    module_id number not null,
    uri_template varchar2(600) not null,
    constraint cnic_stub_templates_pk primary key (id),
    constraint cnic_stub_templates_uk unique (module_id, uri_template)
);
create table user_ords_handlers (
    id number not null,
    template_id number not null,
    method varchar2(10) not null,
    source_type varchar2(30),
    items_per_page number,
    source clob,
    constraint cnic_stub_handlers_pk primary key (id),
    constraint cnic_stub_handlers_uk unique (template_id, method)
);
create sequence cnic_stub_ids start with 100 nocache;

create or replace package ords authid definer as
    source_type_plsql constant varchar2(30) := 'plsql/block';
    procedure define_module(
        p_module_name in varchar2,
        p_base_path in varchar2,
        p_items_per_page in number default 25,
        p_status in varchar2 default 'PUBLISHED',
        p_comments in varchar2 default null
    );
    procedure define_template(
        p_module_name in varchar2,
        p_pattern in varchar2,
        p_priority in number default 0,
        p_etag_type in varchar2 default 'HASH',
        p_etag_query in varchar2 default null,
        p_comments in varchar2 default null
    );
    procedure define_handler(
        p_module_name in varchar2,
        p_pattern in varchar2,
        p_method in varchar2 default 'GET',
        p_source_type in varchar2 default 'json/collection',
        p_source in clob,
        p_items_per_page in number default null,
        p_mimes_allowed in varchar2 default null,
        p_comments in varchar2 default null
    );
    procedure delete_module(p_module_name in varchar2);
end ords;
/
create or replace package body ords as
    -- Like ORDS: none of these commits, a module defined again replaces the
    -- old one with all its routes, and a second template of the same pattern
    -- raises DUP_VAL_ON_INDEX.
    procedure delete_module(p_module_name in varchar2) is
    begin
        delete from user_ords_handlers h
         where h.template_id in (
                   select t.id
                     from user_ords_templates t
                     join user_ords_modules m on m.id = t.module_id
                    where m.name = p_module_name
               );
        delete from user_ords_templates t
         where t.module_id in (select m.id from user_ords_modules m where m.name = p_module_name);
        delete from user_ords_modules m where m.name = p_module_name;
    end delete_module;

    procedure define_module(
        p_module_name in varchar2,
        p_base_path in varchar2,
        p_items_per_page in number default 25,
        p_status in varchar2 default 'PUBLISHED',
        p_comments in varchar2 default null
    ) is
    begin
        delete_module(p_module_name);
        insert into user_ords_modules (id, name, uri_prefix, items_per_page, status, comments)
        values (cnic_stub_ids.nextval, p_module_name, p_base_path, p_items_per_page, p_status,
                p_comments);
    end define_module;

    procedure define_template(
        p_module_name in varchar2,
        p_pattern in varchar2,
        p_priority in number default 0,
        p_etag_type in varchar2 default 'HASH',
        p_etag_query in varchar2 default null,
        p_comments in varchar2 default null
    ) is
        l_module number;
    begin
        select m.id into l_module from user_ords_modules m where m.name = p_module_name;
        insert into user_ords_templates (id, module_id, uri_template)
        values (cnic_stub_ids.nextval, l_module, p_pattern);
    end define_template;

    procedure define_handler(
        p_module_name in varchar2,
        p_pattern in varchar2,
        p_method in varchar2 default 'GET',
        p_source_type in varchar2 default 'json/collection',
        p_source in clob,
        p_items_per_page in number default null,
        p_mimes_allowed in varchar2 default null,
        p_comments in varchar2 default null
    ) is
        l_template number;
    begin
        select t.id
          into l_template
          from user_ords_templates t
          join user_ords_modules m on m.id = t.module_id
         where m.name = p_module_name
           and t.uri_template = p_pattern;
        delete from user_ords_handlers h
         where h.template_id = l_template and h.method = p_method;
        insert into user_ords_handlers (id, template_id, method, source_type, items_per_page, source)
        values (cnic_stub_ids.nextval, l_template, p_method, p_source_type, p_items_per_page,
                p_source);
    end define_handler;
end ords;
/

-- The module that already exists in production, with two of its routes. The
-- CNIC change scripts must leave every row of it exactly as it is.
insert into user_ords_modules (id, name, uri_prefix, items_per_page, status, comments)
values (1, 'raw_attendance_capture', '/raw_attn_capture_event/', 0, 'PUBLISHED',
        'Stand-in for the existing module');
insert into user_ords_templates (id, module_id, uri_template) values (2, 1, 'raw-captures');
insert into user_ords_templates (id, module_id, uri_template) values (3, 1, 'raw-captures/check');
insert into user_ords_handlers (id, template_id, method, source_type, items_per_page, source)
values (4, 2, 'POST', 'plsql/block', 0, 'begin slic_zkt_truth_api.post_live_probe(:body_text); end;');
insert into user_ords_handlers (id, template_id, method, source_type, items_per_page, source)
values (5, 3, 'POST', 'plsql/block', 0, 'begin null; end;');
commit;
