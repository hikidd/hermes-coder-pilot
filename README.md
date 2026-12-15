# CoderPilot

在 Hermes 中向 Coder 工作区派发开发任务，并接收执行结果。

- GitHub 仓库：`hikidd/hermes-coder-pilot`
- Hermes 插件 ID：`coder-pilot`，页面：`/coder-pilot`
- `main` 是开发源码；`release` 是供 Hermes 直接安装的预构建插件。原 `dist` 分支为兼容旧链接而保留，不再更新。
- 支持查看 Coder 工作区、接入 cc1～cc5 会话、派发任务、读取终端、传递文件，以及显式启动和停止会话。

## 安装

在目标 Hermes profile 的环境中，选择正式 Release 提供的 `release` 提交 SHA，然后安装并启用：

```sh
hermes plugins install https://github.com/hikidd/hermes-coder-pilot.git --ref RELEASE_COMMIT_SHA
hermes plugins enable coder-pilot
```

将 `RELEASE_COMMIT_SHA` 换成对应版本的发布提交；**不要省略 `--ref` 安装默认 `main`**，源码分支不含预构建产物。也可下载 GitHub Release 的 `coder-pilot-<版本>.tar.gz` 和 `.sha256`，在同一目录用 `sha256sum -c` 校验后解压到目标 profile 的 `plugins` 目录，使 `plugin.yaml` 位于 `<Hermes home>/plugins/coder-pilot/`，再启用插件。安装包无需重新执行 `npm install`。

运行需要支持统一插件包和 Desktop SDK 的 Hermes、Linux 上的 Node `>=24.9.0`、宿主提供的 Python Web 依赖，以及 Coder Linux Agent、tmux 和现有 cc1～cc5 启动器。Python 桥接的 Unix HTTP 连接池在 `httpx==0.28.1` / `httpcore==1.0.9` 上验证，无法确认对端身份时不会回退到未验证传输。

### 从旧插件切换

1. 在同一个 profile 禁用旧 `hermes-coder`，按宿主提示完成卸载或重载。若启用了旧 `coder` 原型，也要先禁用，避免同名工具冲突。不要删除或改写旧安装目录与数据。
2. 安装并启用 `coder-pilot`，打开 `/coder-pilot`，为该 profile 重新登录 Coder。新插件读写 `<Hermes home>/plugin-data/coder-pilot/`，不会自动搬运旧凭据。
3. 用测试工作区核对工作区列表、打开终端、读屏和任务投递，再验收附件。要回退时可禁用新插件并重新启用之前的版本。

桌面侧栏缺失、插件启用和同步问题见 `DESKTOP-TROUBLESHOOTING.md`。

## 连接与数据

- Coder 地址兼容 HTTP 和 HTTPS；公网或跨主机连接建议 HTTPS，HTTP 下 Token 和终端数据未加密。Token 默认只存在后端内存；选择「记住登录」后写到目标 profile 的私有文件，不是加密保险库。
- 采用 Hermes 单机器 owner 模型，按可信 profile 隔离，不提供按网页账号划分的多租户存储。工具只接受可信的本机或桌面对话。终端页面与工具共用同一 profile 的 Coder 登录，关闭查看窗口不结束远端 tmux 会话。
- 十个工具名保持兼容：`coder_list_workspaces`、`coder_list_sessions`、`coder_start_session`、`coder_read_output`、`coder_send_task`、`coder_interrupt`、`coder_send_keys`、`coder_stop_session`、`coder_upload_file`、`coder_download_file`。
- Hermes 发往 cc 的附件通过 `https://dump.kidd.one` 传输；上传免 key，受保护的下载链接有效期设为 15 分钟，下载时带 `Authorization: Bearer <密码>`。cc 默认把附件下载到 `/tmp/<原文件名>`。反向下载当前只支持免密服务 URL，写入 Hermes Host 的系统临时目录。插件单文件限制 20 MiB；链接过期不等于本地副本或服务端文件已清理。不要将无权外传的文件上传到文件服务。

## 开发与发布

使用 Node `>=24.9.0`。npm 锁文件使用公开 HTTPS 镜像 `https://registry.npmmirror.com/`，保留锁定版本和完整性摘要。

```sh
npm ci
npm run check
npm run test:integration
npm run pack:current
```

Python 测试依赖见 `requirements-dev.txt`；在隔离虚拟环境中运行 `scripts/test-python.py`。打包仅包含明确定义的 18 个安装文件，不包含工作目录里未跟踪的文件、运行目录或凭据。

发布从本仓 `main` 手动触发发布工作流。工作流构建选定的源码提交并验证安装包，只将预构建安装快照发布到同仓 `release`，版本标签指向发行提交，GitHub Release 提供 `.tar.gz` 与 `.sha256`。部署人员可以固定 SHA 安装；不要直接编辑 `release`，也不要复用旧发布仓的同步脚本。

## 许可证

保留本仓 `LICENSE`（Apache-2.0）。导入的 MIT 源码和其版权声明，以及依赖的第三方声明，见 `THIRD_PARTY_NOTICES.md`。
