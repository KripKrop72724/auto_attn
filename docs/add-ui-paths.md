# ADD screens and their addresses

The web image (`apps/add_frontend/Dockerfile`, one nginx) serves two sets of
screens from the same origin. They share `/api`, `/events` and the sign-in
cookie, so signing in or out on one does the same on the other.

| Address | What opens | Source |
| --- | --- | --- |
| `/` and its pages (`/fleet`, `/users`, `/attendance`, `/reconciliation`, `/firmware`, `/alerts`) | the **main screens** | `apps/add_frontend_classic` |
| `/new/` and its pages (`/new/home`, `/new/devices/…`, …) | the **new screens**, a preview | `apps/add_frontend` |
| `/status` and `/status/` | the public status page (no sign-in) | `apps/add_frontend` |
| `/Status` and `/STATUS` | 302 to `/status` | nginx |
| `/new` | 302 to `/new/` | nginx |
| `/classic` and `/classic/…` | 302 to the same page at `/` (query kept) | nginx |
| `/home`, `/devices`, `/people`, `/problems`, `/recover`, `/updates`, `/setup`, `/settings` (and their sub-pages) | 302 to the same page under `/new/` (query kept) | nginx |

The last row keeps bookmarks from 20 Nov to 3 Dec 2026, when the new screens
were at `/`. A shared `/attendance…` link from that time opens the main
screens' Attendance page, because both sets have that page.

## The main screens (`apps/add_frontend_classic`)

- Built for the root: `vite.config.ts` has `base: '/'`; `src/classic.ts` has
  `CLASSIC_BASE = ''` (so `withBase()` changes nothing) and
  `NEW_SCREENS_PATH = '/new/'`; the router uses
  `{ basename: CLASSIC_BASE || '/' }`.
- Titled "State Life · Attendance Device Dashboard". After sign-in the tab is
  named after the page, and after the device when one is open. A small link,
  "Try the new screens (preview)", opens `/new/`.
- It has its own unit tests (`pnpm test`, vitest) and the same
  `pnpm-lock.yaml` as `apps/add_frontend`: the image installs it offline from
  the first build stage's package store, because the production server cannot
  always reach npm.

## The new screens (`apps/add_frontend`)

- Built for `/new/`: `vite.config.ts` sets `base: '/new/'` except in vitest
  (`mode === 'test'` keeps `/`, so unit tests render `/home` with no prefix).
- The router's basename is `import.meta.env.BASE_URL` (`APP_BASE` in
  `src/lib/appBase.ts`). Values passed to `navigate()` stay as they are
  (`/devices/x`); plain `href` and `src` attributes go through `appHref()` and
  `LOGO_SRC`, which add `/new`. `/api/…`, `/events/…`, `/health/…` and
  `/status` are left alone.
- Every page shows "You are trying the new screens (preview)." with the link
  "Back to the main screens" (`src/shell/PreviewNotice.tsx`), and Settings has
  "Open the main screens". Both go to `/`.
- The new-version check reads the new screens' own `/new/` page, not `/`.
- `/status` is served from `/new/index.html` (its files are absolute
  `/new/assets/…`), and `isPublicStatusPath()` picks the public page from the
  address: `/status`, `/status/` or `/new/status`.
- The phone-app manifest (`public/site.webmanifest`) uses relative addresses,
  so an installed app opens `/new/`.
- nginx gives `/status` its own title, description and phone-app file
  (`public/status.webmanifest`), so a saved icon opens `/status`.

## nginx (`apps/add_frontend/nginx.conf`)

nginx picks a block in this order: exact (`=`) blocks, then the first regex
(`~`) block that matches, then the longest prefix. So:

- `location = /status`, `= /status/`, `= /Status`, `= /STATUS`, `= /new` and `= /classic` win first.
- `location ~ ^/classic/` and `location ~ ^/(home|devices|people|problems|recover|updates|setup|settings)(/|$)`
  are anchored, so they never catch `/api/`, `/events/`, `/health/`,
  `/assets/` or `/new/`. The `/classic/` redirect is built from the raw
  `$request_uri` and refuses targets that start with `//` or a backslash, so it
  cannot send anyone to another site.
- `location /new/assets/` and `location /assets/` hold hashed files (one-year
  cache); `location /new/` and `location /` are the page fallbacks
  (`no-store`). Every page block includes `security-headers.conf`.
- The `/api/`, installer, status WebSocket, `/events/` and `/health/` blocks
  are unchanged.

## Development

- Main screens: `cd apps/add_frontend_classic && pnpm dev` → `http://localhost:8097/`.
- New screens: `cd apps/add_frontend && pnpm dev` → `http://localhost:8095/new/`
  (the public page at `http://localhost:8095/new/status`).
- Browser tests (`apps/add_frontend`, `pnpm test:e2e`) run on `vite preview`
  at `/new/`. Specs keep writing `page.goto('/home')`; the `page` fixture in
  `tests/e2e/fixtures.ts` adds `/new`. `tests/e2e/guards.spec.ts` fails any
  page link that is not `/new/…`, `/api/…`, `/status` or `/`.

## Checks

- `tests/unit/test_ui_paths_contract.py` pins all of the above: the nginx
  blocks, the Dockerfile copies, both apps' bases and router basenames, the
  preview wording, the shared lockfile and the CI steps.
- CI (`.github/workflows/add-ci.yml`): the `frontend` job tests, builds,
  budget-checks and browser-tests the new screens and checks that
  `dist/index.html` loads `/new/assets/`; the `frontend-classic` job checks the
  lockfile, runs the main screens' unit tests and builds them for `/`; the
  `containers` job smoke-tests every address in the table above in the built
  image.
- After a deploy, `deploy/add/deploy.ps1` also waits for `/status` and `/new/`.

## Swapping back later

To make the new screens the main ones again, do it in one PR: set the new
screens' base back to `/` (and remove `PreviewNotice`), move the main screens
under a prefix with the same pattern (`base`, `CLASSIC_BASE`, an nginx
`location /<prefix>/` fallback and assets block), swap the two `COPY --from`
lines in the Dockerfile, update the redirects and this table, and update the
contract test and the CI smoke checks.
