#!/usr/bin/env python3
"""Fail CI if a retired application or an ADD branding invariant regresses."""

from __future__ import annotations

import re
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
REQUIRED = {
    "apps/add_backend/zk_add/web.py",
    "apps/add_frontend/src/App.tsx",
    "firmware/zone_lite/main/zone_lite.c",
    "deploy/add/oracle/20260728_unify_raw_capture_auth.sql",
    ".github/workflows/add-ci.yml",
    ".github/workflows/add-deploy.yml",
    "docker-compose.add.yml",
}
FORBIDDEN_PREFIXES = (
    "apps/head_office/",
    "apps/hr_enrollment/",
    "apps/zone_agent/",
    "installer/",
    "packages/",
    "tools/zkt_",
)
FORBIDDEN_EXACT = {
    ".github/workflows/ci.yml",
    ".github/workflows/cd.yml",
    "railway.json",
    "railpack.json",
    "docs.md",
}
ALLOWED_UI_COLORS = {
    "#0094da",
    # State Life corporate navy/blue scale and accessible semantic states.
    # Dashboard design tokens: corporate blue, neutral surfaces/text, and
    # accessible success/warning/error states. Keep this list explicit so
    # unreviewed colors still fail the branding contract.
    "#005d8a", "#0071a7", "#067647", "#0b1220", "#0c111d",
    "#101828", "#111827", "#172033", "#17b26a", "#1d2939",
    "#1f2937", "#374151", "#475467", "#667085", "#7cc8ef",
    "#8b95a7", "#912018", "#98a2b3", "#a8dcf4", "#a9b2bf",
    "#abefc6", "#b3bcc8", "#b42318", "#b54708", "#c5ccd6",
    "#d0d5dd", "#d1d5db", "#d8effb", "#e4e7ec", "#e5e7eb",
    "#ecfdf3", "#eef8fd", "#f04438", "#f1f3f5", "#f4f6f8",
    "#f6f7f9", "#f79009", "#f97066", "#f9fafb", "#fdb022",
    "#fecdca", "#fedf89", "#fef3f2", "#fffaeb",
    "#066da3", "#071a2b", "#079bdc", "#087cb7", "#0b2238", "#0c5279",
    "#0c704d", "#12202d", "#12324f", "#164c70", "#526475", "#536675",
    "#55c6f2", "#62cff7", "#65cef5", "#7894a6", "#8bcdb4", "#8ca0ad",
    "#8da0ad", "#8ea8ba", "#962e38", "#96cfba", "#9a6500", "#9babb5",
    "#9bcbdf", "#9fb3c2", "#b43b44", "#b8c5ce", "#bfd2df", "#c9d7e1",
    "#d79a23", "#d9e9f4", "#dce4e9", "#dce9f0", "#dff3fc", "#e0a2a8",
    "#e1a2a7", "#e5bd69", "#e7f6f0", "#eaf0f3", "#eef3f6", "#f1faff",
    "#f2f5f7", "#f3f6f8", "#f5f8fa", "#f7fbfd", "#f8fafb", "#f8fbfc",
    "#fbfcfd", "#ffd987", "#fff0f1", "#fff4d6",
    # Division tags (owner decision D-11): Life indigo, Health violet.
    "#3538cd", "#eef4ff", "#c7d7fe", "#6927da", "#f5f3ff", "#ddd6fe",
    # Tokens named in PR-9: --mask-opaque (fade masks, never painted) and
    # --status-offline-row (the public status page's existing offline row).
    "#000000", "#fffbfa",
    "#111111",
    "#171717",
    "#1c1c1c",
    "#292929",
    "#333333",
    "#3d3d3d",
    "#424242",
    "#444444",
    "#525252",
    "#616161",
    "#737373",
    "#777777",
    "#a3a3a3",
    "#d6d6d6",
    "#e5e5e5",
    "#e8e8e8",
    "#eeeeee",
    "#f5f5f5",
    "#fafafa",
    "#ffffff",
}


def tracked_files() -> set[str]:
    output = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
        cwd=ROOT,
        text=True,
    )
    # Deleted-but-not-yet-staged files can appear during local development.
    return {name for name in output.splitlines() if (ROOT / name).is_file()}


def main() -> int:
    files = tracked_files()
    problems: list[str] = []

    missing = sorted(REQUIRED - files)
    if missing:
        problems.append(f"required files are missing: {', '.join(missing)}")

    retired = sorted(
        name
        for name in files
        if name in FORBIDDEN_EXACT or any(name.startswith(prefix) for prefix in FORBIDDEN_PREFIXES)
    )
    if retired:
        problems.append("retired product files returned:\n  " + "\n  ".join(retired))

    app_products = {
        name.split("/", 2)[1]
        for name in files
        if name.startswith("apps/") and len(name.split("/", 2)) >= 3
    }
    expected_apps = {
        "add_backend",
        "add_frontend",
        # The main screens, served at / (docs/add-ui-paths.md); add_frontend is
        # the new screens, a preview at /new/.
        "add_frontend_classic",
        "add_provisioner",
        "esp_installer",
        "provisioning_companion",
    }
    unexpected_apps = sorted(app_products - expected_apps)
    if unexpected_apps:
        problems.append(f"unexpected applications: {', '.join(unexpected_apps)}")

    firmware_products = {
        name.split("/", 2)[1]
        for name in files
        if name.startswith("firmware/") and len(name.split("/", 2)) >= 3
    }
    if firmware_products != {"zone_lite"}:
        problems.append(f"firmware products must be exactly zone_lite, got {sorted(firmware_products)}")

    workflow_files = {name for name in files if name.startswith(".github/workflows/")}
    expected_workflows = {
        ".github/workflows/add-ci.yml",
        ".github/workflows/add-deploy.yml",
        ".github/workflows/add-repair-diagnostics.yml",
        ".github/workflows/esp-installer-release.yml",
        ".github/workflows/firmware-canary-promote.yml",
        ".github/workflows/firmware-hil-candidate.yml",
        ".github/workflows/firmware-extend-2-6-0-hil.yml",
        ".github/workflows/firmware-extend-journal-hil.yml",
        ".github/workflows/firmware-fleet-promote.yml",
        ".github/workflows/firmware-hil.yml",
        ".github/workflows/firmware-key-bootstrap.yml",
        ".github/workflows/firmware-nationwide-rollout.yml",
        ".github/workflows/firmware-quetta-diagnostic.yml",
        ".github/workflows/firmware-release.yml",
        ".github/workflows/factory-firmware-hil-candidate.yml",
        ".github/workflows/factory-firmware-promote.yml",
        ".github/workflows/factory-provenance-audit.yml",
        ".github/workflows/provisioning-companion-release.yml",
        ".github/workflows/server-guard.yml",
        ".github/workflows/zone-lite-device-provisioning.yml",
    }
    if workflow_files != expected_workflows:
        problems.append(f"workflow set is not consolidated: {sorted(workflow_files)}")

    ui_sources = [
        ROOT / "apps/add_frontend/src/styles.css",
        ROOT / "apps/add_frontend/index.html",
        *sorted((ROOT / "apps/add_frontend/src/ui").glob("*.css")),
    ]
    found_colors: set[str] = set()
    for source in ui_sources:
        found_colors.update(
            item.lower() for item in re.findall(r"#[0-9a-fA-F]{6}(?![0-9a-fA-F])", source.read_text())
        )
    unexpected_colors = sorted(found_colors - ALLOWED_UI_COLORS)
    if unexpected_colors:
        problems.append(f"UI contains colors outside State Life blue/white/neutrals: {unexpected_colors}")
    if "#0094da" not in found_colors or "#ffffff" not in found_colors:
        problems.append("UI must use State Life blue #0094DA and white")

    # Colour contract (PR-9, verify.md G9): colours are tokens defined once in
    # styles.css; every other stylesheet and component uses var(--...) only.
    frontend_src = ROOT / "apps/add_frontend/src"
    literal_color = re.compile(r"(?<![\w&])#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z_-])|\b(?:rgba?|hsla?)\(")
    color_offenders = []
    for source in sorted([*frontend_src.rglob("*.css"), *frontend_src.rglob("*.tsx")]):
        if source.name == "styles.css" or ".test." in source.name:
            continue
        for number, line in enumerate(source.read_text().splitlines(), start=1):
            code = line.split("//", 1)[0] if source.suffix == ".tsx" else line
            if literal_color.search(code):
                color_offenders.append(f"{source.relative_to(ROOT)}:{number}")
    if color_offenders:
        problems.append(f"UI colours must be styles.css tokens (var(--...)): {color_offenders[:20]}")

    frontend = (ROOT / "apps/add_frontend/src/App.tsx").read_text().lower()
    backend = (ROOT / "apps/add_backend/zk_add/web.py").read_text().lower()
    if "register connector" in frontend or "/connectors/register" in backend:
        problems.append("manual connector registration must not exist")

    oracle_truth_api = (ROOT / "deploy/add/oracle/slic_zkt_truth_api.sql").read_text()
    if re.search(r"\bc_api_password\s+constant\b", oracle_truth_api, re.IGNORECASE):
        problems.append("Oracle truth API must never embed a plaintext password constant")
    if "c_api_password_sha256" not in oracle_truth_api:
        problems.append("Oracle truth API must verify the password through a SHA-256 digest")
    if "or v_api_version <> 2" not in oracle_truth_api:
        problems.append("Oracle authoritative truth must require reconcile API v2")
    for attestation in (
        "v_terminal_event_count <> v_received",
        "v_identity_mapped_count <> v_received",
        "v_identity_map_complete <> 'true'",
    ):
        if attestation not in oracle_truth_api:
            problems.append(
                f"Oracle authoritative truth is missing completeness guard: {attestation}"
            )

    # Both screen sets show the logo from their own files: the main screens at
    # /, the new screens under /new/ (docs/add-ui-paths.md).
    for app in ("add_frontend", "add_frontend_classic"):
        logo = ROOT / "apps" / app / "public/state-life-logo.png"
        if not logo.is_file() or logo.stat().st_size < 1_000:
            problems.append(f"the State Life production logo asset is missing or invalid in apps/{app}")

    if problems:
        print("Repository contract check failed:")
        for problem in problems:
            print(f"- {problem}")
        return 1
    print("Repository contract valid: ADD + Zone Lite only; branding invariants satisfied.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
