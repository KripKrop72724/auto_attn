"""The two search boxes of the Users page: a name, a CNIC, a backup machine, and where else a person is."""
import pytest

from test_add_backend import CNIC, db  # noqa: F401
from test_device_health import admin_client
from test_people_api import OTHER_CNIC, _people
from test_redundancy_consumers import _device, _link
from zk_add.schemas import UserSnapshotRow


@pytest.fixture()
def places(db):  # noqa: F811
    main = _device(db, "ZONE-MULTAN-01", 1)
    backup = _device(db, "ZONE-MULTAN-01-DUP", 2)
    other = _device(db, "ZONE-QUETTA-01", 3)
    _link(db, main, backup)
    for connector in (main, backup):
        _people(db, connector, [UserSnapshotRow(uid="1", user_id="1001", name=f"Zara-{CNIC}")])
    _people(db, other, [UserSnapshotRow(uid="1", user_id="7", name=f"Adil-{OTHER_CNIC}")])
    return main, backup, other


def test_cnic_search_of_one_machine(db, places):  # noqa: F811
    main, backup, other = places
    client, headers = admin_client(db)
    names = {connector.connector_id: connector.display_name for connector in places}

    def ask(cnic, connector=None):
        body = {"q": cnic} | ({"connector_id": connector.connector_id} if connector else {})
        response = client.post("/api/v2/people/search", json=body, headers=headers)
        assert response.status_code == 200, response.text
        answer = response.json()
        return [[(names[row["connector_id"]], row["user_id"]) for row in answer[key]] for key in ("rows", "elsewhere")]

    # No machine named: as before.
    assert ask(CNIC) == [[("ZONE-MULTAN-01", "1001")], []]
    # The main machine, and its backup too: found there, nothing else said.
    assert ask(CNIC, main) == [[("ZONE-MULTAN-01", "1001")], []]
    assert ask(CNIC, backup) == [[("ZONE-MULTAN-01-DUP", "1001")], []]
    # Another machine: nobody here; the place is named once, without the backup copy.
    assert ask(CNIC, other) == [[], [("ZONE-MULTAN-01", "1001")]]
    assert ask(OTHER_CNIC, main) == [[], [("ZONE-QUETTA-01", "7")]]
    assert ask("9" * 13, main) == [[], []]


def test_thirteen_digits_also_find_a_user_id_of_the_open_machine(db):  # noqa: F811
    machine = _device(db, "ZONE-MULTAN-01", 1)
    _people(db, machine, [UserSnapshotRow(uid="1", user_id="9000012345678", name="Zara Khan")])
    client, headers = admin_client(db)

    def found(body):
        rows = client.post("/api/v2/people/search", json=body, headers=headers).json()["rows"]
        return [row["user_id"] for row in rows]

    assert found({"q": "90000-1234567-8", "connector_id": machine.connector_id}) == ["9000012345678"]
    assert found({"q": "90000-1234567-8"}) == []


@pytest.mark.parametrize("typed,ids", [
    ("Zara  Khan", ["1"]), ("khan zara", ["1"]), ("  Zara ", ["1", "2"]), ("Zara Nobody", []),
    ("%", []), ("_", []), ("1002", ["2"]), ("   ", ["1", "2", "3"]),
])
def test_name_search_takes_every_word(db, typed, ids):  # noqa: F811
    machine = _device(db, "ZONE-MULTAN-01", 1)
    _people(db, machine, [
        UserSnapshotRow(uid="1", user_id="1001", name="Zara  Khan"),
        UserSnapshotRow(uid="2", user_id="1002", name="Zara Ali"),
        UserSnapshotRow(uid="3", user_id="1003", name="Omar Khan"),
    ])
    client, headers = admin_client(db)
    answer = client.get(f"/api/v2/devices/{machine.connector_id}/users", params={"q": typed}, headers=headers)
    assert answer.status_code == 200, answer.text
    assert [row["uid"] for row in answer.json()["rows"]] == ids
