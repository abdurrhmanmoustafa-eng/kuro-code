# The shared workspace server. docker-compose.yml runs it behind Caddy, which adds https.
FROM node:24-slim AS build
WORKDIR /app
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci
COPY vite.config.mjs ./
COPY src ./src
COPY electron ./electron
RUN npx vite build && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY electron ./electron
COPY server ./server
RUN mkdir /data && chown node:node /data
USER node
CMD ["node", "server/index.js"]
