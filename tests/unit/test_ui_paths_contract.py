"""Where each set of screens is served (docs/add-ui-paths.md).

- /        the main screens (apps/add_frontend_classic)
- /new/    the new screens, a preview (apps/add_frontend)
- /status  the public status page, from the new screens' code
- /classic/*            302 to the same path at /
- /home, /devices, ...  302 to the same path under /new/
"""
import json
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
CLASSIC = ROOT / "apps/add_frontend_classic"
MAIN = ROOT / "apps/add_frontend"
NEW_APP_PATHS = "home|devices|people|problems|recover|updates|setup|settings"


def _nginx() -> str:
    return (MAIN / "nginx.conf").read_text(encoding="utf-8")


def _location(nginx: str, header: str) -> str:
    """The block that starts with `header`, up to its own closing brace."""
    start = nginx.index(header)
    depth = 0
    for index in range(start, len(nginx)):
        if nginx[index] == "{":
            depth += 1
        elif nginx[index] == "}":
            depth -= 1
            if depth == 0:
                return nginx[start:index + 1]
    raise AssertionError(f"unclosed block {header}")


def _locations(nginx: str) -> list[str]:
    return re.findall(r"^\s*location\s+([^{]+?)\s*\{", nginx, re.MULTILINE)


# nginx ---------------------------------------------------------------------


def test_nginx_serves_the_main_screens_at_the_root():
    nginx = _nginx()
    root = _location(nginx, "location / {")
    assert "try_files $uri $uri/ /index.html;" in root
    assert "include /etc/nginx/security-headers.conf;" in root
    assert 'add_header Cache-Control "no-store";' in root
    assets = _location(nginx, "location /assets/ {")
    assert "include /etc/nginx/security-headers.conf;" in assets
    assert 'add_header Cache-Control "public, immutable";' in assets
    assert "try_files $uri =404;" in assets


def test_nginx_serves_the_new_screens_under_new():
    nginx = _nginx()
    pages = _location(nginx, "location /new/ {")
    assert "try_files $uri /new/index.html;" in pages
    assert "include /etc/nginx/security-headers.conf;" in pages
    assert 'add_header Cache-Control "no-store";' in pages
    assets = _location(nginx, "location /new/assets/ {")
    assert "expires 1y;" in assets
    assert "include /etc/nginx/security-headers.conf;" in assets
    assert 'add_header Cache-Control "public, immutable";' in assets
    assert "try_files $uri =404;" in assets
    bare = _location(nginx, "location = /new {")
    # A relative redirect keeps the public port (8095) that nginx itself cannot see.
    assert "absolute_redirect off;" in bare
    assert "return 302 /new/$is_args$args;" in bare


def test_nginx_serves_the_public_status_page_from_the_new_screens():
    nginx = _nginx()
    # Exact locations win before every regex and prefix location.
    for header in ("location = /status {", "location = /status/ {"):
        block = _location(nginx, header)
        assert "try_files /new/index.html =404;" in block
        assert "include /etc/nginx/security-headers.conf;" in block
        assert 'add_header Cache-Control "no-store";' in block


def test_nginx_sends_old_classic_bookmarks_to_the_same_page_at_the_root():
    nginx = _nginx()
    bare = _location(nginx, "location = /classic {")
    assert "absolute_redirect off;" in bare
    assert "return 302 /$is_args$args;" in bare
    deep = _location(nginx, "location ~ ^/classic/ {")
    assert "absolute_redirect off;" in deep
    # The raw request (query included), never a path that starts with // or a
    # backslash, so the redirect cannot leave the site.
    assert 'if ($request_uri ~ "^/classic(/(?:[^/\\x5c][^\\x5c]*)?)$") {' in deep
    assert "return 302 $1;" in deep
    assert deep.rstrip("}").rstrip().endswith("return 302 /;")


def test_nginx_sends_new_screen_bookmarks_from_the_root_to_new():
    nginx = _nginx()
    block = _location(nginx, f"location ~ ^/({NEW_APP_PATHS})(/|$) {{")
    assert "absolute_redirect off;" in block
    assert "return 302 /new$request_uri;" in block


def test_nginx_regexes_are_anchored_and_never_catch_shared_paths():
    regexes = [header for header in _locations(_nginx()) if header.startswith("~")]
    assert sorted(regexes) == sorted([f"~ ^/({NEW_APP_PATHS})(/|$)", "~ ^/classic/"])
    for header in regexes:
        pattern = re.compile(header.split(None, 1)[1])
        for path in ("/", "/api/v1/devices", "/api/v1/installer/apps", "/events/v1/stream",
                      "/health/ui", "/assets/index-a.js", "/new/", "/new/home", "/status",
                      "/fleet", "/attendance", "/users/x", "/homes"):
            assert not pattern.search(path), (header, path)


def test_nginx_shared_blocks_are_unchanged():
    nginx = _nginx()
    assert "proxy_pass http://add-api:8096;" in _location(nginx, "location /api/ {")
    installer = _location(nginx, "location /api/v1/installer/apps {")
    assert "proxy_buffering off;" in installer
    ws = _location(nginx, "location = /api/public/v1/status/ws {")
    assert 'proxy_set_header Connection "upgrade";' in ws
    events = _location(nginx, "location /events/ {")
    assert "proxy_buffering off;" in events
    assert "return 200" in _location(nginx, "location = /health/ui {")
    assert "proxy_pass http://add-api:8096;" in _location(nginx, "location /health/ {")


def test_the_security_policy_still_allows_only_same_origin_scripts():
    headers = (MAIN / "security-headers.conf").read_text(encoding="utf-8")
    assert "script-src 'self'" in headers
    assert "style-src 'self'" in headers
    for app in (MAIN, CLASSIC):
        html = (app / "index.html").read_text(encoding="utf-8")
        assert "<script>" not in html and "<style" not in html and "style=" not in html


# Web image -----------------------------------------------------------------


def test_the_web_image_puts_the_main_screens_at_the_root_and_the_new_ones_under_new():
    dockerfile = (MAIN / "Dockerfile").read_text(encoding="utf-8")
    # The main screens build offline from the first build stage's package
    # store, so the production server never downloads anything for them.
    assert "FROM build AS build-classic" in dockerfile
    assert "RUN pnpm install --frozen-lockfile --offline" in dockerfile
    assert "COPY apps/add_frontend_classic/package.json apps/add_frontend_classic/pnpm-lock.yaml ./" in dockerfile
    assert "COPY --from=build-classic /classic/dist /usr/share/nginx/html\n" in dockerfile
    assert "COPY --from=build /app/dist /usr/share/nginx/html/new\n" in dockerfile
    # The new screens copy second, into their own folder.
    assert dockerfile.index("/classic/dist /usr/share/nginx/html") < dockerfile.index("/app/dist /usr/share/nginx/html/new")


def test_both_apps_share_one_lockfile():
    # The offline install above only works while the two lockfiles match.
    assert (CLASSIC / "pnpm-lock.yaml").read_bytes() == (MAIN / "pnpm-lock.yaml").read_bytes()


# Main screens (classic) at / -----------------------------------------------


def test_the_main_screens_are_built_for_the_root():
    vite = (CLASSIC / "vite.config.ts").read_text(encoding="utf-8")
    assert "base: '/'" in vite
    assert "from 'vitest/config'" in vite
    assert "test:" in vite
    html = (CLASSIC / "index.html").read_text(encoding="utf-8")
    assert "<title>State Life · Attendance Device Dashboard</title>" in html
    assert "noindex" not in html
    classic = (CLASSIC / "src/classic.ts").read_text(encoding="utf-8")
    assert "export const CLASSIC_BASE = ''" in classic
    assert "export const NEW_SCREENS_PATH = '/new/'" in classic
    assert "CLASSIC_REMOVAL_DATE" not in classic and "removalDateLabel" not in classic
    app = (CLASSIC / "src/App.tsx").read_text(encoding="utf-8")
    assert "{ basename: CLASSIC_BASE || '/' }" in app


def test_the_main_screens_offer_the_new_screens_as_a_preview():
    assert not (CLASSIC / "src/ClassicBanner.tsx").exists()
    texts = {path: path.read_text(encoding="utf-8") for path in (CLASSIC / "src").rglob("*.ts*")}
    texts[CLASSIC / "index.html"] = (CLASSIC / "index.html").read_text(encoding="utf-8")
    assert not [str(path.relative_to(ROOT)) for path, text in texts.items() if "ClassicBanner" in text]
    assert not [str(path.relative_to(ROOT)) for path, text in texts.items() if re.search(r"old screens", text, re.IGNORECASE)]
    assert any("Try the new screens (preview)" in text for text in texts.values())
    assert any("NEW_SCREENS_PATH" in text for path, text in texts.items() if path.name != "classic.ts")


def test_the_main_screens_have_unit_tests_and_the_same_api_origin():
    package = json.loads((CLASSIC / "package.json").read_text(encoding="utf-8"))
    assert package["name"] == "attendance-device-dashboard-classic"
    assert package["scripts"]["test"] == "vitest run"
    assert {"dev", "build", "preview", "test"} <= set(package["scripts"])
    assert list((CLASSIC / "src").rglob("*.test.ts")) + list((CLASSIC / "src").rglob("*.test.tsx"))
    api = (CLASSIC / "src/api.ts").read_text(encoding="utf-8")
    assert "credentials: 'include'" in api
    realtime = (CLASSIC / "src/realtime.ts").read_text(encoding="utf-8")
    assert "new EventSource('/events/v1/stream'" in realtime


# New screens under /new/ ---------------------------------------------------


def test_the_new_screens_are_built_for_new_but_unit_tested_at_the_root():
    vite = (MAIN / "vite.config.ts").read_text(encoding="utf-8")
    assert "base: mode === 'test' ? '/' : '/new/'" in vite
    app = (MAIN / "src/App.tsx").read_text(encoding="utf-8")
    assert "{ basename: APP_BASE || '/' }" in app
    base = (MAIN / "src/lib/appBase.ts").read_text(encoding="utf-8")
    assert "export const APP_BASE = import.meta.env.BASE_URL" in base
    version = (MAIN / "src/lib/newVersion.ts").read_text(encoding="utf-8")
    # The version check reads the new screens' own index page, not /.
    assert "load(import.meta.env.BASE_URL," in version
    status = (MAIN / "src/publicStatus.ts").read_text(encoding="utf-8")
    assert "/^\\/(?:new\\/)?status\\/?$/" in status
    manifest = json.loads((MAIN / "public/site.webmanifest").read_text(encoding="utf-8"))
    assert manifest["start_url"] == "./" and manifest["scope"] == "./"
    assert all(not icon["src"].startswith("/") for icon in manifest["icons"])


def test_the_new_screens_say_they_are_a_preview_and_link_back():
    words = (MAIN / "src/words/home.ts").read_text(encoding="utf-8")
    assert "You are trying the new screens (preview)." in words
    assert "Back to the main screens" in words
    assert "old screens" not in words.lower()
    base = (MAIN / "src/lib/appBase.ts").read_text(encoding="utf-8")
    assert "export const MAIN_SCREENS_PATH = '/'" in base
    settings = (MAIN / "src/features/Settings.tsx").read_text(encoding="utf-8")
    assert "href={MAIN_SCREENS_PATH}" in settings and "/classic" not in settings
    assert "<PreviewNotice />" in (MAIN / "src/App.tsx").read_text(encoding="utf-8")


def test_no_plain_link_in_either_app_skips_its_base():
    """Plain hrefs and srcs bypass the router's basename: they go through
    appHref()/LOGO_SRC (new screens) or withBase()/LOGO_SRC (main screens)."""
    allowed = re.compile(r"^/(?:api/|status/?$|new/$|$)")
    offenders = []
    for app in (MAIN, CLASSIC):
        for path in sorted((app / "src").rglob("*.tsx")):
            if ".test." in path.name:
                continue
            text = path.read_text(encoding="utf-8")
            for match in re.finditer(r'(?:href|src)=(?:"(/[^"]*)"|\{[\'`](/[^\'`]*)[\'`]\})', text):
                target = match.group(1) or match.group(2)
                if not allowed.match(target):
                    offenders.append(f"{path.relative_to(ROOT)}: {target}")
            if "/classic/" in text:
                offenders.append(f"{path.relative_to(ROOT)}: /classic/")
    assert offenders == []


# CI ------------------------------------------------------------------------


def test_ci_tests_and_builds_both_apps_and_smoke_tests_the_layout():
    workflow = yaml.safe_load((ROOT / ".github/workflows/add-ci.yml").read_text(encoding="utf-8"))
    jobs = workflow["jobs"]
    main = jobs["frontend"]
    assert main["defaults"]["run"]["working-directory"] == "apps/add_frontend"
    main_commands = "\n".join(step.get("run", "") for step in main["steps"])
    for command in ("pnpm test", "pnpm run build", "pnpm run budget", "pnpm test:e2e", "src=\"/new/assets/"):
        assert command in main_commands
    classic = jobs["frontend-classic"]
    assert classic["defaults"]["run"]["working-directory"] == "apps/add_frontend_classic"
    commands = "\n".join(step.get("run", "") for step in classic["steps"])
    assert "cmp pnpm-lock.yaml ../add_frontend/pnpm-lock.yaml" in commands
    assert "pnpm test" in commands and "pnpm run build" in commands
    assert "<title>State Life · Attendance Device Dashboard</title>" in commands
    assert "src=\"/assets/" in commands
    smoke = "\n".join(step.get("run", "") for job in jobs.values() for step in job.get("steps", []))
    for check in ("for path in / /fleet", "for path in /new/ /new/home", "for path in /status /status/",
                  "^location: /new/$", "^location: /$", "^location: /fleet?x=1$", "^location: /new/home$"):
        assert check in smoke
