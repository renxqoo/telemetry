FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json bun.lock ./
COPY packages ./packages
COPY apps/admin/package.json ./apps/admin/package.json
RUN bun install --frozen-lockfile
COPY . .
ARG VITE_TELEMETRY_API_PREFIX
ARG VITE_TELEMETRY_DBIP
RUN bun run build:runtime
FROM scratch AS project_reports
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
WORKDIR /app
RUN groupadd --gid 10001 telemetry && useradd --uid 10001 --gid 10001 --no-create-home telemetry
COPY --from=build --chown=10001:10001 /app/dist/apps ./dist/apps
COPY --from=build --chown=10001:10001 /app/dist/packages ./dist/packages
COPY --from=build --chown=10001:10001 /app/dist/scripts ./dist/scripts
COPY --from=build --chown=10001:10001 /app/dist/ops ./dist/ops
COPY --from=build --chown=10001:10001 /app/dist/build.json ./dist/build.json
COPY --from=project_reports --chown=10001:10001 / /app/reports/
USER 10001:10001
ENV NODE_ENV=production
EXPOSE 4320
HEALTHCHECK --interval=10s --timeout=2s --start-period=15s --retries=3 CMD ["bun", "--no-install", "-e", "const res = await fetch('http://127.0.0.1:' + (process.env.PORT || '4320') + '/live'); if (!res.ok) process.exit(1);"]
CMD ["bun", "--no-install", "--no-env-file", "dist/apps/collector/src/main.js"]
