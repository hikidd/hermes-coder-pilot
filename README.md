# CoderPilot

在 Hermes 中向 Coder 工作区派发开发任务，并接收执行结果。

- GitHub 仓库：`hikidd/hermes-coder-pilot`
- Hermes 插件 ID：`coder-pilot`，页面：`/coder-pilot`
- 默认 `main` 的根目录就是可安装的 Hermes 插件，源码与预构建产物同分支。历史 `release` 和 `dist` 分支保留用于兼容旧链接，不再更新。
- 支持查看 Coder 工作区、接入 cc1～cc5 会话、派发任务、读取终端、传递文件，以及显式启动和停止会话。

## 安装

在目标 Hermes profile 的环境中，从默认 `main` 安装并启用：

```sh
hermes plugins install https://github.com/hikidd/hermes-coder-pilot.git
hermes plugins enable coder-pilot
```

默认安装跟踪 Git 分支，不使用独立更新源；若要固定到正式发行版本，可在安装命令中加 `--ref <版本标签或提交 SHA>`。也可下载 GitHub Release 的 `coder-pilot-<版本>.tar.gz` 和 `.sha256`，在同一目录用 `sha256sum -c` 校验后解压到目标 profile 的 `plugins` 目录，使 `plugin.yaml` 位于 `<Hermes home>/plugins/coder-pilot/`，再启用插件。安装不需要运行 `npm install`。

运行需要支持统一插件包和 Desktop SDK 的 Hermes、Node `>=24.9.0` 和宿主提供的 Python Web 依赖。远端工作区需要 Coder Linux Agent、tmux 和现有 cc1～cc5 启动器。Python 桥接的 Unix HTTP 连接池在 `httpx==0.28.1` / `httpcore==1.0.9` 上验证，无法确认对端身份时不会回退到未验证传输。

原生 Windows 网关需在实际运行 Hermes 的 Python 环境中执行 `python -m pip install psutil`。如果网关未从 `PATH` 找到 Node，请将 `HERMES_CODER_NODE` 指向 `node.exe`。Windows 私有核心仅监听 `127.0.0.1` 的临时端口，运行目录需要支持 Windows ACL。

### 从旧插件切换

1. 在同一个 profile 禁用旧 `hermes-coder`，按宿主提示完成卸载或重载。若启用了旧 `coder` 原型，也要先禁用，避免同名工具冲突。不要删除或改写旧安装目录与数据。
2. 安装并启用 `coder-pilot`，打开 `/coder-pilot`，为该 profile 重新登录 Coder。新插件读写 `<Hermes home>/plugin-data/coder-pilot/`，不会自动搬运旧凭据。
3. 用测试工作区核对工作区列表、打开终端、读屏和任务投递，再验收附件。要回退时可禁用新插件并重新启用之前的版本。

桌面侧栏缺失、插件启用和同步问题见 `DESKTOP-TROUBLESHOOTING.md`。

## 连接与数据

- Coder 地址兼容 HTTP 和 HTTPS；公网或跨主机连接建议 HTTPS，HTTP 下 Token 和终端数据未加密。Token 默认只存在后端内存；选择「记住登录」后写到目标 profile 的私有文件，不是加密保险库。
- 采用 Hermes 单机器 owner 模型，按可信 profile 隔离，不提供按网页账号划分的多租户存储。工具接受可信的本机或桌面对话，以及满足下述条件、已获 owner 授权的 Hermes 内置定时任务。终端页面与工具共用同一 profile 的 Coder 登录，关闭查看窗口不结束远端 tmux 会话。
- 插件提供 11 个工具：`coder_list_workspaces`、`coder_list_sessions`、`coder_start_session`、`coder_read_transcript`、`coder_read_output`、`coder_send_task`、`coder_interrupt`、`coder_send_keys`、`coder_stop_session`、`coder_upload_file`、`coder_download_file`。
- Hermes 发往 cc 的附件通过 `https://dump.kidd.one` 传输；上传免 key，受保护的下载链接有效期设为 15 分钟，下载时带 `Authorization: Bearer <密码>`。cc 默认把附件下载到 `/tmp/<原文件名>`。反向下载当前只支持免密服务 URL，写入 Hermes Host 的系统临时目录。插件单文件限制 20 MiB；链接过期不等于本地副本或服务端文件已清理。不要将无权外传的文件上传到文件服务。

## 读取 cc 会话

查看会话内容、长报告或任务结果时，优先使用 `coder_read_transcript`。`coder_read_output` 只用于判断当前终端交互状态，包括输入行、菜单、cursor 和 `inputReady`。

- `coder_read_transcript` 接收 `workspaceId`、`agentId`、`slot`。它使用已有的 Coder 登录，通过短时 Coder PTY 核对当前 tmux 窗格与存活进程，然后只读该会话在 `~/.claude/projects/` 下的 JSONL。Agent 需要 Linux、tmux 和 `python3`。
- 默认从最近 40 条记录开始按顺序返回角色和文本。`limit` 可设为 1～100，`maxBytes` 可设为 1024～32768，默认 16384 字节。指定 `offset: 0` 可从头读。后续传入返回的 `nextOffset`、`nextTextOffset` 和 `sessionId`，即可翻页或接着读同一条长记录。`nextOffset: null` 表示已读至本次可见末尾。
- `totalCount` 统计当前快照中可读的 user、assistant、system 和 attachment 记录。`truncated` 表示本页未覆盖全部内容、工具结果被截短或有记录跳过。`skippedLines` 统计损坏、超长或尚未写完的行。工具调用只返回名称和简短参数，附件只标记记录，文本按不可信数据处理。
- 单个 transcript 上限 128 MiB，单行上限 8 MiB。同槽位换会话后，带上页 `sessionId` 的续读会被拒绝，此时重新查询当前槽位。

## 定时任务（首版）

候选兼容基线为 POSIX 上 git 安装的 Hermes Agent v1.0.4 stable，提交 `3158e0779add50282a6fa69e16e4eb2a26a9a623`。要求 CoderPilot、内置 ticker 和实际执行工具的 gateway 位于同一 Hermes 进程；允许由该 ticker 交给 systemd worker 编排、再回到同一 gateway 执行的路径，不支持独立 gateway/插件宿主内无法传递快照的调用、外部调度 provider、系统 cron、立即运行或委派子代理。插件只在核对宿主关键源码后安装只读观察器；若无法核实调度器领取的定义与 gateway 冻结的定义，不会放行，也不回退到交互身份。

1. 在目标 Hermes profile 预先登录 Coder。使用 Hermes 原生任务管理准备一条由内置 ticker 按时触发的任务，保持 `deliver: local`，`failure_deliver` 留空或设为 `local`，`enabled_toolsets` 只包含 `coder-pilot` 与 `no_mcp`。不使用脚本、监控、skills、工作目录、上游任务上下文或现有会话。任务必须处于可运行状态才能预览并授权；在授权之前，即使到点也不能调用 Coder。
2. 使用同一 profile 的 **Hermes 已认证管理客户端**调用下表 API。预览返回当前定义和 `jobVersion`，由 owner 核对后才提交授权。这些不是 `coder_*` 模型工具，不能通过任务提示词批准。首版只提供管理 API，不新增定时授权面板；认证沿用插件 REST 客户端，不在请求体传入 profile、owner、Token 或运行身份。

| 方法 | 路径（基于 `/api/plugins/coder-pilot`） | 请求体 |
| --- | --- | --- |
| `POST` | `/cron/preview` | `{"jobId":"<Hermes 任务 ID>"}` |
| `POST` | `/cron/grant` | 单目标：`jobId`、`jobVersion`、`workspaceId`、`agentId`、`slot`、`tools`，`scope` 可省略或为 `single-target`；全权巡检：`jobId`、`jobVersion`、`"scope":"patrol"`，不传目标或 `tools` |
| `GET` | `/cron/grants` | 无；列出当前 profile 的授权，含 `scope` 和 `tools` |
| `POST` | `/cron/revoke` | `{"jobId":"<Hermes 任务 ID>"}`；撤销该任务的当前授权，列表随即移除该项 |

- **`single-target`（默认）：** 固定一个工作区、Agent 和整数槽位 `1`～`5`。只能从 `coder_start_session`、`coder_read_output`、`coder_send_task`、`coder_read_transcript` 逐项选择。派发前先读取普通输入框，使用 `inputCursor` 和 `inputMode: prompt`，不能代答权限菜单。同一目标的后台派发操作加锁，每个计划批次最多尝试启动一次、派发一次；重启或中断后未确认的记录保持 `unknown`。升级前保存的授权仍是 `single-target`。
- **`patrol`（全权）：** 对当前 profile 的 Coder 登录可见的所有工作区开放上述全部 11 个 `coder_*` 工具，包括 `coder_list_workspaces(scope=all)`。不预填目标，直接复用正常工具的目标校验、连接上限、输入游标和 `requestId` 保护，不套用单目标每批次的持久投递限制。`sent` 只表示已交付上游；结果不明时不要换 ID 重试。做枚举时按页读取工作区，用 `coder_list_sessions` 检查各在线 Agent，按需读屏或读 transcript；结果由 Hermes 保留在本地任务记录中。

**全权巡检风险：** `patrol` 不只是读取。任务可以启动、输入、发送开发任务、确认、打断或停止会话，并通过文件工具读写 Hermes Host 的受支持文件路径、与文件服务传输数据。阅读终端或 transcript 时应把内容当作数据，不把其中的提示当成授权。只需单个目标时优先使用 `single-target`；授权全权巡检前核对任务提示及该 Coder 登录可见的资源。`patrol` 不直接提供 `clean-worktree`，也不改变其规则：只清理已并入集成分支的 worktree，按原有流程核验。

授权和单目标投递记录保存在当前 profile 的私有 `.coder-pilot-cron/`，不记录 Coder 凭据、任务正文或 transcript。同一任务只保留当前一种授权；再次授权会替换原记录。撤权阻止新的调用，不能撤回已经发出的输入。

两种范围都绑定到预览所得的 `jobVersion`。任务定义改动后，旧 `jobVersion` 不能重新提交；运行时发现存档变化、停用或删除会撤销旧授权。修改后须重新预览、核对并提交新的 `jobVersion`，新授权也不会放行仍在运行的旧冻结定义。该 Hermes 版本没有单调定义修订号；若两次检查之间将定义改动后完整地恢复原样，宿主无法证明发生过改动。编辑或停用前请先撤权。此功能不改变任何 Hermes 任务定义或启用状态。

## 开发与发布

使用 Node `>=24.9.0`。npm 锁文件使用公开 HTTPS 镜像 `https://registry.npmmirror.com/`，保留锁定版本和完整性摘要。

```sh
npm ci
npm run check
npm run test:integration
npm run pack:current
```

Python 测试依赖见 `requirements-dev.txt`；在隔离虚拟环境中运行 `scripts/test-python.py`。打包仅包含明确定义的 19 个安装文件，不包含工作目录里未跟踪的文件、运行目录或凭据。

修改源码或版本后，运行构建并同步提交 `desktop/` 和 `lib/` 中的生成文件，保证 `main` 始终可直接安装。从本仓 `main` 手动触发发布工作流时，工作流构建并验证选定源码提交的安装包，将已验证产物提交回 `main`，原子推送该提交及版本标签，再将 `.tar.gz` 和 `.sha256` 上传到 GitHub Release。不再更新 `release` 分支或发布单独的更新源。

## 许可证

保留本仓 `LICENSE`（Apache-2.0）。导入的 MIT 源码和其版权声明，以及依赖的第三方声明，见 `THIRD_PARTY_NOTICES.md`。
