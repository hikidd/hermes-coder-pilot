"""沿用 Hermes 单机器 owner 的身份模型，不从模型参数或环境变量推导用户。"""
from __future__ import annotations

import contextvars
import hashlib
from pathlib import Path
import sys

from .hermes_bridge import BridgeError, Scope


def _host_identity() -> tuple[Path, str, str]:
    try:
        from hermes_constants import get_hermes_home, get_routing_process_hermes_home, profile_name_for_home
        from gateway.owner_identity import host_owner_subject
        home = Path(get_hermes_home()).resolve()
        launch = Path(get_routing_process_hermes_home()).resolve()
        profile = profile_name_for_home(home)
        owner = host_owner_subject()
    except (ImportError, AttributeError, OSError):
        raise BridgeError("host_compatibility", "当前 Hermes 缺少所需的可信身份接口，请核对兼容版本。", 409) from None
    # 不按名称授权；profile 来自宿主。解析后的 home 必须是启动目录或其直接 profile 目录。
    # 预期父目录不再 resolve，拒绝 profiles 或 profile 符号链接逃逸到启动目录之外。
    if (not isinstance(profile, str) or not profile or
            home != launch and (home.parent != launch / "profiles" or home.name != profile)):
        raise BridgeError("profile_unsupported", "当前 home 必须是启动 home，或由 Hermes 确认且目录名一致的 profiles/<profile> 直接子目录。", 409)
    if not isinstance(owner, str) or not owner or len(owner) > 200:
        raise BridgeError("owner_required", "无法确认 Hermes 的机器 owner。", 403)
    return home, profile, owner


def http_scope(request) -> Scope:
    try:
        from hermes_cli.web_server import _require_token
        _require_token(request)
    except ImportError:
        raise BridgeError("host_compatibility", "缺少 Hermes 网页认证接口。", 409) from None
    home, host_profile, owner = _host_identity()
    # Hermes 明确将所有获准进入本机 Webapp 的登录视为同一个机器 owner。
    return Scope(home, host_profile, owner)


def _desktop_owner(home: Path, owner: str, session_key: str, bound: contextvars.Context, variables: dict) -> bool:
    # Webapp/Desktop 把平台绑定在 SOURCE，actor 可以为空；只能从宿主的认证会话记录补证。
    values = {}
    for name in ("HERMES_SESSION_SOURCE", "HERMES_UI_SESSION_ID"):
        variable = variables.get(name)
        if variable is None or variable not in bound or not isinstance(bound[variable], str):
            return False
        values[name] = bound[variable]
    if values["HERMES_SESSION_SOURCE"] != "desktop" or not values["HERMES_UI_SESSION_ID"]:
        return False
    # 不因工具调用导入/启动另一份 gateway；记录必须存在于当前宿主进程。
    server = sys.modules.get("tui_gateway.server")
    try:
        with server._sessions_lock:
            session = server._sessions.get(values["HERMES_UI_SESSION_ID"])
            if not isinstance(session, dict):
                return False
            session = dict(session)
        if session.get("session_key") != session_key or session.get("source") != "desktop":
            return False
        profile_home = session.get("profile_home")
        if profile_home and (not isinstance(profile_home, (str, Path)) or Path(profile_home).resolve() != home):
            return False
        return server._session_auth_user_id(session) == owner
    except AttributeError:
        raise BridgeError("host_compatibility", "当前 Hermes 缺少 Webapp/Desktop 的可信会话身份接口。", 409) from None


def tool_scope(kwargs: dict) -> Scope:
    home, host_profile, owner = _host_identity()
    try:
        from gateway.session_context import _VAR_MAP, bound_session_key, get_session_env
        session_key = bound_session_key()
        if not session_key:
            raise BridgeError("owner_required", "工具必须从已绑定的 Hermes 会话调用。", 403)
        bound = contextvars.copy_context()
        names = ("HERMES_SESSION_ACTOR_ID", "HERMES_SESSION_PROFILE", "HERMES_SESSION_PLATFORM")
        if any(name not in _VAR_MAP or _VAR_MAP[name] not in bound or
               not isinstance(bound[_VAR_MAP[name]], str) for name in names):
            raise BridgeError("owner_required", "缺少任务局部的对话身份；不会使用进程环境中的旧值。", 403)
        # 先证明变量确已在本任务绑定，再使用宿主的动态 actor 读取（合并发送者时会清空）。
        actor = get_session_env("HERMES_SESSION_ACTOR_ID", "")
        profile = get_session_env("HERMES_SESSION_PROFILE", "")
        platform = get_session_env("HERMES_SESSION_PLATFORM", "")
    except (ImportError, AttributeError):
        raise BridgeError("host_compatibility", "当前 Hermes 缺少任务局部的工具身份接口。", 409) from None
    # 当前 home/profile 已由宿主确认；已绑定空串使用该可信 profile，default 的结果不变。
    # 缺失/非字符串变量仍在上方拒绝，不从模型参数或进程环境补身份。
    if profile == "":
        profile = host_profile
    if profile != host_profile:
        raise BridgeError("profile_unsupported", "工具会话的 profile 必须与 Hermes 确认的当前 home 对应 profile 一致。", 403)
    if actor == "" and bound[_VAR_MAP["HERMES_SESSION_ACTOR_ID"]] == "" and platform in ("", "desktop"):
        if not _desktop_owner(home, owner, session_key, bound, _VAR_MAP):
            raise BridgeError("owner_required", "无法确认当前 Webapp/Desktop 对话的机器 owner 登录身份。", 403)
    else:
        if actor != owner:
            raise BridgeError("owner_required", "仅允许机器 owner 的可信对话使用 Coder 工具。", 403)
        if platform not in ("local", "desktop"):
            raise BridgeError("platform_unsupported", "Coder 工具仅支持本机及 Webapp/Desktop 对话。", 403)
    conversation = kwargs.get("conversation_id") or kwargs.get("session_id")
    if not isinstance(conversation, str) or not conversation.strip() or len(conversation) > 300:
        raise BridgeError("conversation_required", "缺少宿主提供的真实对话 ID。", 403)
    model_owner = "hermes:" + hashlib.sha256(f"{owner}\0{profile}\0{conversation}".encode()).hexdigest()
    return Scope(home, profile, owner, model_owner)
