# CoderPilot

在 Hermes 中向 Coder 工作区派发开发任务，并接收执行结果。

- GitHub 仓库：`hikidd/hermes-coder-pilot`
- Hermes 插件 ID：`coder-pilot`，页面：`/coder-pilot`
- 默认 `main` 的根目录就是可安装的 Hermes 插件，源码与预构建产物同分支。历史 `release` 和 `dist` 分支保留用于兼容旧链接，不再更新。
- 支持查看 Coder 工作区、接入 cc1～cc9 会话、派发任务、读取终端、传递文件，以及显式启动和停止会话。

## 安装

在目标 Hermes profile 的环境中，从默认 `main` 安装并启用：

```sh
hermes plugins install https://github.com/hikidd/hermes-coder-pilot.git
hermes plugins enable coder-pilot
```

默认安装跟踪 Git 分支，不使用独立更新源；若要固定到正式发行版本，可在安装命令中加 `--ref <版本标签或提交 SHA>`。也可下载 GitHub Release 的 `coder-pilot-<版本>.tar.gz` 和 `.sha256`，在同一目录用 `sha256sum -c` 校验后解压到目标 profile 的 `plugins` 目录，使 `plugin.yaml` 位于 `<Hermes home>/plugins/coder-pilot/`，再启用插件。安装不需要运行 `npm install`。

运行需要支持统一插件包和 Desktop SDK 的 Hermes、Node `>=24.9.0` 和宿主提供的 Python Web 依赖。远端工作区需要 Coder Linux Agent、tmux 和现有 cc1～cc9 启动器。Python 桥接的 Unix HTTP 连接池在 `httpx==0.28.1` / `httpcore==1.0.9` 上验证，无法确认对端身份时不会回退到未验证传输。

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

## 定时任务

CoderPilot 支持 Hermes 内置计划触发、`in 1m` 等 one-shot，以及 `cronjob_manage run` 和 Dashboard「立即运行」。运行中的任务通过当前 Hermes profile 的 Coder 登录访问工作区。使用 `deliver: inbox` 可将报告送入 Hermes 收件箱，也可按宿主配置选择 `bot-chat` 等渠道及 `failure_deliver`。投递由 Hermes 执行。

1. 在目标 Hermes profile 登录 Coder，再通过 Hermes 创建测试任务。确保任务能加载 `coder-pilot` 工具集；可同时使用其他工具集、MCP、skill、脚本、监控、工作目录、上游任务上下文及 `attach_to_session`。测试 one-shot 时，预留足够时间完成授权。
2. 使用同一 profile 的 **Hermes 已认证管理客户端**预览任务。owner 核对返回的任务定义和 `jobVersion`，再为该版本授予一次 `patrol`。模型工具和任务提示词不能授予权限。认证沿用插件 REST 客户端，目标 profile 由 Hermes 管理路由解析。
3. 到点运行或手动触发。`patrol` 开放当前 Coder 登录可见范围内的全部 11 个 `coder_*` 工具，调用沿用现有 Coder 目标、终端游标和 `requestId` 校验。巡检可先分页调用 `coder_list_workspaces(scope=all)`，再用 `coder_list_sessions` 汇总各 Agent 的 cc 状态。

| 方法 | 路径（基于 `/api/plugins/coder-pilot`） | 请求体 |
| --- | --- | --- |
| `POST` | `/cron/preview` | `{"jobId":"<Hermes 任务 ID>"}` |
| `POST` | `/cron/grant` | `{"jobId":"<Hermes 任务 ID>","jobVersion":"<预览返回的 jobVersion>","scope":"patrol"}` |
| `GET` | `/cron/grants` | 无，返回当前 profile 的全部 `patrol` 授权及工具 |
| `POST` | `/cron/revoke` | `{"jobId":"<Hermes 任务 ID>"}` |

既有 `patrol` 授权可继续使用。旧单目标授权需经 owner 重新预览并显式授予 `patrol`，才可调用定时工具。授权保存在当前 profile 的私有 `.coder-pilot-cron/`。插件在每次调用时核对冻结定义、当前存档和授权版本。修改提示词、计划、投递目标或其他定义字段后，需重新预览并授权。手动运行的临时提示、脚本输出和 skill 内容是 Hermes 提供的运行输入。撤权阻止新的调用，已经交付的操作仍可能完成。该 Hermes 版本无单调定义修订号，检查之间完全改回原样的编辑无法识别。

兼容基线为 POSIX 上 git 安装的 Hermes Agent v1.0.4 stable，提交 `3158e0779add50282a6fa69e16e4eb2a26a9a623`。插件在执行任务的 Gateway 核对 Hermes 绑定的运行身份、持久运行记录及冻结定义，调度器与 Gateway 可以分进程。委派子代理和直接从系统 cron 调用工具没有 Hermes 提供的运行身份。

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
