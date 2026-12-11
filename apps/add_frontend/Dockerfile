# Pinned to the image the production server last built with (4 Dec 2026), so
# its build cache covers the pnpm and package-install steps below. The server
# cannot always reach npm: each time the node:22-alpine tag moved upstream
# (14 Nov, 20 Nov, 11 Dec) the cache missed, corepack tried to download pnpm,
# and the deploy failed after its hour-long backup. Move this digest only
# together with a deploy that is known to reach npm.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
COPY apps/add_frontend/package.json apps/add_frontend/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY apps/add_frontend ./
RUN pnpm run build

# The main screens (apps/add_frontend_classic), served at the web root. The
# new screens built above are a preview under /new/ (docs/add-ui-paths.md).
#
# It starts from the build stage so it reuses pnpm and the package store that
# stage already has, and installs offline: the production server's build
# cache covers the new screens, but the server cannot always reach npm (the
# 20 Nov deploy failed fetching pnpm here). Its lockfile must therefore stay
# identical to apps/add_frontend/pnpm-lock.yaml (checked in CI).
FROM build AS build-classic
WORKDIR /classic
COPY apps/add_frontend_classic/package.json apps/add_frontend_classic/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --offline
COPY apps/add_frontend_classic ./
RUN pnpm run build

FROM nginx:1.27-alpine
COPY apps/add_frontend/security-headers.conf /etc/nginx/security-headers.conf
COPY apps/add_frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build-classic /classic/dist /usr/share/nginx/html
COPY --from=build /app/dist /usr/share/nginx/html/new
EXPOSE 80
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1/health/ui >/dev/null || exit 1
