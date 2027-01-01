# 用户行为回放

从一条前端错误或事件取出 `session_id`，可以找到同一浏览器会话的录制。播放器用脱敏界面或布局轮廓、指针轨迹、点击位置、滚动、切页和前后台切换还原操作顺序。可拖动进度、变速、暂停和点击时间线跳转。录制默认关闭，历史事件无法补录。

## 开启指定站点

1. 完成下方数据库迁移。为项目的 `browser_keys` 中指定条目设置 `allow_replay: true`，核对 `environment`、`service` 和允许的 `origins`。数据库配置模式也可以由管理员通过以下命令新建浏览器标识。将示例域名换成实际站点。
2. 使用 [CLI 凭证配置](../packages/cli/README.md) 连接 Query API。给查看者授予 `read:replays`，给负责删除的人员授予 `delete:replays`，分别限制可用环境和服务。普通事件、错误和 Trace 的读取权限不包含回放。
3. 前端只使用公开的浏览器标识。反向代理需将同一路径前缀下的 `/v1/ingest/replay` 转给 Collector，保留浏览器的 Origin 并支持 OPTIONS。管理和读取凭证仅供受信任的工具使用。

```sh
bun packages/cli/src/main.ts keys create-browser --project "$PROJECT_ID" \
  --environment production --service web --origins https://app.example.com --allow_replay true
```

## 选择录制内容

默认开启回放后只记录布局轮廓和操作。要看到按钮文字、商品图和页面变化，先在同一个浏览器标识上设置 `allow_replay: true` 和 `allow_visual_replay: true`。通过 CLI 创建时，在上方命令末尾加上 `--allow_visual_replay true`。没有界面权限的标识上传含画面的分片会收到 403。

向用户说明并征得界面录制同意后，才在下方启动参数中加上 `visual: true`。用 `data-telemetry-replay="public"` 标明经过审查的公开区域。授权覆盖其后代和后续动态内容，表单和敏感标记始终优先。未经标记的文字与图片会被遮挡。请勿将整个页面、个人资料、聊天或用户上传内容标为公开。图片内容和业务标识无法靠自动过滤可靠识别。

```html
<article data-telemetry-replay="public">
  <img src="/covers/mountain.jpg" alt="山间来信" />
  <h1>山间来信</h1>
  <span data-telemetry-mask>会员信息</span>
  <button>提交预订</button>
</article>
```

SDK 在本地按可见布局、颜色和字体绘制采样画面，包含已加载的公开同源图片。播放器无需访问原站。界面回放不录制系统屏幕，复杂叠层、变换、动画和快速切换可能与原页面有差异。内嵌文档、视频、画布和内联 SVG 内容不绘制。每张画面长边最多 1600 像素，最多 786432 像素，按需降低质量和分辨率。编码会占用主线程，试点时请检查目标设备的长任务和交互延迟。布局帧的可选 `webp` 字段存放最长 28672 字符的 Base64 静态 WebP，SDK 此时发送空的 `boxes`。浏览器不支持编码、绘制失败或仍然超限时退回布局轮廓。只有轮廓的记录无法补出当时的界面。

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
- 撤回同意时立即调用 `recording.revoke()`。它停止监听，取消发送并丢弃缓存。身份或会话变化、停用和关闭客户端也会终止录制。即使未启用自动页面追踪，`journeyFetch` 刷新会话时也执行这项检查。已送达或正在服务端提交的数据可能仍然存在，需要另行删除。
- 录制不上传 HTML、输入值、按键、DOM 属性或请求响应正文。界面帧可包含公开区域显示的文字与图像。表单、可编辑区域和内嵌文档会跳过。在其他敏感区域的容器加 `data-telemetry-ignore`、`data-telemetry-mask` 或 `data-telemetry-sensitive`。独立的事件和日志配置仍需单独控制。
- 页面布局为采样的可见区域，界面模式最多检查 800 个子节点，轮廓模式最多遍历 800 个元素并记录 160 个框。默认移动间隔 50 毫秒，布局变化合并间隔 250 毫秒，发送间隔 5 秒。页面刷新或离开时尽力结束，浏览器强制退出可能丢失末尾数据。跨文档导航需在新页面重新决定是否启动。

## 从会话定位并离线播放

将 `SESSION_ID` 设为事件或错误中的会话 UUID。也可去掉该筛选项直接查最近录制，或用 `--user_id` 精确查录制时提供的用户标识。将结果中目标条目的 `replay_id` 赋给 `REPLAY_ID`。

```sh
bun packages/cli/src/main.ts replays list --environment production --service web --session_id "$SESSION_ID"
bun packages/cli/src/main.ts replays play --environment production --service web \
  --id "$REPLAY_ID" --out "$HOME/replay-$REPLAY_ID.html"
```

用浏览器打开生成的文件即可离线播放。文件包含录制的画面或轮廓以及操作，省去录制、会话、设备和用户标识字段。画面、布局和时序可能敏感，请保存在私有目录。CLI 以 `0600` 权限新建文件，拒绝覆盖。下载期间记录发生变化会中止导出。缺少结束帧的稳定快照会显示“未结束”。

## HTTP 契约和数据管理

| 方法与路径               | 规则                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /v1/ingest/replay` | 浏览器 JSON，不带查询参数、Cookie 或 Authorization。严格校验来源、浏览器标识、环境、服务及[帧协议](../packages/protocol/src/replay.ts)。按请求、项目和 IP 限流。                                 |
| `GET /v1/replays`        | 必填 `environment` 和 `service`。可按 `session_id`、`user_id` 精确筛选，或用 `account_id` 解析账号归属。按首次接收时间和 ID 倒序。`limit` 默认 25，最多 100，将 `next_after` 传给 `after` 续页。 |
| `GET /v1/replays/locate` | 按 `environment`、`service`、`error_id` 定位录制。需要同时具备错误和回放读取权限，详见[定位结果](ACTIVITY.md)。                                                                                  |
| `GET /v1/replays/:id`    | 必填相同范围。按序返回摘要和最多 16 片，将非空的 `next_after_seq` 传给 `after_seq` 续页。`replays get` 读取单页。                                                                                |
| `DELETE /v1/replays/:id` | 必填相同范围。删除内容和身份字段，保留该范围内的录制 ID 及到期时间，阻止旧分片重新写入。                                                                                                         |

回放与同一访问的事件必须使用一致的设备标识和会话 UUID。若提供设备标识，只能使用 UUID 或 64 位小写十六进制的匿名设备摘要，不能通过此字段传入账号或业务凭据。

同一录制按零起始序号顺序提交，时间为从录制开始算起的整数毫秒。首帧为零时刻布局，结束帧只能出现在末尾。每片最多 32 KiB 和 64 帧，内存队列至多 8 片。达到 30 分钟、512 片或队列上限时自动结束。成功响应包含 `replay_id`、`seq` 和 `status`，首次存储为 `stored`，相同内容重试为 `already_present`。冲突、跳号或时间倒退返回 409，删除后在原保留期内重传返回 410。禁止复用录制 ID。

回放独立存储，不参与业务事件和活跃用户计数。列表、明细和删除均记录审计。保留期从第一片接收时算起，取 7 天和 `retention.event_days` 中较短者，到期立即停止展示。`bun run db:maintain` 清理过期记录。账号遗忘覆盖关联的录制，详见[存储规则](../packages/storage-postgres/README.md#session-replay-persistence)。

删除单段录制前先停止上报并排空在途请求。执行 `bun packages/cli/src/main.ts replays delete --environment production --service web --id "$REPLAY_ID"`，再清理已导出的本地文件。

## 部署与回退

备份并在测试库演练。停止流量并排空所有实例，执行 `bun run db:migrate`，切换到匹配版本，确认服务就绪并安排维护。迁移会检查现有审计记录，需留出相应时间。无双写窗口。先在单站点核对确认数、失败数、分片大小、请求时延、存储增长、查看权限、删除和过期清理，再扩大范围。

回退时先停录、撤销相关权限并排空请求。迁移失败会回滚事务。切换后若已有写入或删除，保留清理与遗忘逻辑并向前修复。仅在尚无新增写入或删除时使用切换前的数据库备份。

已具备回放表的站点无需为界面帧变更表结构。先更新读取端、播放器、配置服务和全部采集实例，再开启站点权限及 SDK 选项。分片只写一份，按帧播放。试点期间核对 403、丢帧、分片大小、页面响应和敏感内容遮挡。异常时立即撤销录制，移除 SDK 选项与站点界面权限。保留读取和删除能力，直到含画面的分片全部过期清理或删除后再回退读取端。

## 从账号与错误定位

使用 [统一行为分析](ACTIVITY.md) 中的 `--account_id` 解析当前账号归属，或使用 `--error_id` 从浏览器错误定位播放时间。首片可带 `started_at`，采用浏览器 UTC 毫秒时间。未提供时仍可按录制 ID 查看。

布局方框的可选字段 tone 表示量化至 64 色的纯色背景，radius 为限制在 0 到 64 的圆角像素，fixed 标记固定定位。管理台和 CLI 播放器使用这些几何信息并兼容缺失样式的录制。管理台与离线播放器可按点击与切页跳转。选中切页时优先定位到该页首次采集的画面，遇到下一次导航或页面隐藏则停在切页时刻。轮廓帧不包含样式表、背景图、正文或输入值。
