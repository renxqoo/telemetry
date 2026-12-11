# Telemetry 单机 Docker 部署

发布平台为 `linux/amd64`。Docker 运行 Collector、Query API、Worker 和 Maintainer。Telemetry 连接宿主机上独立的 PostgreSQL 实例，连接走回环地址。数据库版本由部署时选用的宿主机 PostgreSQL 二进制决定。

本手册用于发布审核。正式域名、目标机端口、可用资源、备份去向和执行窗口在上线前确认。单机部署有宿主机和数据库单点。

## 1. 文件与目录

| 文件                                                             | 放置位置                          | 用途                                                         |
| ---------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------ |
| `telemetry-image.tar.gz`                                         | `releases/<提交号>/`              | 本地构建的 Linux amd64 镜像。内含 Bun 1.4.5 与应用 JS。      |
| `compose.yml`                                                    | `releases/<提交号>/`              | 使用已加载镜像启动四个服务。                                 |
| `release.env`                                                    | `releases/<提交号>/`              | 镜像标签、配置目录、三个端口及资源上限。                     |
| `MANIFEST.txt`、`SHA256SUMS`                                     | `releases/<提交号>/`              | 提交、架构、镜像 ID、文件字节数与摘要。                      |
| `collector.env`、`query-api.env`、`worker.env`、`maintainer.env` | `/opt/oneaster-telemetry/config/` | 各服务的数据库账号、连接池参数及 Query API 密钥。            |
| `db-admin.env`                                                   | 发布窗口内创建在 `config/`        | 仅供首次初始化和显式迁移，使用完毕后撤销登录并移除工作副本。 |
| PostgreSQL 配置、数据、备份                                      | 宿主机独立目录                    | 由数据库管理员保管。备份另存到异机存储。                     |

镜像只从构建阶段复制 `dist/apps`、`dist/packages`、`dist/scripts`、`dist/ops` 和 `dist/build.json`。应用运行依赖已打包，PostgreSQL 使用 `pg` 的 JavaScript 驱动。发布目录不需要仓库源码、`node_modules`、开发工具或 Next.js 验收应用。真实配置和凭据只在服务器填入。配置模板随发布包的 `config-examples/` 交付，源文件见 [single-host-config](../ops/production/single-host-config/)。

## 2. 在本地构建和打包

切到已通过门禁的提交。构建机需要 Docker Buildx 和 Bun 1.4.5。以下命令在仓库根目录运行。

```sh
set -eu
test "$(bun --version)" = 1.4.5
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run build
bun run test

REV=$(git rev-parse --short=12 HEAD)
SOURCE=$(git rev-parse HEAD)
IMAGE="oneaster-telemetry:1.4.5-$REV"
OUT="$PWD/artifacts/release-$REV"
mkdir -p "$PWD/artifacts"
mkdir "$OUT"
docker build --platform linux/amd64 --tag "$IMAGE" .
docker run --rm --network none --platform linux/amd64 --entrypoint sh "$IMAGE" -ec '
  test "$(bun --version)" = 1.4.5
  test "$(id -u)" = 10001
  test ! -e /app/node_modules
  test -f /app/dist/apps/collector/src/main.js
'

docker save "$IMAGE" -o "$OUT/telemetry-image.tar"
gzip -n "$OUT/telemetry-image.tar"
cp ops/production/compose.yml "$OUT/compose.yml"
cp -R ops/production/single-host-config "$OUT/config-examples"
cp docs/DEPLOY-SINGLE-HOST.md "$OUT/DEPLOY-SINGLE-HOST.md"
sed "s|1.4.5-RELEASE|1.4.5-$REV|" "$OUT/config-examples/release.env.example" > "$OUT/release.env"
(
  cd "$OUT"
  {
    printf 'commit %s\n' "$SOURCE"
    docker image inspect "$IMAGE" --format '{{.Id}} {{.Os}}/{{.Architecture}} {{.Size}}'
    wc -c telemetry-image.tar.gz compose.yml release.env config-examples/*.example DEPLOY-SINGLE-HOST.md
  } > MANIFEST.txt
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum telemetry-image.tar.gz compose.yml release.env config-examples/*.example DEPLOY-SINGLE-HOST.md MANIFEST.txt > SHA256SUMS
  else
    shasum -a 256 telemetry-image.tar.gz compose.yml release.env config-examples/*.example DEPLOY-SINGLE-HOST.md MANIFEST.txt > SHA256SUMS
  fi
)
```

预发验收使用这份镜像和生产 Compose，并连接独立 PostgreSQL 实例。至少核对数据库初始化、迁移重跑、四容器启动、匿名请求拒绝、带凭据写入后按同一 ID 查回、同一服务的浏览器和服务端告警来源、维护、应用回退与备份恢复。Apple Silicon 上的 Linux amd64 Docker 验收覆盖工件兼容性，生产资源以 Linux x86_64 实测为准。

## 3. 目标机预检

检查架构、Docker Compose、磁盘、内存和监听端口。核对拟用端口和现有站点。沿用已配置的 SSH 主机密钥校验。

```sh
uname -m
docker info --format '{{.OSType}}/{{.Architecture}}'
docker compose version
df -h /opt /var/lib
free -h
sudo ss -ltnp
docker ps --format '{{.Names}} {{.Ports}}'
```

示例端口为应用 `4320–4322`、数据库 `55432`。只绑定 `127.0.0.1`，云安全组无须放通。Compose 的主机网络共享端口空间，必须先确认端口空闲。默认每容器上限 512 MiB、1 vCPU，四个容器合计上限 2 GiB，另留 PostgreSQL、镜像加载、备份和同机业务的余量。

用发布账号创建 `/opt/oneaster-telemetry/releases/<提交号>/` 和权限为 `0700` 的 `/opt/oneaster-telemetry/config/`。目录准备好后，在构建机用本机配置的 SSH 别名上传。

```sh
DEPLOY_SSH=你的SSH别名
rsync -a -- "$OUT/" "$DEPLOY_SSH:/opt/oneaster-telemetry/releases/$REV/"
```

在目标机用对应发布提交号设置 `REV`，检查摘要并加载镜像。

```sh
cd "/opt/oneaster-telemetry/releases/$REV"
sha256sum -c SHA256SUMS
docker load -i telemetry-image.tar.gz
. ./release.env
docker image inspect "$TELEMETRY_IMAGE" --format '{{.Id}} {{.Os}}/{{.Architecture}}'
```

镜像 ID 和平台须与 `MANIFEST.txt` 相同。需改端口或资源时，把 `release.env` 复制为 `release.local.env` 再修改，保留原始文件用于校验。后续命令也使用相同的配置文件。

## 4. 准备宿主机 PostgreSQL

宿主机已安装部署所需的 PostgreSQL 版本时，可以复用其 `postgres`、`initdb` 和备份工具。为 Telemetry 创建独立实例，使用系统账号 `telemetrypg`、数据目录 `/var/lib/oneaster-telemetry-pg/data`、套接字目录 `/run/oneaster-telemetry-pg` 和服务单元 `oneaster-telemetry-pg.service`。现有数据库继续由原服务管理。PostgreSQL 角色属于实例，单建一个库无法隔离本项目迁移涉及的角色和后台会话清理权限。

首次初始化由管理员执行。将 `PG_BIN` 设置为已安装的 PostgreSQL 二进制目录。

```sh
PG_BIN=/实际的/PostgreSQL/bin
"$PG_BIN/postgres" --version
"$PG_BIN/pg_dump" --version
```

确认两条命令显示的版本与部署选择一致，数据目录为空，然后运行 `initdb`。

```sh
sudo useradd --system --home-dir /var/lib/oneaster-telemetry-pg --shell /sbin/nologin telemetrypg
sudo install -d -m 0700 -o telemetrypg -g telemetrypg /var/lib/oneaster-telemetry-pg/data
sudo -u telemetrypg "$PG_BIN/initdb" -D /var/lib/oneaster-telemetry-pg/data \
  -U telemetrypg --auth-local=peer --auth-host=scram-sha-256 --pwprompt --encoding=UTF8
```

以下设置写入新实例的 `postgresql.conf`。按剩余容量确定数据库的内存和磁盘预算。

```conf
listen_addresses = '127.0.0.1'
port = 55432
unix_socket_directories = '/run/oneaster-telemetry-pg'
password_encryption = 'scram-sha-256'
max_connections = 40
shared_buffers = '128MB'
work_mem = '4MB'
```

在新实例的 `pg_hba.conf` 保留这些访问规则。角色名和 `*.env` 中的登录名一致。

```conf
local   all         telemetrypg  peer
host    telemetry   telemetry_migration_login,telemetry_collector_login,telemetry_query_login,telemetry_worker_login,telemetry_maintainer_login,telemetry_cleanup_login  127.0.0.1/32  scram-sha-256
```

新建 `/etc/systemd/system/oneaster-telemetry-pg.service`，将 `ExecStart` 中的二进制路径换成实测路径。

```ini
[Unit]
Description=OneAster Telemetry PostgreSQL
After=network.target

[Service]
User=telemetrypg
Group=telemetrypg
RuntimeDirectory=oneaster-telemetry-pg
ExecStart=/实际的/PostgreSQL/bin/postgres -D /var/lib/oneaster-telemetry-pg/data
KillSignal=SIGINT
TimeoutStopSec=60
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

运行 `sudo systemctl daemon-reload` 和 `sudo systemctl enable --now oneaster-telemetry-pg.service`。随后用该实例的专用套接字进入 `psql`，核对 `SHOW data_directory`、`SHOW server_version` 和 `SHOW port`。

```sh
sudo -u telemetrypg "$PG_BIN/psql" -X -v ON_ERROR_STOP=1 \
  -h /run/oneaster-telemetry-pg -p 55432 -d postgres
```

首次在该实例创建应用库和短期迁移账号。在 `psql` 中用 `\password` 输入密码，避免把密码留在命令历史。

```sql
CREATE DATABASE telemetry OWNER telemetrypg;
REVOKE ALL ON DATABASE telemetry FROM PUBLIC;
CREATE ROLE telemetry_migration_login LOGIN SUPERUSER;
\password telemetry_migration_login
```

## 5. 初始化、权限和启动

按模板建立 `config/db-admin.env`，权限为 `0600`。将示例域名换成确认的 Collector、Query API 根地址，以及业务前端的 HTTPS Origin。可用十六进制随机密码和游标签名密钥，避免连接串转义。若已有密码，按 URL 规则编码。选定游标密钥后跨版本保留。

首次运行 bootstrap 一次。把 stdout 写入权限受限的文件，里面有写入、查询和管理员凭据。将凭据存入秘密管理系统，把 `admin_token_sha256` 写入 Query API 配置。成功后删去工作副本。bootstrap 已运行迁移，已初始化的库再次运行不会重发凭据。

```sh
umask 077
. ./release.env
docker run --rm --pull never --platform linux/amd64 --network host --log-driver none \
  --env-file "$TELEMETRY_CONFIG_DIR/db-admin.env" "$TELEMETRY_IMAGE" \
  bun --no-install --no-env-file dist/ops/bootstrap.js \
  > "$TELEMETRY_CONFIG_DIR/bootstrap.json"
```

通过同一专用套接字创建运行账号、分配角色和设置密码。Compose 始终使用这些普通账号。Cleanup 可终止 Telemetry 的数据库会话，凭据只在独立实例上使用。

```sql
CREATE ROLE telemetry_collector_login LOGIN CONNECTION LIMIT 8;
CREATE ROLE telemetry_query_login LOGIN CONNECTION LIMIT 4;
CREATE ROLE telemetry_worker_login LOGIN CONNECTION LIMIT 2;
CREATE ROLE telemetry_maintainer_login LOGIN CONNECTION LIMIT 2;
CREATE ROLE telemetry_cleanup_login LOGIN CONNECTION LIMIT 6;

GRANT telemetry_collector TO telemetry_collector_login;
GRANT telemetry_query TO telemetry_query_login;
GRANT telemetry_worker TO telemetry_worker_login;
GRANT telemetry_maintainer TO telemetry_maintainer_login;
GRANT telemetry_cleanup TO telemetry_cleanup_login;
GRANT CONNECT ON DATABASE telemetry TO telemetry_collector_login, telemetry_query_login,
    telemetry_worker_login, telemetry_maintainer_login, telemetry_cleanup_login;
\password telemetry_collector_login
\password telemetry_query_login
\password telemetry_worker_login
\password telemetry_maintainer_login
\password telemetry_cleanup_login
ALTER ROLE telemetry_migration_login NOLOGIN PASSWORD NULL;
```

填好每个服务的 `*.env` 并设为 `0600`。配置模板基于 PostgreSQL 回环连接与应用单节点 `development` profile。容器仍以 `NODE_ENV=production` 运行。数据库使用 SCRAM。Compose 文件无需数据库容器、密码或证书挂载。

```sh
docker compose --env-file release.env -f compose.yml config --quiet
docker compose --env-file release.env -f compose.yml up -d --no-build --pull never --wait --wait-timeout 90
docker compose --env-file release.env -f compose.yml ps
docker compose --env-file release.env -f compose.yml logs --tail 30 maintainer
for endpoint in 4320 4321 4322; do
  curl --fail --silent --show-error "http://127.0.0.1:$endpoint/live"
  curl --fail --silent --show-error "http://127.0.0.1:$endpoint/ready"
done
```

实际改端口时，验收命令同步使用配置值。Collector、Query API 和 Worker 的 /ready 必须返回 200。Maintainer 每小时运行一次，日志应有 `"acquired":true`。可用 `docker stats --no-stream` 核对四个容器的资源占用，并复查同机原服务状态。

### 升级已有实例

先按第 7 节备份数据库并验证预发回退。盘点既有告警规则，确定哪些需要接收 `browser` 或 `all` 来源。进入升级窗口后，从正在运行的发布目录停止旧 Worker。以下命令使用 `release.env`，若现场使用 `release.local.env`，同一发布目录的全部命令都使用该文件。

```sh
set -eu
docker compose --env-file release.env -f compose.yml stop worker
running_worker=$(docker compose --env-file release.env -f compose.yml ps --status running -q worker)
test -z "$running_worker"
```

确认所有旧 Worker 均已停止，再进入候选发布目录。临时授权迁移账号后执行候选镜像内的 `dist/scripts/migrate.js`。迁移完成后执行 `ALTER ROLE telemetry_migration_login NOLOGIN PASSWORD NULL` 并移除迁移配置工作副本。普通启动不会执行迁移。

从没有区分信号的活跃用户表升级时，迁移会锁定原始事件表并重建派生统计。在旧发布目录一并停止 `collector` 和 `maintainer`。先在目标数据量的副本确认重建可在迁移的 30 秒 SQL 截止内完成。若迁移超时，数据库回滚整笔事务，停服期间可按第 7 节恢复旧应用。

```sh
set -eu
. ./release.env
docker run --rm --pull never --platform linux/amd64 --network host --log-driver none \
  --env-file "$TELEMETRY_CONFIG_DIR/db-admin.env" "$TELEMETRY_IMAGE" \
  bun --no-install --no-env-file dist/scripts/migrate.js
```

随后用候选目录的四服务启动命令更新容器。核对 Worker 运行的镜像与本次清单一致。既有规则的来源默认是 `server`，按升级前的盘点将需要浏览器信号的规则显式改为 `browser` 或 `all`。旧待投递记录原样保留，其中来源未知的记录只能匹配 `all`。用同一服务上的两类测试错误核对来源隔离、服务端投递和显式浏览器投递，检查队列积压和投递失败数。

## 6. 入口和上线验收

获准后，在当前反向代理中加 Telemetry 自己的站点配置。保留其他站点、证书和路由。Collector 的 HTTPS 域名只转发 `/v1/ingest/browser`、`/v1/ingest/server` 和 `/v1/traces` 到 `127.0.0.1:4320`。浏览器路径保留 CORS 预检。Query API 通过受限 HTTPS 入口或 SSH 隧道访问，转发 `/v1/` 到 `127.0.0.1:4321`。应用继续验证鉴权。需要写入用户画像的业务后端通过受限入口访问 Collector 的 `/v1/profiles/server`。

健康与指标从回环或受控监控侧读取。代理覆盖客户端传入的 `X-Forwarded-For`，并剥离外部提供的 CDN/IP/地理标头，只接收可信上游生成的值。保留 Authorization、Origin、Content-Type 和 `X-OneAster-Environment`。在入口按真实客户端 IP 限制浏览器采集的请求速率和并发，应用在解析请求体前按 IP 和 Origin 限制浏览器请求数，并按 IP 和项目限制事件数。公开浏览器事件可由客户端构造，需要可信来源的指标可在分析查询中限定 `source=server`，或使用只接收服务端采集的服务。告警默认只使用经过认证的服务端信号。Worker 出站只允许必要目的地，封锁内部、回环和链路本地网段。请求体上限须覆盖已启用的应用入口限制。使用当前代理的原生命令校验配置，再 reload。

上线验收包含正式域名的 DNS 和证书校验、授权写入和按 ID 查回、匿名查询返回 401、公开入口的 /ready 与 /metrics 不可访问，以及既有站点状态对照。写入测试使用专用验收事件。通过后再切 SDK 或业务流量。

可用镜像内置的探针执行授权读写。将实际域名与项目 UUID 写入 `probe.json`，在权限为 `0600` 的 `probe.env` 中填入 `TELEMETRY_PROBE_WRITE_TOKEN` 和 `TELEMETRY_PROBE_READ_TOKEN`。严格项目须先注册探针事件。

```json
{
  "collector_endpoints": ["https://telemetry.example.com"],
  "query_endpoints": ["https://telemetry-query.example.com"],
  "project_id": "00000000-0000-4000-8000-000000000000",
  "environment": "production",
  "service": "api",
  "release": "deploy-check",
  "build_id": "deploy-check",
  "event_name": "deploy.probe"
}
```

```sh
docker run --rm --pull never --platform linux/amd64 --network host \
  --env-file "$TELEMETRY_CONFIG_DIR/probe.env" \
  --mount "type=bind,source=$TELEMETRY_CONFIG_DIR/probe.json,target=/tmp/probe.json,readonly" \
  "$TELEMETRY_IMAGE" bun --no-install --no-env-file dist/ops/probe.js /tmp/probe.json
```

JSON 文件须允许镜像内 UID 10001 读取。探针退出码须为 0，首行须为 `telemetry_probe_success 1`。

## 7. 备份和回滚

首次切流前为 Telemetry 实例建立独立备份任务。核对备份命令连接的是 Telemetry 的套接字、端口和数据库。如果同机现有任务按数据库服务或连接串备份，新实例需要单独纳入任务。备份应用库和角色定义，存入受限目录并复制到异机存储。以下逻辑备份可还原到一个离散的备份点。需要时间点恢复时，另行配置 WAL 归档并演练。

```sh
umask 077
sudo -u telemetrypg "$PG_BIN/pg_dump" -h /run/oneaster-telemetry-pg -p 55432 -Fc telemetry > telemetry.dump
sudo -u telemetrypg "$PG_BIN/pg_dumpall" -h /run/oneaster-telemetry-pg -p 55432 \
  --roles-only --no-role-passwords > telemetry-roles.sql
"$PG_BIN/pg_restore" --list telemetry.dump >/dev/null
sha256sum telemetry.dump telemetry-roles.sql > backup.sha256
```

恢复使用独立实例。按原实例的初始管理员名 `telemetrypg` 执行 `initdb`。角色脚本会尝试创建该角色，回放前只移除这一条重复的 `CREATE ROLE`，保留后续角色属性和授权。下例在恢复机上执行，`RESTORE_SOCKET`、`RESTORE_PORT` 为恢复实例的专用套接字和端口。

```sh
sha256sum -c backup.sha256
test "$(grep -cx 'CREATE ROLE telemetrypg;' telemetry-roles.sql)" -eq 1
sed '/^CREATE ROLE telemetrypg;$/d' telemetry-roles.sql |
  sudo -u telemetrypg "$PG_BIN/psql" -X -v ON_ERROR_STOP=1 -h "$RESTORE_SOCKET" -p "$RESTORE_PORT" -d postgres
sudo -u telemetrypg "$PG_BIN/createdb" -h "$RESTORE_SOCKET" -p "$RESTORE_PORT" telemetry
sudo -u telemetrypg "$PG_BIN/pg_restore" --exit-on-error --single-transaction \
  -h "$RESTORE_SOCKET" -p "$RESTORE_PORT" -d telemetry < telemetry.dump
```

重新设置登录密码，按第 5 节分配数据库 CONNECT 权限，撤回 PUBLIC 的数据库访问，然后用应用读回已知事件。角色备份已排除密码，密码从秘密管理系统取回。

首次发布失败时，撤回 Telemetry 的入口配置，停止本项目容器，保留数据库、日志和工件。

升级失败且上一版本的 Collector、Query API 和 Maintainer 已验证兼容当前数据库时，保留已应用的数据库迁移和入口限制。先在候选目录停止 Worker，再在上一版本目录仅启动这三个服务。将 `PREVIOUS_RELEASE_DIR` 设置为上一版本的发布目录。沿用每个目录实际使用的 env 文件。

```sh
set -eu
docker compose --env-file release.env -f compose.yml stop worker
cd "$PREVIOUS_RELEASE_DIR"
docker compose --env-file release.env -f compose.yml up -d --no-build --pull never \
  --wait --wait-timeout 90 collector query-api maintainer
running_worker=$(docker compose --env-file release.env -f compose.yml ps --status running -q worker)
test -z "$running_worker"
```

回退后重新验证就绪、授权写入与查询和既有站点。事件触发型告警继续进入数据库队列，投递与阈值评估暂停。待具备来源隔离的版本就绪后，按升级流程恢复 Worker，核对来源隔离、投递失败数和队列积压。有模式不兼容或数据损伤时先停流，在独立实例恢复并核对缺失事件，再决定迁移或切回。

同机操作只针对 `oneaster-telemetry` 项目、专用 PostgreSQL 单元和专用代理站点。保留至少上一版镜像和配置。避免全局 Docker 清理、重启共享数据库或把整个备份覆盖回现有库。
