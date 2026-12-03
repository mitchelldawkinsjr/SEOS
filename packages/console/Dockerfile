# Build from monorepo root:
#   docker build -f packages/console/Dockerfile .
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY packages/console/package.json ./packages/console/
WORKDIR /app/packages/console
RUN npm install
COPY packages/console/ ./
# API URL baked for static fallback; token injected at runtime via /config.js
ARG VITE_API_URL=http://127.0.0.1:8788
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_API_TOKEN=
RUN npm run build

FROM nginx:1.27-alpine
COPY packages/console/nginx.conf /etc/nginx/conf.d/default.conf
COPY packages/console/docker-entrypoint.sh /docker-entrypoint.d/99-seos-config.sh
COPY --from=build /app/packages/console/dist /usr/share/nginx/html
RUN chmod +x /docker-entrypoint.d/99-seos-config.sh
EXPOSE 80
