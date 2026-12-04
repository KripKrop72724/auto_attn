-- One disposable schema for the CNIC change proof (run_cnic_change_checks.py).
-- The runner fills in the schema name, the daily-flag procedure, the truth
-- API body and the synthetic credential. Tables mirror production SLIC_HRM:
-- the raw punch table with its production column list, keys, SOURCE check and
-- (CNIC, ATTENDANCE_DATE) index, the two HR tables the package only reads, and
-- a scheduler job with the name of the HR sync job.
begin
    execute immediate 'drop user __SCHEMA__ cascade';
exception when others then if sqlcode <> -1918 then raise; end if;
end;
/
create user __SCHEMA__ no authentication;
grant unlimited tablespace to __SCHEMA__;
-- For the stand-in sync job below, which one check starts from a trigger.
grant create job to __SCHEMA__;
alter session set current_schema = __SCHEMA__;

create table hr_raw_attn_capture_events (
    raw_capture_id number not null,
    event_uid varchar2(600) not null,
    zone_id varchar2(200) not null,
    device_id varchar2(400) not null,
    device_serial varchar2(400),
    user_id varchar2(200) not null,
    employee_name varchar2(800),
    event_timestamp timestamp(6) with time zone not null,
    clock_diff_seconds number,
    capture_type varchar2(120) not null,
    trust_status varchar2(240) not null,
    received_at timestamp(6) with time zone not null,
    attendance_date date not null,
    check_in varchar2(4) not null,
    check_out varchar2(4) not null,
    raw_punch varchar2(4) not null,
    datasync number,
    source varchar2(50),
    cnic number not null,
    latitude number,
    longitude number,
    address varchar2(1000),
    spid number,
    constraint pk_hr_raw_attn_capture_events primary key (raw_capture_id),
    constraint uk_hr_raw_attn_event_uid unique (event_uid),
    constraint ck_hr_raw_attn_source check (source in ('MOBILE', 'BIOMETRIC'))
);
create index hr_raw_attn_cnic_date_i on hr_raw_attn_capture_events (cnic, attendance_date);

create table hr_employee (
    employee_id number not null,
    cnic number,
    employee_name varchar2(200),
    constraint pk_hr_employee primary key (employee_id)
);
create table hr_employee_attendance (
    attendance_id number not null,
    employee_id number not null,
    attendance_date date not null,
    check_in_time date,
    check_out_time date,
    marked_by varchar2(30),
    constraint pk_hr_employee_attendance primary key (attendance_id)
);

-- A stand-in for the HR sync job: a job of this schema with the same name
-- that only sleeps. It is created disabled; the checks start and stop it.
-- __SYNC_JOB_START__
begin
    dbms_scheduler.create_job(
        job_name => '__SCHEMA__.PR_SYNC_ATTN_FROM_RAW_JOB',
        job_type => 'PLSQL_BLOCK',
        job_action => 'begin dbms_session.sleep(300); end;',
        enabled => false,
        auto_drop => false
    );
end;
/
-- __SYNC_JOB_END__

-- __TRUTH_API_SPEC_START__
create or replace package slic_zkt_truth_api authid definer as
    function parse_event_timestamp(p_value in varchar2) return timestamp with time zone;
    function attendance_timestamp_is_plausible(
        p_event_ts in timestamp with time zone
    ) return number;
    function attendance_date_for(p_event_ts in timestamp with time zone) return date;
    procedure post_live_probe(p_body in clob);
end slic_zkt_truth_api;
/
-- __TRUTH_API_SPEC_END__

-- __RECOMPUTE_PROCEDURE__

-- __TRUTH_API_BODY__

-- Only the two credential constants matter: the install script copies them
-- from the first lines of this package body.
create or replace package slic_zkt_identity_repair_api authid definer as
    procedure get_capabilities;
end slic_zkt_identity_repair_api;
/
-- __IDENTITY_REPAIR_BODY__

alter session set current_schema = sys;
