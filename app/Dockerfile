FROM node:24.14.1-bookworm-slim

ARG TRIVY_VERSION=0.77.0
ENV TRIVY_VERSION=${TRIVY_VERSION}

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git \
    && rm -rf /var/lib/apt/lists/*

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
    install -m 0755 trivy /usr/local/bin/trivy; \
    rm -f SHA256SUMS "${archive}" "${checksums}" trivy

WORKDIR /app
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci
RUN mkdir -p /app/data /home/node/.cache/trivy \
    && chown -R node:node /app/data /home/node/.cache/trivy \
    && su -s /bin/sh node -c "trivy fs --download-db-only --scanners vuln /tmp" \
    && su -s /bin/sh node -c "trivy fs --download-java-db-only --scanners vuln /tmp"
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY benchmark ./benchmark
RUN npm run benchmark:generate \
    && npm run build \
    && mkdir -p /app/data \
    && chown -R node:node /app/data

ENV NODE_ENV=production
USER node
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --start-period=30s --retries=12 \
  CMD curl -fsS http://127.0.0.1:3000/health || exit 1

CMD ["sh", "-c", "node node_modules/prisma/build/index.js migrate deploy && exec node dist/index.js"]
