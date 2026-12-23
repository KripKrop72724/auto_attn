"""The page server packs text answers, but never the live link or the big downloads."""
from test_ui_paths_contract import _location, _nginx


def test_text_answers_are_packed_before_sending():
    nginx = _nginx()
    server = nginx[:nginx.index("location ")]
    for line in ("gzip on;", "gzip_comp_level 5;", "gzip_min_length 1024;", "gzip_proxied any;", "gzip_vary on;"):
        assert line in server, line
    types = next(line for line in server.splitlines() if "gzip_types" in line).split()
    assert {"application/json", "application/javascript", "text/css"} <= {item.strip(";") for item in types}
    for never in ("event-stream", "octet-stream", "text/html", "*"):
        assert not any(never in item for item in types), never


def test_the_live_link_and_the_downloads_stay_unpacked():
    nginx = _nginx()
    for header in (
        "location /events/ {", "location = /api/public/v1/status/ws {", "location /api/v1/installer/apps {",
    ):
        assert "gzip off;" in _location(nginx, header), header
    assert nginx.count("gzip off;") == 3
