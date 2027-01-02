# Telemetry 单机部署

一台 Linux amd64 服务器运行 Collector、Query API、Worker 和一个专用的宿主机 PostgreSQL 实例。原生包用 systemd 管理三个应用进程，Docker 包用 Compose 管理三个应用容器。两种包都用 systemd 管理 PostgreSQL、维护和备份定时任务。每台主机只管理一套实例。主机和数据库都是单点，跨可用区方案见[生产运维手册](OPERATIONS.md)。

## 下载已发布的独立包

从 [GitHub Releases](https://github.com/renxqoo/telemetry/releases/latest) 下载最新的 [Linux amd64 原生包](https://github.com/renxqoo/telemetry/releases/latest/download/telemetry-linux-amd64.tar.gz) 和 [SHA-256 校验文件](https://github.com/renxqoo/telemetry/releases/latest/download/telemetry-linux-amd64.tar.gz.sha256)。可直接跳到[校验与解压](#校验与解压)。

GitHub Actions 从仓库根目录 [package.json](../package.json) 的 `version` 读取版本号。例如 `0.1.0` 对应标签 `v0.1.0` 和标题 `Telemetry v0.1.0`。只有 `main` 最新提交通过 CI 和原生包冒烟检查后才会发布。拉取请求和其他分支只做验证。

发布新包前更新根目录的版本号。后续提交沿用已发布版本时，CI 继续验证，保留原标签及下载文件。预发布版本（如 `0.2.0-rc.1`）不会替换最新稳定版。固定版本或回退时，从[版本列表](https://github.com/renxqoo/telemetry/releases)选择同一标签下的安装包和校验文件。

## 生成原生独立包

在仓库根目录用 Bun 和 tar 构建。构建机可以是 macOS 或 Linux，构建和运行都不需要 Docker。

```sh
bun install --frozen-lockfile
bun run build:native
```

默认输出 `artifacts/native/telemetry-linux-amd64.tar.gz` 和同目录的 `telemetry-linux-amd64.tar.gz.sha256`。每次构建会替换这两个同名文件。用 `bun run build:native artifacts/release-001` 指定独立输出目录。

构建程序从 npm 下载固定版本的 `@oven/bun-linux-x64`，校验下载包和 Linux x64 Bun 1.4.5 二进制的 SHA-256。依赖安装完成后，离线构建可提供同一版本的 Linux 可执行文件，仍会校验摘要。

```sh
TELEMETRY_BUN_LINUX_AMD64=/path/to/linux-x64/bun bun run build:native
```

```text
telemetry-linux-amd64.tar.gz
├── telemetry
├── telemetry.yaml
├── bin/bun
├── dist/
│   ├── apps/
│   ├── scripts/
│   └── ops/
└── SHA256SUMS
```

## 校验与解压

`dist` 只包含三个应用、迁移、维护、初始化、探针和管理程序。将压缩包和相邻的 `.sha256` 文件通过可信渠道交付给目标机。先核实发布来源，校验压缩包后解压到新的、仅管理员可写的目录。以下命令从两个文件所在的目录执行。

```sh
sha256sum -c telemetry-linux-amd64.tar.gz.sha256
mkdir -m 700 telemetry-release
tar -xzf telemetry-linux-amd64.tar.gz -C telemetry-release
cd telemetry-release
sha256sum -c SHA256SUMS
```

## 生成 Docker 包

需要使用容器时，在安装了 Bun 和支持 Linux amd64 的 Docker 的构建机上执行以下命令。输出目录必须是新目录。

```sh
bun install --frozen-lockfile
bun run build:standalone artifacts/standalone-release
```

将整个目录交付给目标机，保留可执行权限，放到仅管理员可写的独立发布目录。在该目录执行 `sha256sum -c SHA256SUMS`。此包另含应用镜像、Compose 配置和镜像清单。

### 带项目报表和管理端前缀的 Docker 包

在干净的 Git 检出目录构建。设置 `TELEMETRY_PROJECT_REPORTS` 时沿用查询服务的 JSON 数组格式。每条绑定包括 `project_id`、`environment` 和构建机上受信任的独立 ES 模块绝对路径 `module`。构建时会执行模块以检查导出，只接受已审核产物。模块按内容摘要写入只读镜像，Compose 将镜像内路径绑定到查询服务。上线前核对镜像提交标签、模块 SHA-256、目标项目和环境。升级时再次传入完整绑定，省略即生成不含报表的包。

当代理对外使用 `/api/v1/` 时，构建前设置 `VITE_TELEMETRY_API_PREFIX=/api`。直接使用 `/v1/` 时省略。使用 DB-IP 数据时设置 `VITE_TELEMETRY_DBIP=true` 显示署名。两项均在构建时确定。下方命令从受保护的绑定文件构建发布目录。

```sh
export TELEMETRY_PROJECT_REPORTS="$(cat "$REPORT_BINDINGS")"
bun run build:standalone "$RELEASE_DIR"
```

## 首次安装

两种包都需要 Linux amd64、systemd、原生 PostgreSQL 服务端和客户端工具、util-linux 的 `flock` 与 `runuser`、`useradd`、`getent` 和 `sha256sum`。服务器无需全局安装 Bun、仓库依赖或前端。原生包使用 glibc 版 Bun，需要 `systemd-run`、`journalctl` 和支持 `DynamicUser` 的 systemd。Docker 包还需要已启用开机启动的 Docker Engine 和支持 `up --wait` 的 Docker Compose。

在解压后的发布目录编辑 [telemetry.yaml](../ops/production/telemetry.yaml)，确认 `database.bin` 对应本机 PostgreSQL 工具目录，默认是 `/usr/lib/postgresql/17/bin`。按实际环境设置端口、浏览器来源、对外采集和查询地址。可编辑的 YAML 不计入包内 `SHA256SUMS`，原生包外层摘要覆盖完整归档。

```sh
sudo ./telemetry doctor
sudo ./telemetry install
sudo ./telemetry status
sudo ./telemetry doctor
```

`doctor` 在安装前核对运行工具、服务管理器和可用资源。另行核对本机端口、数据目录、磁盘余量、备份去向和反向代理。应用默认只监听 `127.0.0.1:4320–4322`，数据库只监听 `127.0.0.1:55432` 和专用 Unix 套接字。不要对公网开放这些端口。

`install` 校验工件，创建 `telemetrypg` 系统用户、`oneaster-telemetry-pg.service` 及 `/var/lib/oneaster-telemetry-pg/data`。通过本机 peer 身份执行初始化和迁移，运行时使用独立 SCRAM 账号。原生包使用 `oneaster-telemetry-collector.service`、`oneaster-telemetry-query-api.service` 和 `oneaster-telemetry-worker.service`，由 systemd 使用动态用户和各自的私有环境文件运行。Docker 包加载镜像并核对 ID 和平台。

初始化包含默认项目和 `production`、`staging` 两个环境。服务就绪后会向 production 的 api 服务写入一条真实的 `deploy.probe` 事件，按同一 ID 查回，输出 `telemetry_probe_success 1` 并启用定时器。严格事件目录要保留此事件和探针的读写权限。

首次执行前遇到已有同名服务、项目、数据库目录或手工配置时，先核实归属。安装程序拒绝自动接管未标记的实例。不要将其他项目或已有业务 PostgreSQL 集群指向这些路径。不同安装之间不共享运行账号或数据库。

## 一份配置

安装后只编辑 `/opt/oneaster-telemetry/telemetry.yaml`。发布包内的配置只在首次导入时使用。修改后用当前版本的 `upgrade` 应用，按升级流程备份和短暂停服。单独执行 `restart` 使用已生效的配置。自动生成的 env 和运行快照按版本保存在 `releases/` 中，不手工修改。

| 配置项                                                       | 行为                                                                                                                                                                             |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server.collector_port`、`query_port`、`worker_port`         | 三个应用端口必须与数据库端口互不重复，范围 1024–65535。                                                                                                                          |
| `server.public_endpoint`、`query_endpoint`、`browser_origin` | 首次初始化用的采集和查询根地址、浏览器来源。外部地址使用 HTTPS。省略两个端点时使用本机回环地址。初始化后通过控制面维护业务配置。采集端点使用默认地址时不允许单独修改其监听端口。 |
| `database.bin`、`host`、`port`、`name`                       | 专用 PostgreSQL 的二进制目录、回环地址、端口和库名。原地升级不切换实例。                                                                                                         |
| `resources.preset`                                           | `auto` 根据可用逻辑 CPU 和 Linux MemAvailable 选择，可显式设为 `small`、`standard`、`large`。启动不会按瞬时负载动态调档。                                                        |
| `maintenance.interval`                                       | 1–59min 或 1–24h，例如 `30min`、`1h`。定时器启用 5 分钟后首次维护，随后从任务结束开始计时。                                                                                      |
| `backup.enabled`、`schedule`、`retention_days`、`directory`  | 默认每天按服务器时间 02:00 备份，保留 7 天。备份目录应为 root 持有的专用绝对路径。关闭自动备份仍保留手动备份和升级前备份。                                                       |

| 档位     | 自动选择条件                   | 三服务内存上限，按采集、查询、Worker 排序 | 每服务 CPU 上限 | 主连接池   |
| -------- | ------------------------------ | ----------------------------------------- | --------------- | ---------- |
| small    | 未达到更高档                   | 384 / 384 / 256 MiB                       | 1 核            | 4 / 2 / 2  |
| standard | 至少 4 核且可用内存达到 6 GiB  | 768 / 768 / 512 MiB                       | 1 核            | 8 / 4 / 2  |
| large    | 至少 8 核且可用内存达到 12 GiB | 1536 / 1536 / 1024 MiB                    | 2 核            | 16 / 8 / 4 |

优先选符合条件的最高档。启用新配置时，可用内存至少要覆盖三个应用上限再加 1 GiB。单机首次获取连接时为初始化和建立连接合计预留最多 2 秒，仍受调用总截止时间约束。普通借用继续使用原有的连接池等待上限。各服务另有 2 个清理连接，维护任务的内存上限为 256 MiB。预算不保证实际吞吐量，需为 PostgreSQL、备份和系统留出余量。小规格可先在 2 核 4 GiB 的隔离主机上做混合负载和故障演练，观察峰值内存、CPU、P99、503、告警积压、磁盘增长和恢复时间。

`/opt/oneaster-telemetry/credentials.json` 仅供管理员保管。项目 ID 和浏览器公钥对应 `seed.projectId`、`seed.browserKey`。服务端写入令牌由 `writer.` 拼接 `seed.writeSecret`，操作令牌由 `operator.` 拼接 `seed.operatorSecret`。管理员凭据、游标签名材料、数据库密码与服务端凭据不得交给浏览器。单独加密备份配置和凭据。重复执行同包 `install` 会检查服务并再次写入探针，保留已有数据和身份。凭据丢失或无效时先从可信备份恢复，避免删库重装。

## 日常运维

在 `/opt/oneaster-telemetry/current` 目录运行，或使用入口的绝对路径。所有命令都使用同一把宿主机文件锁，最长等待 300 秒。

| 命令                                          | 作用                                                             |
| --------------------------------------------- | ---------------------------------------------------------------- |
| `sudo ./telemetry status`                     | 查看活动版本、资源档位、应用状态和定时器。                       |
| `sudo ./telemetry doctor`                     | 核对数据库身份、三个服务的就绪状态、已启用定时器和最近执行结果。 |
| `sudo ./telemetry logs`                       | 查看应用最近 100 行日志。                                        |
| `sudo ./telemetry stop`                       | 停止单机定时任务和应用，保留 PostgreSQL 与全部数据。             |
| `sudo ./telemetry start`                      | 启动应用、等待就绪并恢复定时器。                                 |
| `sudo ./telemetry restart`                    | 按当前生效配置重启三个应用。                                     |
| `sudo ./telemetry maintain`                   | 手动执行一次维护，核对 `acquired` 和清理结果。                   |
| `sudo ./telemetry backup`                     | 写入独立归档目录并打印路径。                                     |
| `sudo ./telemetry restore /绝对路径/归档目录` | 恢复到隔离副本、验证后停止副本并打印数据目录。                   |

原生包的应用退出后由 systemd 重启，维护任务使用临时 systemd 单元。Docker 包按 `unless-stopped` 策略重启异常退出的应用。PostgreSQL 与定时器由 systemd 管理。维护和备份任务失败后隔 30 秒重试，5 分钟内最多启动 3 次。用 `journalctl -u oneaster-telemetry-maintain.service` 和 `journalctl -u oneaster-telemetry-backup.service` 查看记录。首次切流前在目标机演练重启并重新执行 `doctor`。

## 升级已有实例

以下命令用于本工具管理的单机实例。在独立环境先验证候选包、迁移用时、回退和备份恢复。不要同时运行手动维护循环和本工具的定时器。需要迁入手工部署的数据时，保留原实例，单独规划导入、身份核对与切流，不直接执行覆盖式安装。

下载或自行构建相同部署类型的新包，校验后在新包目录执行 `sudo ./telemetry upgrade`。该命令读取本地包，不会联网拉取新版本。原生和 Docker 包不可相互覆盖升级。工具加载并校验候选版本、备份数据库、停应用、迁移、按档位授权，等待三个服务健康并执行真实读写探针，再激活版本和定时器。升级有停写窗口，迁移中的单条 SQL 有 30 秒期限。完成后执行 `doctor`，核对已知历史事件、浏览器与服务端错误的告警来源、投递失败率和队列积压。确认无误后保留上一个可恢复的发布包与配置，Docker 部署还要保留镜像。

命令中断时先查 `status` 和 `logs`。有未完成标记时用原包和原配置重试，避免编辑内部标记。已经开始迁移后，只有迁移程序摘要一致的版本才允许自动回退。失败时应核对恢复结果，原升级命令依然返回失败。若无法证明兼容，应用暂停，先核查数据库和备份。

需要手动回退时执行 `sudo ./telemetry rollback`，仅允许回到迁移程序摘要相同的上一个受管发布。回退应用与运行快照，保留数据库，不执行逆向迁移。用户配置文件保留原内容，`doctor` 会提示未应用的修改。来源隔离等业务约束仍需在发布前验证。升级和回退均不更改已有站点、域名或代理路由。

### 项目查询函数迁移与逆向演练

从 38 个参数切换到 42 个参数时，保留已验证的上个完整包、报表模块、目录和配置。先运行 `telemetry backup` 和 `telemetry restore` 验证隔离副本。在原实例用数据库管理员通过本机连接运行以下命令。`PSQL` 指向本机版本对应的 psql，`DATABASE` 选择已核对的数据库，`BACKUP` 是仅管理员可访问的独立目录。先在隔离库用同样步骤生成该副本专用的回退脚本，实测升级、重跑、回退、再升级。

```sh
set -eu
umask 077
"$PSQL" -XqAt -v ON_ERROR_STOP=1 -d "$DATABASE" -f ops/production/prepare-query-rollback.sql > "$BACKUP/query.sql.tmp"
test -s "$BACKUP/query.sql.tmp"
mv "$BACKUP/query.sql.tmp" "$BACKUP/query.sql"
(cd "$BACKUP" && sha256sum query.sql > query.sha256)
```

[生成脚本](../ops/production/prepare-query-rollback.sql) 只读取目录。签名、所有者、执行授权或索引状态不符合预期时停止。核对升级前后的结构差异仅涉及查询函数与提前入库索引，再允许执行专用逆向步骤。成功切换后检查函数签名唯一、三个服务就绪、写入回查、已发布报表与固定窗口统计。

如需回退已完成的升级，先暂停依赖新版的业务发布，用当前 `telemetry stop` 停应用及定时器，核实没有未完成的部署。执行以下命令，随后从保留的上个完整包执行 `telemetry upgrade` 和 `telemetry doctor`，复核报表和接收回查。

```sh
(cd "$BACKUP" && sha256sum -c query.sha256)
"$PSQL" -X -v ON_ERROR_STOP=1 -d "$DATABASE" -f "$BACKUP/query.sql"
```

逆向脚本按集群、数据库、参数与授权核验当前状态，在同一事务恢复原函数、授权并移除新增索引。脚本执行失败时保留停止状态，核对差异。存在未完成标记时按上文用原包重试。保留故障期间新增的原始记录，禁止用升级前的整库快照覆盖在线库。

## 备份和恢复

每份归档包含 `database.dump`、不含密码的 `roles.sql` 和记录实例身份、时间、校验和及控制面摘要的 `manifest.json`。备份先写临时目录，校验后发布。成功后只清理同一实例、同一库且校验通过的过期归档。主机本地的副本无法应对整机损毁，正式接入前需将归档及独立保管的凭据复制到异机存储。需要时间点恢复时，另行配置 WAL 归档并演练。

`restore` 仅使用可信归档。工具校验文件、在 `/var/lib/oneaster-telemetry-pg/restore-*/` 下新建仅监听独立套接字的 PostgreSQL，恢复角色和库，核对控制面配置与版本摘要后停止。成功的副本保留供检查，占用额外磁盘。核实已知事件和角色、重新配置登录口令并审批切换后，才能用于实际恢复。命令不会覆盖或切换线上数据库。

## 入口和上线验收

获准后，在当前反向代理中加 Telemetry 自己的站点配置。保留其他站点、证书和路由。Collector 的 HTTPS 域名只转发 `/v1/ingest/browser`、`/v1/ingest/server` 和 `/v1/traces` 到 `127.0.0.1:4320`。浏览器路径保留 CORS 预检。Query API 通过受限 HTTPS 入口或 SSH 隧道访问，转发 `/v1/` 到 `127.0.0.1:4321`。应用继续验证鉴权。需要写入用户画像的业务后端通过受限入口访问 Collector 的 `/v1/profiles/server`。

健康与指标从回环或受控监控侧读取。代理覆盖客户端传入的 `X-Forwarded-For`，并剥离外部提供的 CDN/IP/地理标头，只接收可信上游生成的值。保留 Authorization、Origin、Content-Type 和 `X-OneAster-Environment`。在入口按真实客户端 IP 限制浏览器采集的请求速率和并发，应用在解析请求体前按 IP 和 Origin 限制浏览器请求数，并按 IP 和项目限制事件数。公开浏览器事件可由客户端构造，需要可信来源的指标可在分析查询中限定 `source=server`，或使用只接收服务端采集的服务。告警默认只使用经过认证的服务端信号。Worker 出站只允许必要目的地，封锁内部、回环和链路本地网段。请求体上限须覆盖已启用的应用入口限制。使用当前代理的原生命令校验配置，再 reload。

上线验收包含正式域名的 DNS 和证书校验、授权写入和按 ID 查回、匿名查询返回 401、公开入口的 /ready 与 /metrics 不可访问，以及既有站点状态对照。写入测试使用专用验收事件。通过后再切 SDK 或业务流量。

## 浏览器地域解析

采集器可使用可信反向代理提供的地域，也可用本地 GeoIP City 数据库解析客户端地址。两者都不需要浏览器 SDK 上报 IP。没有配置数据源时仍可正常采集，历史缺失地域无法从平台回填。

1. 确认采集器的直接上游与项目所在配置的 `trusted_proxies` 一致。只信任受控的代理地址。公网入口覆盖 `X-Forwarded-For`，逐跳保留可校验的来源链，清除客户端自带的 `CF-Connecting-IP`、`X-Real-IP` 以及 Cloudflare、Vercel、CloudFront、`X-Geo-*` 地域头。使用 CDN 时仅转发经过来源验证的地域信息，例如 `CF-IPCountry`、`CF-Region-Code`、`CF-IPCity`。
2. 使用本地查询时自行准备有使用许可的 City MMDB 常规文件，大小不超过 256 MiB，放在服务可以读取的目录。将 `geoip_db_path: /etc/telemetry/GeoLite2-City.mmdb` 加到 `telemetry.yaml` 的 `server` 节点，按实际绝对路径填写。原生服务直接读取，单机 Docker 包只向采集器只读挂载。首次安装或按升级流程应用，更新库后重新加载采集器，替换挂载文件时重新创建容器。库文件不可用会导致配置了该文件的采集器启动失败。
3. 用浏览器从已知出口访问，先用 `/v1/ingest/browser?dry_run=true` 核对 `projected_events` 的地域，再检查新事件的 `context.geo_resolution`、质量巡检的自动解析成功率及未解析原因。核对多个出口，避免全部解析为代理机房。IP 只参与请求处理和本地查询，地域功能不记录原始地址，也不调用外部定位服务。

一次升级窗口内完成切换，无需数据迁移。回退时移除可选配置，按升级流程重新应用，必要时恢复前一发布包与对应配置。保留对可信代理的来源校验。

## 历史页面 URL 修复

还原规则由接入项目维护，先核对允许的来源、路由模板、语言和公开内容标识。只用同一次浏览的唯一证据，禁止根据相邻时间、同一用户或点击目标猜测。使用协议的 `publicPageUrl` 校验，不写入查询参数、片段、用户标识或私有路径。先备份，再按项目、环境、服务、来源、版本和时间限定范围，预览计划并在事务内复核原记录与更新数。只更新未标记且缺少 URL 的事件，保持事件标识、去重凭据、时间、属性和已有地址不变。

服务端历史维护标记 `context.page_url_resolution` 的 `backfilled` 必须伴随有效的 `page_url`，`insufficient_evidence` 表示证据不足，`restricted` 表示路径受限。后两种没有 URL。采集接口不接受该标记。核对各分组数量和重复执行时的零变更，必要时按快照恢复对应字段。
