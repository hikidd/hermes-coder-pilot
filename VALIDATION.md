# 验证说明

CoderPilot 2.0.0 从已审查的 hermes-coder 源码快照迁移，不继承旧 Git 历史或运行数据。迁移保留 10 个 `coder_*` 工具，对插件 ID、页面、API、安装目录和私有运行状态使用新的命名空间。

## 源码与安装包

- `npm run check`：类型检查、Node 单测及构建。
- `npm run test:integration`：使用隔离 Coder 夹具和测试专用 tmux socket 验证终端操作。
- `npm run test:python` 验证可信 profile、工具注册、宿主 API、Unix socket 与 Node 核心。使用本地 Coder 夹具验证交互会话、cron 和看板 worker 共用凭据，以及凭据缺失和失效时的拒绝。
- `npm run pack:current`：从固定 19 文件清单创建发行归档与 SHA256。使用 `scripts/verify-package.py` 检查校验和、包结构和独立 Node 启动；该步骤不连接线上文件服务。

## 首次部署验收

从新仓发行提交在干净 profile 安装，而不是从源码分支安装。核对 `CoderPilot` 导航、`/coder-pilot` 页面、新插件 ID 和 11 个工具；旧插件不应同时启用。用授权的测试工作区登录、查看列表、打开终端、发送简短任务并读取输出。若需测试真实 dump 文件传输，仅上传不含私有信息的合成样例；本地测试通过不代表真实 Hermes 宿主或线上 dump 已验收。

### Hermes 定时任务与看板验收

使用真实 Hermes、单独测试 profile 和测试 Coder 工作区。在目标 profile 的 CoderPilot 面板完成一次 Coder 登录。

1. 通过交互会话查询工作区，随后通过手动触发和计划触发的 cron 调用同一工具。在 Hermes 运行历史和配置的投递目标中核对结果。
2. 在同一 profile 领取并运行一条看板任务，核对 worker 查到的工作区与交互会话一致。
3. 从 CoderPilot 面板退出 Coder 登录，确认三类调用随后均返回登录错误。再次登录后验证恢复。

收件箱投递、Bot Chat 到达、真实 Hermes 调度和线上文件服务需在对应环境验收。
