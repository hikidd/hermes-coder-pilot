# 验证说明

CoderPilot 2.0.0 从已审查的 hermes-coder 源码快照迁移，不继承旧 Git 历史或运行数据。迁移保留 10 个 `coder_*` 工具，对插件 ID、页面、API、安装目录和私有运行状态使用新的命名空间。

## 源码与安装包

- `npm run check`：类型检查、Node 单测及构建。
- `npm run test:integration`：使用隔离 Coder 夹具和测试专用 tmux socket 验证终端操作。
- `python3 -I scripts/test-python.py`：验证可信 profile、工具注册、宿主 API、Unix socket 与 Node 核心的隔离和生命周期；包括 Hermes 定时双快照、全权 `patrol` 的 11 工具转发、跨 profile 与身份伪造拒绝、版本变更、撤权、单目标授权升级，以及单目标重启后不重放未知投递。
- `npm run pack:current`：从固定 19 文件清单创建发行归档与 SHA256。使用 `scripts/verify-package.py` 检查校验和、包结构和独立 Node 启动；该步骤不连接线上文件服务。

## 首次部署验收

从新仓发行提交在干净 profile 安装，而不是从源码分支安装。核对 `CoderPilot` 导航、`/coder-pilot` 页面、新插件 ID 和十工具；旧插件不应同时启用。用授权的测试工作区登录、查看列表、打开终端、发送简短任务并读取输出。若需测试真实 dump 文件传输，仅上传不含私有信息的合成样例；本地测试通过不代表真实 Hermes 宿主或线上 dump 已验收。

### Hermes 定时任务验收

使用指定提交的真实 Hermes、单独测试 profile、授权的测试 Coder 工作区和 cc 槽位。不要启用或修改现有生产定时任务。验证同进程 ticker 和 gateway 能取得同一计划批次的真实身份；owner 通过管理 API 预览并授权测试任务后关闭聊天，等待实际时间触发，检查本地运行输出及带唯一标记的 transcript。随后撤权，在下一次计划触发时确认没有桥接调用；另验证目标不符、立即运行、源码不匹配及交互对话仍按各自规则处理。若只能运行宿主夹具或未连接真实 Coder，此节标记为未验收。

全权巡检另用一次性测试任务，以 `scope: patrol` 授权，不填目标和工具。核对管理列表的 `scope` 和 11 个工具；用 `coder_list_workspaces(scope=all)` 枚举两处测试工作区，读取各 Agent 的 cc 状态并汇总到本地运行记录。全工具转发在夹具中验证；如需验证真实写操作，只针对明确授权的测试槽位，用合成测试文件验证文件传输。修改测试任务定义后核实旧授权拒绝、重新预览和授权后新快照可用；撤权后下一次调用即拒绝。停止或清理不在枚举验收中，`clean-worktree` 仍只处理符合现有规则、已并入集成分支的 worktree。
