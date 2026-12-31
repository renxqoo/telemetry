# 用户行为回放

从一条前端错误或事件取出 `session_id`，可以找到同一浏览器会话的录制。播放器用页面轮廓、指针轨迹、点击位置、滚动、切页和前后台切换还原操作顺序。可拖动进度、变速、暂停和点击时间线跳转。录制默认关闭，历史事件无法补录。

## 开启指定站点

1. 完成下方数据库迁移。为项目的 `browser_keys` 中指定条目设置 `allow_replay: true`，核对 `environment`、`service` 和允许的 `origins`。数据库配置模式也可以由管理员通过以下命令新建浏览器标识。将示例域名换成实际站点。
2. 使用 [CLI 凭证配置](../packages/cli/README.md) 连接 Query API。给查看者授予 `read:replays`，给负责删除的人员授予 `delete:replays`，分别限制可用环境和服务。普通事件、错误和 Trace 的读取权限不包含回放。
3. 前端只使用公开的浏览器标识。反向代理需将同一路径前缀下的 `/v1/ingest/replay` 转给 Collector，保留浏览器的 Origin 并支持 OPTIONS。管理和读取凭证仅供受信任的工具使用。

```sh
bun packages/cli/src/main.ts keys create-browser --project "$PROJECT_ID" \
  --environment production --service web --origins https://app.example.com --allow_replay true
```

## 在浏览器中录制

复用现有的 [BrowserClient](../packages/sdk/README.md)。在用户明确选择允许录制后调用 `beginReplay`，按需加载录制模块。动态加载期间也可能撤回授权，因此在启动前再次检查当前选择。一次只为同一客户端启动一段录制。

```ts
import type { BrowserClient } from '@oneaster/telemetry/browser';

async function beginReplay(client: BrowserClient, hasConsent: () => boolean) {
  if (!hasConsent()) return;
  const { startSessionReplay } = await import('@oneaster/telemetry/browser/replay');
  if (hasConsent()) return startSessionReplay(client, { consent: true });
}
```

- 返回对象的 `replayId` 标识本次录制。`client.getIdentity().sessionId` 对应查询的 `session_id`。用户 ID 选用系统内部不透明标识，例如 `user_123`。录制只关联当时的身份，登录前后可以先结束旧录制，再按用户当前意愿开启新录制。
- 正常结束时先 `await recording.stop()`，再切换身份或关闭客户端。`state` 为 `stopped` 表示已收到全部分片的确认，还应查看 `reason` 和 `droppedFrames` 判断是否提前结束或丢帧。`await recording.flush()` 可在录制中发送当前分片。普通事件的 `flush()` 与它独立。
- 撤回同意时立即调用 `recording.revoke()`。它停止监听，取消发送并丢弃缓存。身份或会话变化、停用和关闭客户端也会终止录制。已送达或正在服务端提交的数据可能仍然存在，需要另行删除。
- 不发送网页原文、输入值、键盘内容、URL、DOM 属性、图像、请求或响应正文。表单、可编辑区域和内嵌文档会跳过。在其他敏感区域的容器加 `data-telemetry-ignore`、`data-telemetry-mask` 或 `data-telemetry-sensitive`。独立的事件和日志配置仍需单独控制。
- 页面布局为采样的可见区域，最多遍历 800 个元素并记录 160 个框。默认移动间隔 50 毫秒，布局变化合并间隔 250 毫秒，发送间隔 5 秒。页面刷新或离开时尽力结束，浏览器强制退出可能丢失末尾数据。跨文档导航需在新页面重新决定是否启动。

## 从会话定位并离线播放

将 `SESSION_ID` 设为事件或错误中的会话 UUID。也可去掉该筛选项直接查最近录制，或用 `--user_id` 精确查录制时提供的用户标识。将结果中目标条目的 `replay_id` 赋给 `REPLAY_ID`。

```sh
bun packages/cli/src/main.ts replays list --environment production --service web --session_id "$SESSION_ID"
bun packages/cli/src/main.ts replays play --environment production --service web \
  --id "$REPLAY_ID" --out "$HOME/replay-$REPLAY_ID.html"
```

用浏览器打开生成的文件即可离线播放。文件只包含布局和操作，省去录制、会话、设备和用户标识。布局和时序仍可能敏感，请保存在私有目录。CLI 以 `0600` 权限新建文件，拒绝覆盖。下载期间记录发生变化会中止导出。缺少结束帧的稳定快照会显示“未结束”。

## HTTP 契约和数据管理

| 方法与路径               | 规则                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /v1/ingest/replay` | 浏览器 JSON，不带查询参数、Cookie 或 Authorization。严格校验来源、浏览器标识、环境、服务及[帧协议](../packages/protocol/src/replay.ts)。按请求、项目和 IP 限流。                                 |
| `GET /v1/replays`        | 必填 `environment` 和 `service`。可按 `session_id`、`user_id` 精确筛选，或用 `account_id` 解析账号归属。按首次接收时间和 ID 倒序。`limit` 默认 25，最多 100，将 `next_after` 传给 `after` 续页。 |
| `GET /v1/replays/locate` | 按 `environment`、`service`、`error_id` 定位录制。需要同时具备错误和回放读取权限，详见[定位结果](ACTIVITY.md)。                                                                                  |
| `GET /v1/replays/:id`    | 必填相同范围。按序返回摘要和最多 16 片，将非空的 `next_after_seq` 传给 `after_seq` 续页。`replays get` 读取单页。                                                                                |
| `DELETE /v1/replays/:id` | 必填相同范围。删除内容和身份字段，保留该范围内的录制 ID 及到期时间，阻止旧分片重新写入。                                                                                                         |

同一录制按零起始序号顺序提交，时间为从录制开始算起的整数毫秒。首帧为零时刻布局，结束帧只能出现在末尾。每片最多 32 KiB 和 64 帧，内存队列至多 8 片。达到 30 分钟、512 片或队列上限时自动结束。成功响应包含 `replay_id`、`seq` 和 `status`，首次存储为 `stored`，相同内容重试为 `already_present`。冲突、跳号或时间倒退返回 409，删除后在原保留期内重传返回 410。禁止复用录制 ID。

回放独立存储，不参与业务事件和活跃用户计数。列表、明细和删除均记录审计。保留期从第一片接收时算起，取 7 天和 `retention.event_days` 中较短者，到期立即停止展示。`bun run db:maintain` 清理过期记录。账号遗忘覆盖关联的录制，详见[存储规则](../packages/storage-postgres/README.md#session-replay-persistence)。

删除单段录制前先停止上报并排空在途请求。执行 `bun packages/cli/src/main.ts replays delete --environment production --service web --id "$REPLAY_ID"`，再清理已导出的本地文件。

## 部署与回退

备份并在测试库演练。停止流量并排空所有实例，执行 `bun run db:migrate`，切换到匹配版本，确认服务就绪并安排维护。迁移会检查现有审计记录，需留出相应时间。无双写窗口。先在单站点核对确认数、失败数、分片大小、请求时延、存储增长、查看权限、删除和过期清理，再扩大范围。

回退时先停录、撤销相关权限并排空请求。迁移失败会回滚事务。切换后若已有写入或删除，保留清理与遗忘逻辑并向前修复。仅在尚无新增写入或删除时使用切换前的数据库备份。

## 从账号与错误定位

使用 [统一行为分析](ACTIVITY.md) 中的 `--account_id` 解析当前账号归属，或使用 `--error_id` 从浏览器错误定位播放时间。首片可带 `started_at`，采用浏览器 UTC 毫秒时间。未提供时仍可按录制 ID 查看。

布局方框的可选字段 tone 表示量化至 64 色的纯色背景，radius 为限制在 0 到 64 的圆角像素，fixed 标记固定定位。管理台和 CLI 播放器使用这些几何信息并兼容缺失样式的录制。管理台可按点击与切页时间跳转。布局不包含样式表、背景图、正文或输入值。
