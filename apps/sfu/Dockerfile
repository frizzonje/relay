# mediasoup использует готовый воркер под glibc и собирает его из исходников,
# если бинарник для архитектуры и ядра недоступен или несовместим.

# ── Stage 1: установка зависимостей (dev+prod, нужны для tsc) ────────────────
FROM node:22-bookworm-slim AS deps
WORKDIR /mono
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate
# Инструменты запасной сборки нужны только до стадии runtime.
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential ca-certificates git pkg-config python3-pip \
    && rm -rf /var/lib/apt/lists/*
# Сначала только манифесты — слой кэшируется, пока package.json не менялись.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY apps/sfu/package.json ./apps/sfu/
COPY packages/shared/package.json ./packages/shared/
RUN PYTHON=python3 MEDIASOUP_MAX_CORES=2 pnpm install --frozen-lockfile --filter @relay/sfu...

# ── Stage 2: компиляция TypeScript ───────────────────────────────────────────
FROM deps AS builder
COPY apps/sfu ./apps/sfu
COPY packages/shared ./packages/shared
# `...` — вместе с зависимостями: sfu импортирует собранный @relay/shared.
RUN pnpm --filter "@relay/sfu..." build

# ── Stage 3: pnpm deploy — только прод-зависимости + dist ────────────────────
FROM deps AS pruner
COPY --from=builder /mono/apps/sfu/dist ./apps/sfu/dist
COPY --from=builder /mono/packages/shared/dist ./packages/shared/dist
RUN pnpm deploy --filter @relay/sfu --prod /deploy

# ── Stage 4: минимальный runtime ─────────────────────────────────────────────
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=3100
COPY --from=pruner /deploy .
# Ни одного тома, медиа идёт в RTC-диапазоне от порта 3100 — root не нужен
# (audit S6). Точки входа нет: temp mediasoup-воркера живёт в /tmp.
USER node
EXPOSE 3100
CMD ["node", "dist/main.js"]
