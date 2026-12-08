FROM oven/bun:1.4.4-slim AS build
WORKDIR /app
COPY package.json bun.lock ./
COPY packages ./packages
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build
RUN bun install --production --frozen-lockfile
FROM oven/bun:1.4.4-slim
WORKDIR /app
RUN groupadd --gid 10001 telemetry && useradd --uid 10001 --gid 10001 --no-create-home telemetry
COPY --from=build --chown=10001:10001 /app/dist ./dist
COPY --from=build --chown=10001:10001 /app/node_modules ./node_modules
COPY --from=build --chown=10001:10001 /app/package.json ./package.json
USER 10001:10001
ENV NODE_ENV=production
CMD ["bun", "dist/apps/collector/src/main.js"]
