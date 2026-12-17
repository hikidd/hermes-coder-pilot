"""Hermes 工具统一使用当前 profile 的 Coder 登录。"""
from __future__ import annotations

from . import hermes_bridge as bridge, hermes_identity as identity


TOOL_NAMES = frozenset({
    "coder_list_workspaces", "coder_list_sessions", "coder_start_session", "coder_read_output",
    "coder_read_transcript", "coder_send_task", "coder_send_keys", "coder_interrupt", "coder_stop_session",
    "coder_upload_file", "coder_download_file",
})


async def call(name, args):
    home, profile, principal = identity._host_identity()
    return await bridge.call_tool(bridge.Scope(home, profile, principal, principal), name, args)
