# 本地埋点验收

在仓库根目录执行 `bun install --frozen-lockfile` 后运行 `bun run lab`。使用普通系统用户，确保本机 PostgreSQL 的 `initdb`、`pg_ctl` 在 PATH 中，或指定 `TELEMETRY_PG_BIN` 为它们所在的目录。等待终端打印地址，打开窗口 A，点右上角的「打开窗口 B」。每次启动使用独立的临时 PostgreSQL、项目、服务端凭据和本机随机端口，不读取业务库连接。按 Ctrl+C 停止并删除本次临时数据。

只在受信任的开发机使用，切勿映射到公网或输入真实用户数据。页面按测试用户和会话过滤，任何能访问该站点的本机用户都能查看整个测试项目。使用两个同源标签页时，设备 ID 共享，会话 ID 各自独立。首个 `page_viewed` 在设置用户前由 SDK 自动发送，后续会话分别使用 `lab_alpha` 和 `lab_beta`。

1. 保持图形预览可见至少一半，连续 300 毫秒后查看 `element_expose`。展开记录核对 `rule_id=artwork`、`visible_ratio` 和 `duration_ms`。同一规则版本在当前页面只对该元素上报一次。切换样式不会重新创建预览元素。若错过首轮读取，点「刷新」。
2. 选择样式并生成作品。查看 `model_selected`、`generation_submitted`、`generation_succeeded`、`api_request_completed` 和两个 Span。图形在本地生成，无需模型服务。切换「作品记录」与「生成台」可检查 `page_leave` 和 `page_viewed`。
3. 点击「同意并开始录制」后触发测试错误，页面会收到预期的 HTTP 422。停止录制并展开 `runtime.error`，点击「定位到错误发生时刻」。可查看图形工坊公开的页面文字、作品图片与操作轨迹，账号和入库记录不公开。定位依据浏览器时钟。
4. 切换「当前会话」和「全部窗口」比较两个会话。点击分类可筛选，再点一次取消。记录由 Query API 在操作后、返回标签页或手动刷新时读取。每类查询最多读取 1000 条，回放列表最多 100 段，超出时页面提示只显示部分记录。

`bun run test:reporting` 包含验收页的 Chromium 端到端检查。验收程序使用仓库测试配置，不进入生产构建。

## 页面查询数值验收

在仓库根目录运行 `bun --no-env-file tests/lab/operating.ts`，自动建立并关闭临时数据库，核对三个窗口的浏览次数、主体数、累计时长、覆盖率和单账号旅程。切换 288 次浏览的历史报告并核对过期清理。另以 10,000 个注册账号、5,000 笔成交、1,000 笔退款及 1,000 条重复退款核对 7 天 LTV 和确认日净额。每组输出首请求与重复测量分位数。参见[运行范围与样例结果](../../docs/implementation/OPERATIONS-PLATFORM.md)。
