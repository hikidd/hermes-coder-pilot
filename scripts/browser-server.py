"""仅供本地浏览器验证的宿主适配夹具，不是生产 Hermes 服务。"""
from __future__ import annotations

import argparse
import asyncio
from contextlib import asynccontextmanager
from contextvars import ContextVar
import importlib.util
import json
import os
from pathlib import Path
import sys
import types

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
import uvicorn

ROOT = Path(__file__).resolve().parent.parent
HOME = ROOT / ".test-runtime" / "browser-home"
ASSETS = ROOT / ".test-runtime" / "browser-assets"
OWNER = f"uid:{os.getuid()}"
HOME_SCOPE = ContextVar("fixture_home", default=HOME)
NAMES = ("HERMES_SESSION_ACTOR_ID", "HERMES_SESSION_PROFILE", "HERMES_SESSION_PLATFORM", "HERMES_SESSION_KEY")
VARS = {name: ContextVar(name, default="") for name in NAMES}


def module(name, **attrs):
    value = types.ModuleType(name)
    value.__dict__.update(attrs)
    sys.modules[name] = value
    return value


def require_token(request):
    if getattr(request.state, "session", None) is None:
        raise HTTPException(401, "fixture authentication required")


# 使用与已核实宿主相同的接口签名；所有数据和登录均属于隔离夹具。
module("hermes_constants", get_hermes_home=lambda: HOME_SCOPE.get(),
       get_routing_process_hermes_home=lambda: HOME,
       profile_name_for_home=lambda path: "default" if Path(path) == HOME else Path(path).name)
module("gateway", __path__=[])
module("gateway.owner_identity", host_owner_subject=lambda: OWNER)
module("gateway.session_context", _VAR_MAP=VARS,
       bound_session_key=lambda: VARS["HERMES_SESSION_KEY"].get(),
       get_session_env=lambda name, default="": VARS[name].get(default))
module("hermes_cli", __path__=[])
module("hermes_cli.web_server", _require_token=require_token)
module("hermes_cli.plugin_isolation", ISOLATION_HOST="host", isolation_mode=lambda: "in_process")

spec = importlib.util.spec_from_file_location("hermes_coder_browser_fixture", ROOT / "dashboard" / "plugin_api.py")
api = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = api
spec.loader.exec_module(api)
handlers, disposers = {}, []


class Context:
    def register_tool(self, **entry):
        handlers[entry["name"]] = entry["handler"]
        return object()

    def on_unload(self, fn):
        disposers.append(fn)


api._package_module.register(Context())


@asynccontextmanager
async def lifespan(_app):
    yield
    for dispose in reversed(disposers):
        await asyncio.to_thread(dispose)
    await asyncio.to_thread(api.bridge.close_all)


app = FastAPI(lifespan=lifespan)


@app.middleware("http")
async def authenticate(request, call_next):
    if request.cookies.get("hermes_coder_fixture") == "synthetic-only":
        request.state.session = types.SimpleNamespace(user_id="fixture-owner", provider="basic", issuer="")
    profile = request.query_params.get("profile", "default")
    token = HOME_SCOPE.set(HOME if profile == "default" else HOME / "profiles" / profile)
    try:
        return await call_next(request)
    finally:
        HOME_SCOPE.reset(token)


app.include_router(api.router, prefix="/api/plugins/coder-pilot")
app.mount("/fixture", StaticFiles(directory=ASSETS), name="fixture-assets")


@app.get("/__fixture/health")
async def health():
    return {"ready": (ASSETS / "host.js").is_file() and (ROOT / "desktop" / "plugin.js").is_file(), "fixture": True}


@app.get("/__fixture/bootstrap")
async def bootstrap():
    port = int(os.environ["MOCK_CODER_PORT"])
    return {"url": f"http://127.0.0.1:{port}", "token": "synthetic-test-token-not-a-credential",
            "workspaceId": "22222222-2222-4222-8222-222222222222", "agentId": "33333333-3333-4333-8333-333333333333"}


@app.post("/__fixture/tools/{name}")
async def tool(name: str, request: Request):
    require_token(request)
    if name not in handlers:
        raise HTTPException(404)
    args = await request.json()
    conversation = args.pop("__conversation", "fixture-conversation-one")
    values = {"HERMES_SESSION_ACTOR_ID": OWNER, "HERMES_SESSION_PROFILE": "default",
              "HERMES_SESSION_PLATFORM": "local", "HERMES_SESSION_KEY": "fixture-local-route"}
    tokens = [(VARS[key], VARS[key].set(value)) for key, value in values.items()]
    try:
        result = await handlers[name](args, conversation_id=conversation, session_id="fixture-segment-one")
        return json.loads(result)
    finally:
        for var, token in reversed(tokens):
            var.reset(token)


@app.get("/plugin.js")
async def plugin():
    return FileResponse(ROOT / "desktop" / "plugin.js", media_type="text/javascript")


@app.get("/baseline.js")
async def baseline():
    return FileResponse(ASSETS / "baseline.js", media_type="text/javascript")


@app.get("/")
async def index():
    html = '''<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CoderPilot 本地浏览器验证</title><link rel="icon" href="data:,"><style>html,body{margin:0;height:100%;font-family:system-ui}#fixture-bar{height:32px;padding:0 12px;box-sizing:border-box;display:flex;align-items:center;gap:14px;font-size:11px;background:#edf0f5;color:#344154}#fixture-root{height:calc(100% - 32px);min-height:0}#fixture-bar select{font-size:11px;max-width:110px}</style>
<script>window.__HERMES_UI_SURFACE__='webapp';window.__HERMES_BASE_PATH__='';window.__HERMES_AUTH_REQUIRED__=true;</script>
<script type="importmap">{"imports":{"react":"/fixture/host.js","react/jsx-runtime":"/fixture/host.js","@hermes/plugin-sdk":"/fixture/sdk.js"}}</script>
</head><body><div id="fixture-bar"><span>隔离浏览器夹具 · 合成 Coder 数据</span><label>宿主主题 <select id="fixture-host-theme"><option value="light">亮色</option><option value="dark">暗色</option></select></label><label>profile <select id="fixture-profile"><option value="default">default</option><option value="other">other</option></select></label></div><div id="fixture-root"></div><script type="module" src="/fixture/host.js"></script></body></html>'''
    response = HTMLResponse(html)
    response.set_cookie("hermes_coder_fixture", "synthetic-only", httponly=True, samesite="strict")
    return response


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    if "MOCK_CODER_PORT" not in os.environ:
        raise SystemExit("必须显式设置 MOCK_CODER_PORT。")
    HOME.mkdir(mode=0o700, parents=True, exist_ok=True)
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
