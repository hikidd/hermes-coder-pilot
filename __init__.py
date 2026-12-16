"""Hermes 原生工具入口；页面与工具共享同一个私有 Node 核心。"""
from __future__ import annotations

import json
from pathlib import Path

from . import hermes_bridge as bridge
from . import hermes_identity as identity


TOOL_NAMES = frozenset({
    "coder_list_workspaces", "coder_list_sessions", "coder_start_session",
    "coder_send_task", "coder_read_output", "coder_read_transcript", "coder_interrupt",
    "coder_send_keys", "coder_stop_session", "coder_upload_file", "coder_download_file",
})


def _definitions() -> list[dict]:
    path = Path(__file__).resolve().parent / "lib" / "tool-definitions.json"
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise RuntimeError("工具定义产物缺失，请先构建或安装完整的 coder-pilot 包。") from None
    if (not isinstance(value, list) or len(value) != len(TOOL_NAMES)
            or any(not isinstance(item, dict) or not isinstance(item.get("name"), str) for item in value)
            or {item["name"] for item in value} != TOOL_NAMES):
        raise RuntimeError("coder-pilot 工具定义不完整。")
    return value


def _handler(name: str):
    async def execute(args: dict, **kwargs) -> str:
        try:
            if not isinstance(args, dict):
                raise bridge.BridgeError("invalid_args", "工具参数必须是 JSON 对象。", 400)
            scope = identity.tool_scope(kwargs)
            result = await bridge.call_tool(scope, name, args)
        except bridge.BridgeError as error:
            result = error.body()
        except (ValueError, OSError):
            result = bridge.BridgeError("bridge_unavailable", "插件核心暂不可用，请在 Coder 面板检查连接。").body()
        return json.dumps(result, ensure_ascii=False)
    return execute


def register(ctx) -> None:
    definitions = _definitions()
    for definition in definitions:
        name = definition["name"]
        registration = ctx.register_tool(
            name=name, toolset=bridge.PLUGIN_ID,
            schema={"name": name, "description": definition["description"], "parameters": definition["parameters"]},
            handler=_handler(name), is_async=True,
            description=definition["description"], emoji="🖥️",
        )
        if registration is None:
            raise RuntimeError(f"工具 {name} 已被其他插件占用；请先停用旧 Coder 原型，coder-pilot 不会覆盖它的工具。")
    ctx.on_unload(bridge.close_all)
