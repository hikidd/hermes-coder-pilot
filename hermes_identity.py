"""从 Hermes 获取当前 profile 和机器 owner。"""
from __future__ import annotations

from pathlib import Path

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
