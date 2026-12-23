"""/status has its own name and phone-app file, opens with capital letters too, and says that it loads."""
import json
import re

from test_ui_paths_contract import MAIN, ROOT, _location, _nginx


def test_the_public_page_gets_its_own_name_and_phone_app_file():
    page = (MAIN / "index.html").read_text(encoding="utf-8")
    for header in ("location = /status {", "location = /status/ {"):
        block = _location(_nginx(), header)
        assert "sub_filter_once off;" in block  # "State Life ADD" stands in the page twice
        # Every replaced text still stands in the start page (built for /new/).
        replaced = re.findall(r"sub_filter '([^']+)' '[^']+';", block)
        assert len(replaced) == 4 and all(text.replace("/new/", "/") in page for text in replaced)
        assert "sub_filter '/new/site.webmanifest' '/new/status.webmanifest';" in block
    # Only the public page is renamed, never the staff preview.
    assert "sub_filter" not in _location(_nginx(), "location /new/ {")


def test_an_icon_saved_from_the_public_page_opens_the_public_page():
    manifest = json.loads((MAIN / "public/status.webmanifest").read_text(encoding="utf-8"))
    assert manifest["start_url"] == manifest["scope"] == "/status"
    assert manifest["short_name"] == "Device Status"
    assert manifest["icons"] and all(not icon["src"].startswith("/") for icon in manifest["icons"])
    assert all((MAIN / "public" / icon["src"]).is_file() for icon in manifest["icons"])


def test_the_address_with_capital_letters_opens_the_public_page():
    for header in ("location = /Status {", "location = /STATUS {"):
        block = _location(_nginx(), header)
        assert "absolute_redirect off;" in block and "return 302 /status;" in block


def test_ci_asks_the_real_web_server_for_all_of_it():
    workflow = (ROOT / ".github/workflows/add-ci.yml").read_text(encoding="utf-8")
    for check in ("grep -q 'Attendance Device Status'", "grep -q 'href=\"/new/status.webmanifest\"'",
                  '--head "$base/Status"', '--head "$base/STATUS"'):
        assert check in workflow, check


def test_the_page_says_loading_before_its_code_has_arrived():
    page = (MAIN / "index.html").read_text(encoding="utf-8")
    assert '<div id="root"><main class="boot-screen"><p>Loading…</p></main></div>' in page
    start = (MAIN / "src/main.tsx").read_text(encoding="utf-8")
    assert '<Suspense fallback={<main className="boot-screen"><p role="status">Loading…</p></main>}><PublicStatus />' in start


def test_the_dot_and_the_word_stand_beside_the_name_in_every_row():
    styles = (MAIN / "src/features/PublicStatus.css").read_text(encoding="utf-8")
    for selector, line in ((".ps-device", "align-items: start;"), (".ps-dot", "margin-top: 16px;"),
                           (".ps-pill", "margin-top: 8px;")):
        assert line in re.search(rf"^{re.escape(selector)} {{[^}}]*}}", styles, re.MULTILINE).group(0), selector
