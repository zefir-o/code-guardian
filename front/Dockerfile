FROM node:24.14.1-bookworm-slim

WORKDIR /front

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
RUN chown -R node:node /front

USER node
EXPOSE 5173

CMD ["npm", "run", "dev", "--", "--port", "5173"]
