"""Identity Review and Historical backlog: honest names, and no form that ADD would refuse."""
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from test_add_backend import (
    CNIC, build_historical_identity_report, connector_fixture, create_historical_event_group_identity, db, event,  # noqa: F401
    ingest_attendance, make_writable, snapshot_user,
)
from zk_add.identity_conflicts import classify_identity_group
from zk_add.models import DeviceUser


@pytest.mark.parametrize("names,expected", [
    (("Luqman Dar", "Majid Awan"), "MIXED_NAMES_HIGH_RISK"),
    (("Bilal Ahmed", "Bilal Ahmad"), "POSSIBLE_NAME_VARIANT"),
    (("Bilal Ahmed", "BILAL  AHMED"), "EXACT_NAME_MATCH"),
    (("Bilal Ahmed", "Bilal Ahmad", "Majid Awan"), "MIXED_NAMES_HIGH_RISK"),
])
def test_clearly_different_names_are_not_called_a_variant(names, expected):
    assert classify_identity_group([SimpleNamespace(display_name=name) for name in names]) == expected


def held_group(db, connector, *, user_id, uid, name=None, digit="a"):  # noqa: F811
    ingest_attendance(db, connector=connector, events=[
        event(event_uid=digit * 64, user_id=user_id, uid=uid, raw_name=name)])
    db.commit()
    groups = build_historical_identity_report(db, zkt=connector.zkt_device)["unassigned_groups"]
    return next(row for row in groups if row["user_id"] == user_id)


def save(db, connector, group, *, name):  # noqa: F811
    return create_historical_event_group_identity(
        db, connector=connector, group_token=group["group_token"], source_user_id=group["user_id"],
        source_uid=group["uid"], source_cnic="9000012345678", directory_employee_id="5294",
        directory_service_number=group["user_id"], directory_employee_name=name, directory_zone_code="75",
        reason="Checked with the HR record.", idempotency_key="hr-form-0001", actor="test")


@pytest.mark.parametrize("user_id,uid,offered", [
    ("1007", "77", False),  # the user ID is on the machine today
    ("4900", "7", False),  # only the UID is
    ("4900", "77", True),
])
def test_hr_form_is_offered_only_where_it_can_be_saved(db, user_id, uid, offered):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    snapshot_user(db, connector, name="Ayesha")  # UID 7, user ID 1007, no CNIC
    group = held_group(db, connector, user_id=user_id, uid=uid, name="Former Employee")

    assert group["operator_actionable"] is offered
    assert (group["resolution_path"] == "HR_DIRECTORY_EVENT_GROUP") is offered
    if offered:
        assert save(db, connector, group, name="Former Employee")[1] == 1
    else:
        with pytest.raises(ValueError, match="claims this user ID or UID"):
            save(db, connector, group, name="Former Employee")


def test_a_person_without_a_cnic_still_offers_the_cnic_box(db):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    snapshot_user(db, connector, name="Ayesha")
    group = held_group(db, connector, user_id="1007", uid="7", name="Ayesha")
    assert (group["resolution_path"], group["operator_actionable"]) == ("ACTIVE_USER_ENRICHMENT", True)


def test_words_for_no_name_are_refused_as_a_name(db):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    group = held_group(db, connector, user_id="4900", uid="77")
    assert group["display_name"] == "Unknown historical user"
    for words in ("Unknown historical user", " UNKNOWN  Historical-User "):
        with pytest.raises(ValueError, match="Enter the employee name from the HR record"):
            save(db, connector, group, name=words)
    assert db.scalar(select(DeviceUser).where(DeviceUser.user_id == "4900")) is None
    assert save(db, connector, group, name="Adil Example")[1] == 1
