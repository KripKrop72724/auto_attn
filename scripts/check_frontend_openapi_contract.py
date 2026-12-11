"""Fail CI when safety-critical frontend contracts drift from FastAPI OpenAPI."""

from zk_add.web import app


def request_schema(spec: dict, path: str, method: str) -> dict:
    schema = spec["paths"][path][method]["requestBody"]["content"]["application/json"]["schema"]
    # An optional body is anyOf [model, null].
    schema = next((item for item in schema.get("anyOf", [schema]) if "$ref" in item), schema)
    reference = schema["$ref"].rsplit("/", 1)[-1]
    return spec["components"]["schemas"][reference]


def request_properties(spec: dict, path: str, method: str) -> set[str]:
    return set(request_schema(spec, path, method).get("properties", {}))


def request_required(spec: dict, path: str, method: str) -> set[str]:
    return set(request_schema(spec, path, method).get("required", []))


def main() -> None:
    spec = app.openapi()
    paths = spec["paths"]
    assert "get" in paths["/api/v1/alerts"]
    alert_parameters = {row["name"]: row for row in paths["/api/v1/alerts"]["get"]["parameters"]}
    assert {"state", "severity", "connector_id", "zone_id", "queue", "limit", "cursor"}.issubset(alert_parameters)
    assert alert_parameters["cursor"]["schema"].get("type") in {"string", None}
    assert "post" in paths["/api/v1/firmware/campaigns/preflight"]
    assert {"release_id", "zone_id"}.issubset(
        request_properties(spec, "/api/v1/firmware/campaigns/preflight", "post")
    )
    # Firmware updates are one click: no reason, typed version or password is
    # required (an older open tab may still send them and they are ignored).
    one_click_fields = {"reason", "typed_confirmation", "password"}
    assert {"release_id", "zone_id", "scope_token", "idempotency_key"}.issubset(
        request_required(spec, "/api/v1/firmware/campaigns", "post")
    )
    assert {"override_stability_warnings", "stability_warnings_digest"}.issubset(
        request_properties(spec, "/api/v1/firmware/campaigns", "post")
    )
    assert not one_click_fields & request_required(spec, "/api/v1/firmware/campaigns", "post")
    assert {"release_id", "zone_ids", "idempotency_key"} == request_required(
        spec, "/api/v1/firmware/campaigns/bulk", "post"
    )
    bulk_zones = request_schema(spec, "/api/v1/firmware/campaigns/bulk", "post")["properties"]["zone_ids"]
    assert (bulk_zones.get("minItems"), bulk_zones.get("maxItems")) == (1, 30)
    assert {"deployment_id", "override_stability_warnings", "stability_warnings_digest",
            "resume_pending_deployments"}.issubset(
        request_properties(spec, "/api/v1/firmware/campaigns/{campaign_id}/retry-target", "post")
    )
    assert request_required(spec, "/api/v1/firmware/campaigns/{campaign_id}/retry-target", "post") == {
        "deployment_id"}
    assert not request_required(spec, "/api/v1/firmware/campaigns/{campaign_id}/{action}", "post")
    for path in ("/api/v1/firmware/campaigns/{campaign_id}/archive", "/api/v1/firmware/campaigns/archive-cancelled",
                 "/api/v1/firmware/campaigns/clear-history"):
        assert "post" in paths[path] and "requestBody" not in paths[path]["post"]
    campaign_list = {row["name"] for row in paths["/api/v1/firmware/campaigns"]["get"]["parameters"]}
    assert {"view", "status", "cursor", "limit", "include_archived"}.issubset(campaign_list)
    # The release page hides superseded releases on request only; scripts that
    # read the list without a scope still get every release.
    release_list = {row["name"]: row for row in paths["/api/v1/firmware/releases"]["get"]["parameters"]}
    assert {"q", "state", "cursor", "limit", "scope"}.issubset(release_list)
    assert not release_list["scope"].get("required")
    assert release_list["scope"]["schema"].get("default") == "all"
    # Release revocation keeps its audited reason and step-up password.
    assert {"reason", "password"}.issubset(
        request_required(spec, "/api/v1/firmware/releases/{release_id}/revoke", "post")
    )
    retry_review = {row["name"] for row in paths["/api/v1/firmware/campaigns/{campaign_id}/retry-target"]["get"]
                    ["parameters"]}
    assert {"campaign_id", "deployment_id"}.issubset(retry_review)
    assert {"reason", "typed_confirmation"}.issubset(
        request_properties(spec, "/api/v2/devices/{connector_id}/users/{user_key}", "patch")
    )
    assert {"user_keys"}.issubset(
        request_properties(
            spec,
            "/api/v2/devices/{connector_id}/users/validate-selection",
            "post",
        )
    )
    assert {"reason", "password", "idempotency_key"}.issubset(
        request_properties(spec, "/api/v1/alerts/{alert_id}/resolve", "post")
    )
    assert {"expected_code", "reason", "password", "idempotency_key"}.issubset(
        request_properties(spec, "/api/v1/devices/{connector_id}/clear-error", "post")
    )
    assert {"zone_id", "reason", "typed_confirmation", "password", "idempotency_key"}.issubset(
        request_properties(spec, "/api/v2/attendance-identity-backlog/releases", "post")
    )
    assert {"password"}.issubset(
        request_properties(
            spec, "/api/v2/attendance-identity-backlog/releases/{job_id}/stop", "post"
        )
    )
    assert "get" in paths["/api/v2/attendance-identity-backlog/preview"]
    # The send dialog's explicit CNIC choices and "send now" confirmations.
    assert {"event_ids", "reason", "password", "idempotency_key", "cnic_choices", "send_now_event_ids"}.issubset(
        request_properties(spec, "/api/v2/attendance-direct-ords", "post")
    )
    assert {"event_ids"}.issubset(request_properties(spec, "/api/v2/attendance-direct-ords/preview", "post"))
    # One click: the unknown-identity release takes no reason or password.
    assert request_properties(spec, "/api/v2/attendance-direct-ords/quick-release", "post") == {
        "event_ids", "idempotency_key",
    }
    assert "get" in paths["/api/v2/attendance-direct-ords/unknown-synced"]
    assert "unknown_synced_cnic" in {row["name"] for row in paths["/api/v1/attendance"]["get"]["parameters"]}
    # Each CNIC choice is bound to the evidence the dialog showed, and a
    # punch-time CNIC another active user holds needs its own confirmation.
    choice = spec["components"]["schemas"]["DirectOrdsCnicChoice"]
    assert {"event_id", "choice", "evidence_digest", "held_by_other_confirmed"}.issubset(choice["properties"])
    assert {"event_id", "choice", "evidence_digest"}.issubset(choice["required"])
    assert "get" in paths["/api/v1/device-health/shadow"]
    assert {"connector_ids"}.issubset(request_properties(spec, "/api/v1/device-health/cleanup/preview", "post"))
    assert {"connector_ids", "digest", "expires_at", "signature", "alert_ids", "error_fix_connector_ids", "reason",
            "typed_confirmation", "password", "idempotency_key"}.issubset(
        request_properties(spec, "/api/v1/device-health/cleanup/apply", "post")
    )
    assert "get" in paths["/api/v1/checkin-notifications"]
    assert {"mode", "punch_policy", "pilot_zone_ids", "add_pilot_cnics", "remove_pilot_cnic_ids",
            "expected_revision", "reason", "password"}.issubset(
        request_properties(spec, "/api/v1/checkin-notifications/settings", "put")
    )
    assert {"reason", "password"}.issubset(
        request_properties(spec, "/api/v1/attendance/{event_id}/checkin-notification/retry", "post")
    )
    attendance_parameters = {row["name"] for row in paths["/api/v1/attendance"]["get"]["parameters"]}
    assert "notify_status" in attendance_parameters
    # The attendance list keeps every filter the older screens send and takes
    # the ones the classic page was rebuilt on. Its count and its "select all"
    # IDs take exactly the same filters, so the three can never disagree.
    attendance_filters = {
        "device_id", "q", "cnic", "punch", "source", "clock_quality", "forced", "ords_status", "notify_status",
        "cnic_present", "unknown_synced_cnic", "from_time", "to_time", "division", "delivery_group",
        "source_group", "to_exclusive",
        "person", "identity", "manual", "auto_release_skip", "auto_release_review",
    }
    assert attendance_parameters == attendance_filters | {"cursor", "after", "limit", "notify_summary"}
    list_schemas = {row["name"]: row["schema"] for row in paths["/api/v1/attendance"]["get"]["parameters"]}
    for repeated in ("device_id", "punch", "source", "clock_quality", "ords_status", "notify_status",
                     "delivery_group", "person", "identity", "auto_release_skip"):
        assert list_schemas[repeated].get("type") == "array", repeated
    for path in ("/api/v1/attendance/count", "/api/v1/attendance/ids"):
        assert {row["name"] for row in paths[path]["get"]["parameters"]} == attendance_filters, path
    # Search suggestions take the typed text in the body: it may be a CNIC.
    assert request_properties(spec, "/api/v1/attendance/suggest", "post") == {"q"}
    assert set(paths["/api/v1/attendance/suggest"]) == {"post"}
    # Reconcile is one click: the dashboard sends no reason, confirmation or password.
    start = request_schema(spec, "/api/v1/devices/{connector_id}/reconciliations/full-history", "post")
    assert {"scope", "idempotency_key"}.issubset(start["properties"])
    assert set(start.get("required", [])) == {"idempotency_key"}
    control = request_schema(spec, "/api/v1/reconciliations/{job_id}/{action}", "post")
    assert {"idempotency_key", "expected_state"}.issubset(control["properties"])
    assert set(control.get("required", [])) == {"idempotency_key"}
    bulk = request_schema(spec, "/api/v1/reconciliations/bulk", "post")
    assert {"connector_ids", "scope", "idempotency_key"}.issubset(bulk["properties"])
    assert set(bulk.get("required", [])) == {"connector_ids", "idempotency_key"}
    for path in ("/api/v1/reconciliations/{job_id}/archive", "/api/v1/reconciliations/{job_id}/cancel-and-archive",
                 "/api/v1/reconciliations/clear-history"):
        optional = request_schema(spec, path, "post")
        assert "idempotency_key" in optional["properties"] and not optional.get("required")
    reconciliation_parameters = {row["name"] for row in paths["/api/v1/reconciliations"]["get"]["parameters"]}
    assert {"include_archived", "cursor", "limit", "status_group", "zone_id", "q"}.issubset(reconciliation_parameters)
    # The Prepare page's installer download card reads the newest app and links
    # to its files; both are plain GETs with no query or body.
    assert "get" in paths["/api/v1/installer/apps"]
    assert "parameters" not in paths["/api/v1/installer/apps"]["get"]
    download = paths["/api/v1/installer/apps/{version}/{filename}"]["get"]
    assert {row["name"] for row in download["parameters"] if row["in"] == "path"} == {"version", "filename"}
    assert "requestBody" not in download
    # Remove from ADD: the typed device name and a reason guard it, no password
    # (owner, Oct 2026); restore is one click. The removed list is its own path,
    # because /api/v1/devices/removed would be read as a connector id.
    remove = "/api/v1/devices/{connector_id}/remove"
    assert request_required(spec, remove, "post") == {"typed_confirmation", "reason", "idempotency_key"}
    assert "password" not in request_properties(spec, remove, "post")
    restore = "/api/v1/devices/{connector_id}/restore"
    assert request_required(spec, restore, "post") == {"idempotency_key"}
    assert not {"password", "typed_confirmation"} & request_properties(spec, restore, "post")
    assert "get" in paths["/api/v1/devices/{connector_id}/removal-preview"]
    assert "get" in paths["/api/v1/removed-devices"]
    device_list = {row["name"] for row in paths["/api/v1/devices"]["get"]["parameters"]}
    assert "include_removed" in device_list
    # -DUP backups: link, unlink and promote are one click (no password or reason).
    redundancy = request_schema(spec, "/api/v1/devices/{connector_id}/redundancy", "post")
    assert {"action", "primary_connector_id", "idempotency_key"} == set(redundancy["properties"])
    assert set(redundancy.get("required", [])) == {"action", "idempotency_key"}
    assert set(redundancy["properties"]["action"]["enum"]) == {"LINK", "UNLINK", "PROMOTE"}
    print("Frontend OpenAPI safety contracts are synchronized.")


if __name__ == "__main__":
    main()
