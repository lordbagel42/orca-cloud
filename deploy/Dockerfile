FROM node:24-bookworm-slim AS web
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g pnpm@12.27.0
COPY apps/web apps/web
COPY packages/orca-react packages/orca-react
RUN pnpm install --frozen-lockfile && pnpm web:build

FROM caddy:2.10.2-alpine
COPY --from=web /src/apps/web/dist /srv
COPY deploy/Caddyfile /etc/caddy/Caddyfile
