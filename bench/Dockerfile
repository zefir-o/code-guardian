FROM node:24.14.1-bookworm-slim@sha256:b506e7321f176aae77317f99d67a24b272c1f09f1d10f1761f2773447d8da26c

WORKDIR /bench

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run benchmark:generate \
    && npm run build \
    && mkdir -p /bench/data \
    && chown -R node:node /bench/data

ENV NODE_ENV=production
USER node
ENTRYPOINT ["bash", "/bench/scripts/benchmark-container.sh"]
CMD ["--profile", "validation", "--cases", "10", "--max-duration", "2m"]
