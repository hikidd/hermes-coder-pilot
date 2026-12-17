"""Hermes 认证命名空间内的 Coder API、host 快照与逐块终端转发。"""
from __future__ import annotations

import _imp
import hashlib
import importlib.util
import json
from pathlib import Path
import sys

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
import httpx


def _package():
    root = Path(__file__).resolve().parent.parent
    name = "hermes_coder_package_" + hashlib.sha256(str(root).encode()).hexdigest()[:16]
    _imp.acquire_lock()
    try:
        if name not in sys.modules:
            spec = importlib.util.spec_from_file_location(name, root / "__init__.py", submodule_search_locations=[str(root)])
            if spec is None or spec.loader is None:
                raise ImportError("无法加载 coder-pilot 包。")
            module = importlib.util.module_from_spec(spec)
            sys.modules[name] = module
            try:
                spec.loader.exec_module(module)
            except BaseException:
                sys.modules.pop(name, None)
                raise
        return sys.modules[name]
    finally:
        _imp.release_lock()


_package_module = _package()
bridge, identity, cron = _package_module.bridge, _package_module.identity, _package_module.cron
router = APIRouter()
PREFIX = "/api/plugins/coder-pilot/"
CRON_ROUTES = {"cron/grants": "GET", "cron/preview": "POST", "cron/grant": "POST", "cron/revoke": "POST"}
KANBAN_ROUTES = {"kanban/grants": "GET", "kanban/grant": "POST", "kanban/revoke": "POST"}
METHODS = {
    **CRON_ROUTES, **KANBAN_ROUTES,
    "state": "GET", "login": "POST", "logout": "POST",
    "workspaces": "GET", "workspace": "GET", "workspace/action": "POST", "workspace/operation": "GET",
    "sessions": "GET", "previews": "GET", "terminal/open": "POST", "terminal/stream": "GET", "terminal/state": "GET",
    "terminal/action": "POST", "terminal/close": "POST", "terminal/stop": "POST",
}


def _reject_json_constant(value: str):
    raise ValueError(value)


@router.api_route("/{path:path}", methods=["GET", "POST"])
async def proxy(path: str, request: Request):
    client = upstream = None
    handed_to_stream = False
    try:
        scope = identity.http_scope(request)
        if path not in METHODS:
            raise bridge.BridgeError("not_found", "未找到插件接口。", 404)
        if request.method != METHODS[path]:
            raise bridge.BridgeError("method_not_allowed", "不支持的请求方法。", 405)
        # 只有宿主认证中间件的标记能说明请求经过缓冲代理；子进程的 isolation_mode 不代表传输路径。
        hosted = getattr(request.state, "hosted_http_authenticated", False) is True
        if path == "terminal/stream" and hosted:
            raise bridge.BridgeError("streaming_unsupported", "插件 host 会缓冲终端流，请使用 terminal/state 快照轮询。", 409)
        body = bytearray()
        payload = {}
        if request.method == "POST":
            if not request.headers.get("content-type", "").lower().startswith("application/json"):
                raise bridge.BridgeError("content_type", "只接受 JSON 请求。", 415)
            async for chunk in request.stream():
                body.extend(chunk)
                if len(body) > bridge.MAX_BODY:
                    raise bridge.BridgeError("body_size", "请求体不能超过 24 KiB。", 413)
            try:
                payload = json.loads(bytes(body).decode("utf-8"), parse_constant=_reject_json_constant)
            except (ValueError, UnicodeDecodeError, RecursionError):
                raise bridge.BridgeError("invalid_json", "请求不是有效 JSON。", 400) from None
        if path in CRON_ROUTES:
            return JSONResponse(cron.manage(scope, path.removeprefix("cron/"), payload),
                                headers={"Cache-Control": "no-store"})
        if path in KANBAN_ROUTES:
            return JSONResponse(cron.manage_kanban(scope, path.removeprefix("kanban/"), payload),
                                headers={"Cache-Control": "no-store"})
        client, upstream = await bridge.open_response(scope, request.method, PREFIX + path,
                                                      bytes(body), request.url.query)
        headers = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
        content_type = upstream.headers.get("content-type", "application/json")
        if path == "terminal/stream" and upstream.status_code == 200:
            if not content_type.startswith("application/x-ndjson"):
                raise bridge.BridgeError("invalid_stream", "核心未返回预期的终端流。", 502)
            headers["X-Accel-Buffering"] = "no"

            async def chunks():
                try:
                    async for chunk in upstream.aiter_bytes():
                        yield chunk
                finally:
                    await bridge.close_response(client, upstream)

            handed_to_stream = True
            return StreamingResponse(chunks(), status_code=upstream.status_code,
                                     media_type="application/x-ndjson", headers=headers)
        content = await bridge.response_bytes(upstream)
        if path == "state" and upstream.status_code == 200:
            try:
                state = json.loads(content)
                if not isinstance(state, dict):
                    raise ValueError("state")
            except (ValueError, UnicodeDecodeError, RecursionError):
                raise bridge.BridgeError("invalid_response", "核心未返回有效的状态对象。", 502) from None
            # 覆盖上游字段，避免子进程误报为 in_process 后让桌面打开无限流。
            state["terminalTransport"] = "snapshot" if hosted else "sse"
            return JSONResponse(state, headers=headers)
        return Response(content, status_code=upstream.status_code,
                        media_type=content_type, headers=headers)
    except bridge.BridgeError as error:
        return JSONResponse(error.body(), status_code=error.status)
    except HTTPException as error:
        return JSONResponse({"error": {"code": "host_auth", "message": "Hermes 登录无效，请重新登录。"}}, status_code=error.status_code)
    except httpx.HTTPError:
        return JSONResponse({"error": {"code": "bridge_disconnected", "message": "核心连接中断；不会自动重发请求，请刷新并检查实际状态。"}}, status_code=502)
    finally:
        if upstream is not None and not handed_to_stream:
            await bridge.close_response(client, upstream)
