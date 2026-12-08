FROM oven/bun:1.4.4-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json bun.lock ./
COPY packages ./packages
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build:runtime
RUN bun install --production --frozen-lockfile
FROM oven/bun:1.4.4-slim
WORKDIR /app
RUN groupadd --gid 10001 telemetry && useradd --uid 10001 --gid 10001 --no-create-home telemetry
COPY --from=build --chown=10001:10001 /app/dist/apps ./dist/apps
COPY --from=build --chown=10001:10001 /app/dist/packages ./dist/packages
COPY --from=build --chown=10001:10001 /app/dist/scripts ./dist/scripts
COPY --from=build --chown=10001:10001 /app/dist/ops ./dist/ops
COPY --from=build --chown=10001:10001 /app/dist/build.json ./dist/build.json
COPY --from=build --chown=10001:10001 /app/node_modules ./node_modules
COPY --from=build --chown=10001:10001 /app/package.json ./package.json
USER 10001:10001
ENV NODE_ENV=production
EXPOSE 4320
HEALTHCHECK --interval=10s --timeout=2s --start-period=15s --retries=3 CMD ["bun", "-e", "const res = await fetch('http://127.0.0.1:' + (process.env.PORT || '4320') + '/live'); if (!res.ok) process.exit(1);"]
CMD ["bun", "dist/apps/collector/src/main.js"]
