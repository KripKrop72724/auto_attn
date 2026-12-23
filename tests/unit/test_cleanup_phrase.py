"""The safety phrase of the stranded-alert clean-up: correct English for one, and the older words stay valid."""
from __future__ import annotations

import pytest

from test_add_backend import db as db
from test_device_health import admin_client
from test_device_health_cleanup import P02, apply, fleet as fleet, preview
from zk_add.device_health_cleanup import confirmation


def test_phrase_counts_one_and_many():
    assert confirmation(1, 1) == "RESOLVE 1 ALERT ON 1 DEVICE"
    assert confirmation(2, 1) == "RESOLVE 2 ALERTS ON 1 DEVICE"
    assert confirmation(0, 2) == "RESOLVE 0 ALERTS ON 2 DEVICES"


@pytest.mark.parametrize("phrase", ["RESOLVE 1 ALERT ON 1 DEVICE", "RESOLVE 1 ALERTS ON 1 DEVICES"])
def test_apply_takes_the_new_and_the_older_words_for_one_alert(db, fleet, phrase):
    client, headers = admin_client(db)
    plan = preview(client)
    response = apply(client, headers, plan, alert_ids=[fleet["worker"].id], fixes=[P02[0]], confirmation=phrase)
    assert response.status_code == 200, response.text
    assert response.json()["resolved_alert_ids"] == [fleet["worker"].id]


@pytest.mark.parametrize("phrase", ["RESOLVE 1 ALERT ON 1 DEVICES", "resolve 1 alert on 1 device",
                                    "RESOLVE 2 ALERTS ON 1 DEVICE"])
def test_apply_refuses_other_words(db, fleet, phrase):
    client, headers = admin_client(db)
    plan = preview(client)
    response = apply(client, headers, plan, alert_ids=[fleet["worker"].id], fixes=[], confirmation=phrase)
    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["code"] == "CONFIRMATION_MISMATCH"
