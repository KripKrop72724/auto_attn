/*
  Read-only look before 20261204_cnic_change_api.sql. Every statement below is
  a SELECT on the data dictionary: nothing is created or changed and no
  attendance row is read.

  How to use, as SLIC_HRM, in APEX > SQL Workshop > SQL Commands: paste ONE
  statement at a time and Run. The comment above each statement says what
  the install script needs to see.
*/

-- 1. The objects the new package uses. Needed: SLIC_ZKT_RECOMPUTE_DAILY_FLAGS
--    PROCEDURE VALID, SLIC_ZKT_TRUTH_API PACKAGE and PACKAGE BODY VALID, and
--    a SLIC_ZKT_IDENTITY_REPAIR_API PACKAGE BODY row (any status).
select object_name, object_type, status, last_ddl_time
  from user_objects
 where object_name in (
         'SLIC_ZKT_RECOMPUTE_DAILY_FLAGS',
         'SLIC_ZKT_TRUTH_API',
         'SLIC_ZKT_IDENTITY_REPAIR_API'
       )
 order by object_name, object_type;

-- 2. The new names. Needed: no rows before the first install. After an
--    install: the package (2 rows), the table and its 3 indexes, all VALID.
select object_name, object_type, status, created
  from user_objects
 where object_name like 'SLIC_ZKT_CNIC_CHANGE%'
 order by object_name, object_type;

-- 3. The raw punch table. Needed: RAW_CAPTURE_ID NUMBER, EVENT_UID VARCHAR2,
--    DEVICE_SERIAL VARCHAR2, USER_ID VARCHAR2, EVENT_TIMESTAMP TIMESTAMP(6)
--    WITH TIME ZONE, ATTENDANCE_DATE DATE, DATASYNC NUMBER, SOURCE VARCHAR2
--    and CNIC NUMBER.
select column_id, column_name, data_type, data_length, nullable
  from user_tab_columns
 where table_name = 'HR_RAW_ATTN_CAPTURE_EVENTS'
 order by column_id;

-- 4. The HR columns the package only reads. Needed: HR_EMPLOYEE.EMPLOYEE_ID
--    and CNIC as NUMBER; HR_EMPLOYEE_ATTENDANCE.EMPLOYEE_ID as NUMBER and
--    ATTENDANCE_DATE, CHECK_IN_TIME, CHECK_OUT_TIME as DATE (7 rows).
select table_name, column_name, data_type
  from user_tab_columns
 where (table_name = 'HR_EMPLOYEE' and column_name in ('EMPLOYEE_ID', 'CNIC'))
    or (table_name = 'HR_EMPLOYEE_ATTENDANCE'
        and column_name in ('EMPLOYEE_ID', 'ATTENDANCE_DATE', 'CHECK_IN_TIME', 'CHECK_OUT_TIME'))
 order by table_name, column_name;

-- 5. The index the package reads through. Needed: one VALID, VISIBLE index
--    whose first two columns are CNIC, ATTENDANCE_DATE.
select i.index_name, i.status, i.visibility, c.column_position, c.column_name
  from user_indexes i
  join user_ind_columns c
    on c.index_name = i.index_name
 where i.table_name = 'HR_RAW_ATTN_CAPTURE_EVENTS'
 order by i.index_name, c.column_position;

-- 6. Triggers on the raw punch table. Expected: no rows.
select trigger_name, trigger_type, triggering_event, status
  from user_triggers
 where table_name = 'HR_RAW_ATTN_CAPTURE_EVENTS'
 order by trigger_name;

-- 7. The dashboard repair credential, without showing it. Needed: both
--    FOUND columns 1 and PLACEHOLDER_LEFT 0. The install script copies the
--    two values itself.
select count(case when regexp_like(text, 'c_add_api_username\s+constant', 'i') then 1 end)
         username_found,
       count(case when regexp_like(text, 'c_add_api_password_sha256\s+constant', 'i') then 1 end)
         password_digest_found,
       count(case when instr(upper(text), 'REPLACE' || '_WITH') > 0 then 1 end) placeholder_left
  from user_source
 where name = 'SLIC_ZKT_IDENTITY_REPAIR_API'
   and type = 'PACKAGE BODY'
   and line <= 12;

-- 8. REST modules. Needed: the existing module at /raw_attn_capture_event/
--    is listed, and before the first install no module is named
--    add_cnic_change or sits at /add_cnic_change/.
select name, uri_prefix, status
  from user_ords_modules
 order by name;

-- 9. After an install only: the three new routes and what each one calls.
select t.uri_template, h.method, dbms_lob.substr(h.source, 200, 1) source_start
  from user_ords_modules m
  join user_ords_templates t
    on t.module_id = m.id
  join user_ords_handlers h
    on h.template_id = t.id
 where m.name = 'add_cnic_change'
 order by t.uri_template, h.method;

-- 10. Rights to create the new objects. Needed: CREATE TABLE, CREATE
--     PROCEDURE and CREATE SEQUENCE (the log table numbers its own rows), or
--     the matching ANY right. A right held only through a role is not
--     listed here. If one is missing, the install stops at its log table
--     step with ORA-01031 and nothing is created.
select privilege
  from user_sys_privs
 where privilege in (
         'CREATE TABLE', 'CREATE ANY TABLE',
         'CREATE PROCEDURE', 'CREATE ANY PROCEDURE',
         'CREATE SEQUENCE', 'CREATE ANY SEQUENCE'
       )
 order by privilege;

-- 11. The short pause the package takes between two tries to lock rows.
--     Needed: one row (DBMS_SESSION.SLEEP exists from Oracle 18c on).
select object_name, procedure_name
  from all_procedures
 where owner = 'SYS'
   and object_name = 'DBMS_SESSION'
   and procedure_name = 'SLEEP';

-- 12. HR's sync job. Needed: one row. The new package holds back while
--     this job is running, so it must be a job of this schema under this
--     name; otherwise the install stops and nothing is created. A run should
--     last seconds (LAST_RUN_DURATION): while one is going on, a CNIC change
--     request answers 500 with oracle_sqlcode -20953 and the dashboard asks
--     again.
select job_name, enabled, state, repeat_interval, last_start_date, last_run_duration
  from user_scheduler_jobs
 where job_name = 'PR_SYNC_ATTN_FROM_RAW_JOB';

-- 13. Who runs these statements. Needed: both columns say SLIC_HRM. Package
--     ORDS defines REST routes for the user who runs it, so the install and
--     the rollback refuse to run for any other user.
select sys_context('userenv', 'current_user') runs_as,
       sys_context('userenv', 'current_schema') on_schema
  from dual;

-- 14. How HR's sync reads punches and marks them as synced (the lines of
--     its own source that name DATASYNC or lock rows). Nothing is needed
--     here. It shows whether that sync locks the punches it reads (FOR
--     UPDATE); if it does not, holding back while the job runs (query 12) is
--     what keeps a moved punch from being marked as synced by a run that
--     read it earlier.
select line, text
  from user_source
 where name = 'HR_ATTENDANCE_PKG'
   and type = 'PACKAGE BODY'
   and (upper(text) like '%DATASYNC%' or upper(text) like '%FOR UPD%'
        or upper(text) like '%SYNC_RAW_EVENTS%')
 order by line;

-- 15. After an install only: how many punches the log records, per change.
--     Needed before a rollback that should also remove the log: no rows.
select change_id, requested_by, count(*) punches_moved,
       min(changed_at) first_at, max(changed_at) last_at
  from slic_zkt_cnic_change_log
 group by change_id, requested_by
 order by min(changed_at);
