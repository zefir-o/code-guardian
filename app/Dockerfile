ARG NODE_IMAGE=node:24.14.1-bookworm-slim@sha256:b506e7321f176aae77317f99d67a24b272c1f09f1d10f1761f2773447d8da26c

FROM ${NODE_IMAGE} AS trivy-download
ARG TRIVY_VERSION=0.77.0
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /tmp/trivy-install
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) trivy_arch="64bit" ;; \
      arm64) trivy_arch="ARM64" ;; \
      *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac; \
    archive="trivy_${TRIVY_VERSION}_Linux-${trivy_arch}.tar.gz"; \
    checksums="trivy_${TRIVY_VERSION}_checksums.txt"; \
    release_url="https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}"; \
    curl -fsSLO "${release_url}/${archive}"; \
    curl -fsSLO "${release_url}/${checksums}"; \
    grep -F "  ${archive}" "${checksums}" > SHA256SUMS; \
    test "$(wc -l < SHA256SUMS)" -eq 1; \
    sha256sum -c SHA256SUMS; \
    tar -xzf "${archive}" trivy; \
    install -m 0755 trivy /usr/local/bin/trivy

FROM ${NODE_IMAGE} AS build
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY tsconfig.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci
COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE} AS production-dependencies
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY tsconfig.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci --omit=dev \
    && npm cache clean --force

FROM ${NODE_IMAGE} AS runtime
ARG TRIVY_VERSION=0.77.0
ENV TRIVY_VERSION=${TRIVY_VERSION}
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=trivy-download /usr/local/bin/trivy /usr/local/bin/trivy

WORKDIR /app
COPY package.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY scripts/generate-fixture.ts ./scripts/generate-fixture.ts
COPY scripts/memory ./scripts/memory

RUN mkdir -p /app/data /workspace /home/node/.cache/trivy \
    && chown -R node:node /app/data /workspace /home/node/.cache/trivy \
    && su -s /bin/sh node -c "trivy fs --download-db-only --scanners vuln /tmp" \
    && su -s /bin/sh node -c "trivy fs --download-java-db-only --scanners vuln /tmp"

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=64 --max-semi-space-size=1"
USER node
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --start-period=30s --retries=12 \
  CMD curl -fsS http://127.0.0.1:3000/health || exit 1

CMD ["sh", "-c", "NODE_OPTIONS='--max-old-space-size=48 --max-semi-space-size=1' node node_modules/prisma/build/index.js migrate deploy && exec node dist/index.js"]
