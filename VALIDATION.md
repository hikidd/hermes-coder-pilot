# 验证说明

CoderPilot 2.0.0 从已审查的 hermes-coder 源码快照迁移，不继承旧 Git 历史或运行数据。迁移保留 10 个 `coder_*` 工具，对插件 ID、页面、API、安装目录和私有运行状态使用新的命名空间。

## 源码与安装包

- `npm run check`：类型检查、Node 单测及构建。
- `npm run test:integration`：使用隔离 Coder 夹具和测试专用 tmux socket 验证终端操作。
- `python3 -I scripts/test-python.py`：验证可信 profile、工具注册、宿主 API、Unix socket 与 Node 核心隔离。定时夹具覆盖手动执行、one-shot、收件箱及 Bot Chat 投递配置、带 skill 和工作目录的任务、全部 11 个工具转发、定义变更、撤权、跨 profile 和伪造身份拒绝。
- `npm run pack:current`：从固定 19 文件清单创建发行归档与 SHA256。使用 `scripts/verify-package.py` 检查校验和、包结构和独立 Node 启动；该步骤不连接线上文件服务。

## 首次部署验收

从新仓发行提交在干净 profile 安装，而不是从源码分支安装。核对 `CoderPilot` 导航、`/coder-pilot` 页面、新插件 ID 和 11 个工具；旧插件不应同时启用。用授权的测试工作区登录、查看列表、打开终端、发送简短任务并读取输出。若需测试真实 dump 文件传输，仅上传不含私有信息的合成样例；本地测试通过不代表真实 Hermes 宿主或线上 dump 已验收。

### Hermes 定时任务验收

使用 README 指定提交的真实 Hermes、单独测试 profile 和已授权的测试 Coder 工作区。通过 README 中的管理 API 预览并授予 `patrol`，并在授权列表核对 11 个工具。

1. 创建一条 `deliver: inbox` 的巡检任务。让它枚举两个测试工作区并读取 cc 状态，将带唯一标记的汇总作为最终答复。分别用 `cronjob_manage run` 和 Dashboard「立即运行」触发，在 Hermes 运行历史核对执行结果，并在同一 profile 收件箱核对标记。若环境配置了 Bot Chat，用 `deliver: bot-chat` 的测试任务核对对应聊天中的报告。
2. 创建一条 `in 1m` 的 one-shot，或设更晚的单次触发时间以留出授权时间。使用测试 skill 和测试工作目录，关闭聊天后等待计划触发，核对工具有结果、收件箱收到报告且 Hermes 记录只运行一次。
3. 修改巡检任务的定义并手动触发，确认旧授权拒绝。重新预览并授权后触发应成功。然后撤权，确认后续调用拒绝。补验交互对话仍能使用 CoderPilot。

夹具验证插件允许这些任务运行。收件箱入箱、Bot Chat 到达、真实宿主调用和线上文件服务需在对应环境验收。
