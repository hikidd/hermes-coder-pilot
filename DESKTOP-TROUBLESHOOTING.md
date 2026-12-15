# CoderPilot 桌面排查

## 看不到侧栏入口

1. 核对当前 Hermes profile，确认 `hermes plugins list` 中 `coder-pilot` 已启用。若旧 `hermes-coder` 或 `coder` 仍在同一个 profile，先禁用旧插件，避免同名工具冲突。
2. 在 Hermes 的插件管理界面确认 CoderPilot 的桌面部分也处于启用状态，然后按宿主要求重载。后端插件启用不代表桌面插件已加载；不建议清空宿主的全局插件启用记录。
3. 确认安装的是发行提交或发行归档，不是 `main` 的源码快照。安装目录中应同时有 `plugin.yaml`、`desktop/plugin.js` 和 `lib/host.mjs`。插件的页面路径是 `/coder-pilot`。
4. 仍有问题时，可用发行包内的 `scripts/diagnose-desktop.py` 进行只读核对；先执行 `python3 -I scripts/diagnose-desktop.py --help` 查看参数。不要手工混用不同版本的前端和后端文件。

## 能打开页面但终端不可用

先确认 Coder 登录有效，目标工作区的 Agent 可达，且 tmux 和 cc1～cc5 启动器可用。`host` 模式的页面使用有限大小的终端快照，`in_process` 模式使用终端流；不需要为了启用终端而放宽 Hermes 的隔离设置。

如果宿主提示运行版本不符，按对应 profile 的宿主流程正常卸载或重载插件，再刷新页面。不要手工移除其他 profile 的 socket 或杀死正在运行的任务。
