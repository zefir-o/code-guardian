ARG NODE_IMAGE=node:24.14.1-bookworm-slim@sha256:b506e7321f176aae77317f99d67a24b272c1f09f1d10f1761f2773447d8da26c
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.30.6-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03

FROM ${NODE_IMAGE} AS build
WORKDIR /front
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
RUN npm run build

FROM ${NGINX_IMAGE} AS runtime
ENV API_PROXY_TARGET=http://app:3000
COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /front/dist/ /usr/share/nginx/html/
RUN API_PROXY_TARGET=http://127.0.0.1:3000 /docker-entrypoint.sh nginx -t \
    && rm /etc/nginx/conf.d/default.conf
USER 101
EXPOSE 5173
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:5173/ || exit 1
