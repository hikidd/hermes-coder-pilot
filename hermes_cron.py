"""Hermes 原生调度的单任务授权。宿主运行身份和 owner 的授权分别校验。"""
from __future__ import annotations

from contextlib import closing, contextmanager
from datetime import datetime, timezone
import hashlib
import _imp
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import uuid
import weakref
from functools import wraps
from threading import Lock

from . import hermes_bridge as bridge, hermes_identity as identity

# Hermes 2026.9.24 stable / 3158e077。公开运行身份只暴露 ID，不暴露执行定义。
# 只在已审查的源码上观察 scheduler 的绑定点；不重写任务或改变宿主的放行结果。
_HOST_FILES = {
    "scheduler": "0ccfb49b7563785aadc3e1e66ddaa2e319feb3021cd03ab083069493aba19e9a",
    "execution_identity": "d0e7a2bb5b7383a30761c102662b271184c2d6935d8dfd03ad7db3449b9c7699",
    "jobs": "91e9fe440fedc101ac87f1f086ad10ea7e0d9cecf0b997373267d37be4f67c41",
    "job_definition": "4734388d4b6898963a2a310a5a6019f1bd8e5bffd5c9327ed0816f353bfb2869",
    "session_cron": "6f7b434b272eab87ed549a8ccdb55ed26a683bfed46594a82ace72b202a96232",
    "scheduler_authority": "7076fe60f31264acbaacbcb1865190fb5e3588c9313639d9645da6b8a8505757",
}
_SINGLE_TARGET = "single-target"
_PATROL = "patrol"
_SINGLE_TOOLS = frozenset({"coder_start_session", "coder_read_output", "coder_send_task", "coder_read_transcript"})
TOOL_NAMES = frozenset({
    "coder_list_workspaces", "coder_list_sessions", "coder_start_session", "coder_read_output",
    "coder_read_transcript", "coder_send_task", "coder_send_keys", "coder_interrupt", "coder_stop_session",
    "coder_upload_file", "coder_download_file",
})
_WRITES = frozenset({"coder_start_session", "coder_send_task"})
_FIELDS = frozenset({"workspaceId", "agentId", "slot"})
_HEX = re.compile(r"[a-f0-9]{12}")
_RUN = re.compile(r"[a-f0-9]{32}")
_UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", re.ASCII | re.IGNORECASE)
_MARKER = "_coder_pilot_cron_capture_v1"
# 保留 SQLite 旧表的 NOT NULL 约束；只有显式的 patrol 才不绑定单个目标。
_NO_TARGET = ("", "", 0)


def _error(code, message, status=403):
    return bridge.BridgeError(code, message, status)


def _digest(value):
    data = json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(data.encode()).hexdigest()


def _definition(job, fields):
    # repeat.completed 等值由调度器改写；只绑定 repeat.times 和宿主定义的作者字段。
    return {"id": job["id"], "created_at": job.get("created_at"),
            "repeat_times": (job.get("repeat") or {}).get("times"),
            **{key: job[key] for key in fields if key in job}}


def _stationary(job):
    return (job.get("deliver") == "local" and job.get("failure_deliver") in (None, "local")
            and job.get("enabled_toolsets") in ([bridge.PLUGIN_ID, "no_mcp"], ["no_mcp", bridge.PLUGIN_ID])
            and not any(job.get(key) for key in ("no_agent", "script", "monitor_script", "monitor_url",
                                                 "skills", "skill", "context_from", "attach_to_session", "workdir",
                                                 "manual_run_at", "manual_run_prompt")))


def _host_modules():
    try:
        from cron import execution_identity, job_definition, jobs, scheduler, scheduler_authority
        from gateway import session_cron
        modules = (scheduler, execution_identity, jobs, job_definition, session_cron, scheduler_authority)
        files = [Path(module.__file__).resolve() for module in modules]
        if len({file.parent.parent for file in files}) != 1:
            return None
        for name, file in zip(_HOST_FILES, files):
            if hashlib.sha256(file.read_bytes().replace(b"\r\n", b"\n")).hexdigest() != _HOST_FILES[name]:
                return None
        return modules
    except Exception:
        return None


def install(ctx):
    """从宿主已认证的 ContextVar 取身份，另取同一次绑定中捕获的定义摘要。"""
    current = getattr(ctx, "current_cron_execution", None)
    if not callable(current) or bridge.IS_WINDOWS:
        return current if callable(current) else None, None, None
    modules = _host_modules()
    if modules is None:
        return current, None, None
    scheduler, host, jobs, job_definition, gateway, _ = modules
    fields = job_definition.JOB_DEFINITION_FIELDS | {"interpreter"}
    _imp.acquire_lock()
    try:
        fire, run = scheduler.run_one_job, gateway._run_identified
        capture = getattr(fire, _MARKER, None)
        if capture is None:
            if fire.__module__ != scheduler.__name__ or run.__module__ != gateway.__name__:
                return current, None, None
            flights, admitted = {}, weakref.WeakKeyDictionary()
            guard, users = Lock(), set()

            def evidence(job):
                if _stationary(job) and scheduler._resolve_cron_enabled_toolsets(job, {}) == [bridge.PLUGIN_ID]:
                    normalized = jobs._normalize_job_record(job)
                    return _digest(_definition(normalized, fields)), identity._host_identity()
                return None

            @wraps(fire)
            def observe_fire(job, **options):
                # 在可选的 systemd worker 交接之前保留领取的版本，ticker 等待整个批次。
                execution_id = job.get("execution_id")
                flight = None
                try:
                    proof = evidence(job) if execution_id and not options.get("extra_prompt") else None
                    record = scheduler.get_execution(execution_id) if proof is not None else None
                    if record and record["source"] == "builtin" and record["job_id"] == job["id"]:
                        with guard:
                            if execution_id not in flights:
                                flight = (proof, record["job_id"], record["scheduled_instant"], object())
                                flights[execution_id] = flight
                except Exception:
                    # 观察失败不改变 Hermes 的调度行为；插件侧拒绝。
                    pass
                try:
                    return fire(job, **options)
                finally:
                    if flight is not None:
                        with guard:
                            del flights[execution_id]

            @wraps(run)
            def observe_run(run_job, job, execution_id, **kwargs):
                @wraps(run_job)
                def after_bind(frozen_job, **options):
                    try:
                        execution = host.current_cron_execution()
                        proof = evidence(frozen_job) if not options.get("extra_prompt") else None
                        if execution is not None and proof is not None:
                            with guard:
                                flight = flights.get(execution_id)
                                if flight is not None and flight[:3] == (proof, execution.job_id, execution.scheduled_instant):
                                    admitted[execution] = flight
                    except Exception:
                        pass
                    return run_job(frozen_job, **options)
                return run(after_bind, job, execution_id, **kwargs)

            capture = (fire, run, observe_fire, observe_run, flights, admitted, guard, users)
            setattr(observe_fire, _MARKER, capture)
            scheduler.run_one_job, gateway._run_identified = observe_fire, observe_run
        fire, run, observe_fire, observe_run, flights, admitted, guard, users = capture
        registration = object()
        users.add(registration)
    finally:
        _imp.release_lock()

    def snapshot(execution):
        if scheduler.run_one_job is observe_fire and gateway._run_identified is observe_run:
            with guard:
                admission = admitted.get(execution)
                if admission is not None and admission is flights.get(execution.execution_id):
                    return admission[0]
        return None

    def uninstall():
        _imp.acquire_lock()
        try:
            users.discard(registration)
            if not users:
                if scheduler.run_one_job is observe_fire:
                    scheduler.run_one_job = fire
                if gateway._run_identified is observe_run:
                    gateway._run_identified = run
        finally:
            _imp.release_lock()

    return current, snapshot, uninstall


def _job_id(value):
    if not isinstance(value, str) or not _HEX.fullmatch(value):
        raise _error("invalid_job", "必须提供 Hermes 的 12 位定时任务 ID。", 400)
    return value


def _target(args):
    workspace, agent, slot = (args.get(key) for key in ("workspaceId", "agentId", "slot"))
    if (not isinstance(workspace, str) or not _UUID.fullmatch(workspace)
            or not isinstance(agent, str) or not _UUID.fullmatch(agent)
            or type(slot) is not int or not 1 <= slot <= 5):
        raise _error("invalid_target", "需要明确指定工作区、Agent UUID 和 cc1～cc5 槽位。", 400)
    return workspace.lower(), agent.lower(), slot


def _directory(home):
    from hermes_constants import get_routing_process_hermes_home
    launch = Path(get_routing_process_hermes_home()).resolve()
    for parent in (home,) if home == launch else (launch, home.parent, home):
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise _error("runtime_permissions", "Hermes home 及 profile 父目录必须由当前用户持有且不可被其他用户写入。")
    # 不放在宿主允许组写的 plugin-data 父目录下，避免其中的路径在 SQLite 打开期间被替换。
    path = home / ".coder-pilot-cron"
    bridge._private_dir(path)
    return path


@contextmanager
def _db(home):
    try:
        path = _directory(home) / "cron-authorization.sqlite3"
        # SQLite 文件和 journal 都放在私有目录。
        fd = bridge._private_file(path, os.O_CREAT | os.O_RDWR)
        os.close(fd)
        with closing(sqlite3.connect(path, timeout=2)) as db, db:
            db.row_factory = sqlite3.Row
            _ensure_grant_schema(db)
            db.execute("""CREATE TABLE IF NOT EXISTS dispatch (
                job TEXT NOT NULL, occurrence TEXT NOT NULL, tool TEXT NOT NULL,
                run TEXT NOT NULL, state TEXT NOT NULL,
                PRIMARY KEY (job, occurrence, tool))""")
            yield db
    except (OSError, sqlite3.Error):
        raise _error("cron_storage_unavailable", "定时授权或投递记录不可用；不会重试投递。", 503) from None


def _ensure_grant_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS grants (
        job TEXT PRIMARY KEY, profile TEXT NOT NULL, principal TEXT NOT NULL,
        revision TEXT NOT NULL, workspace TEXT NOT NULL, agent TEXT NOT NULL,
        slot INTEGER NOT NULL, tools TEXT NOT NULL, grant_id TEXT NOT NULL, granted_at TEXT NOT NULL,
        scope_type TEXT NOT NULL DEFAULT 'single-target')""")
    if not any(row["name"] == "scope_type" for row in db.execute("PRAGMA table_info(grants)")):
        db.execute("BEGIN IMMEDIATE")
        if not any(row["name"] == "scope_type" for row in db.execute("PRAGMA table_info(grants)")):
            db.execute("ALTER TABLE grants ADD COLUMN scope_type TEXT NOT NULL DEFAULT 'single-target'")
        db.commit()


def _job(scope, job_id):
    from cron.jobs import _normalize_job_record, is_job_runnable
    from cron.job_definition import JOB_DEFINITION_FIELDS
    # 宿主 load_jobs() 会修复并重写异常存档。授权管理和审计只读标准存档。
    try:
        limit = 8 * 1024 * 1024
        with (scope.home / "cron" / "jobs.json").open(encoding="utf-8-sig") as source:
            content = source.read(limit + 1)
        if len(content) > limit:
            raise ValueError
        data = json.loads(content)
        if not isinstance(data, dict) or not isinstance(data.get("jobs"), list):
            raise ValueError
        matches = [job for job in data["jobs"] if isinstance(job, dict) and job.get("id") == job_id]
    except FileNotFoundError:
        matches = []
    except (OSError, ValueError, RecursionError):
        raise _error("cron_storage_unavailable", "无法读取标准的 Hermes 任务存档；未更改任何任务。", 503) from None
    if len(matches) != 1:
        raise _error("cron_job_missing", "当前 profile 没有唯一对应的 Hermes 定时任务。", 404)
    job = matches[0]
    if not is_job_runnable(job) or job.get("state") in ("completed", "error"):
        raise _error("cron_job_inactive", "该 Hermes 定时任务未启用或不可执行。")
    if not _stationary(job):
        raise _error("cron_job_unsupported", "首版要求本地结果、coder-pilot 与 no_mcp，且不附加脚本、skill、工作目录、上游结果或现有会话。")
    fields = JOB_DEFINITION_FIELDS | {"interpreter"}
    return _definition(_normalize_job_record(job), fields)


def manage(scope, action, args):
    """仅从 Hermes 已认证的管理 HTTP 路径调用，不注册为模型工具。"""
    if bridge.IS_WINDOWS:
        raise _error("cron_host_unsupported", "当前平台不支持 CoderPilot 定时授权。", 409)
    if not isinstance(args, dict):
        raise _error("invalid_args", "请求参数必须是 JSON 对象。", 400)
    if action == "grants":
        with _db(scope.home) as db:
            rows = db.execute("SELECT job, revision, workspace, agent, slot, tools, granted_at, scope_type AS scope FROM grants WHERE profile=? AND principal=? ORDER BY job",
                              (scope.profile, scope.principal))
            grants = []
            for row in rows:
                grant = {**row, "tools": json.loads(row["tools"])}
                if row["scope"] == _PATROL:
                    for key in ("workspace", "agent", "slot"):
                        grant.pop(key)
                grants.append(grant)
            return {"profile": scope.profile, "grants": grants}
    job_id = _job_id(args.get("jobId"))
    scope_type = args.get("scope", _SINGLE_TARGET)
    keys = {"jobId"}
    if action == "grant":
        if scope_type not in (_SINGLE_TARGET, _PATROL):
            raise _error("cron_scope_denied", "不支持该定时授权范围。", 400)
        keys.add("jobVersion")
        if scope_type == _SINGLE_TARGET:
            keys |= _FIELDS | {"tools"}
        if "scope" in args:
            keys.add("scope")
    if args.keys() != keys:
        raise _error("invalid_args", "定时授权参数不完整或包含未知字段。", 400)
    if action == "revoke":
        with _db(scope.home) as db:
            removed = db.execute("DELETE FROM grants WHERE job=? AND profile=? AND principal=?",
                                 (job_id, scope.profile, scope.principal)).rowcount
        return {"jobId": job_id, "revoked": bool(removed)}
    if _host_modules() is None:
        raise _error("cron_host_unsupported", "不能确认宿主的任务版本绑定接口，未授予定时权限。", 409)
    definition = _job(scope, job_id)
    revision = _digest(definition)
    if action == "preview":
        return {"jobId": job_id, "profile": scope.profile, "jobVersion": revision, "definition": definition}
    if args.get("jobVersion") != revision:
        raise _error("cron_job_changed", "任务定义已改变，请重新预览并授权。", 409)
    if scope_type == _PATROL:
        target, tools = _NO_TARGET, TOOL_NAMES
    else:
        target, tools = _target(args), args.get("tools")
        if (not isinstance(tools, list) or not tools or len(tools) > len(_SINGLE_TOOLS)
                or not all(isinstance(tool, str) and tool in _SINGLE_TOOLS for tool in tools)
                or len(set(tools)) != len(tools)):
            raise _error("cron_tool_denied", "必须逐项选择单目标授权允许的 Coder 工具。", 400)
    with _db(scope.home) as db:
        db.execute("""INSERT OR REPLACE INTO grants
                   (job, profile, principal, revision, workspace, agent, slot, tools, grant_id, scope_type, granted_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))""",
                   (job_id, scope.profile, scope.principal, revision, *target, json.dumps(sorted(tools)),
                    uuid.uuid4().hex, scope_type))
    return {"jobId": job_id, "jobVersion": revision, "profile": scope.profile, "scope": scope_type}


def _invalidate(home, grant_id):
    with _db(home) as db:
        db.execute("DELETE FROM grants WHERE grant_id=?", (grant_id,))


def _bound_cron():
    try:
        from gateway.session_context import bound_session_env
        return bound_session_env("HERMES_CRON_SESSION") == "1"
    except (ImportError, AttributeError):
        return False


def _authorized(execution, snapshot, name, args):
    home, profile, principal = identity._host_identity()
    if (snapshot is None or execution.source != "builtin" or execution.profile != profile
            or not isinstance(execution.scheduled_instant, str)
            or not isinstance(execution.execution_id, str) or not _RUN.fullmatch(execution.execution_id)):
        raise _error("cron_run_unsupported", "只接受 Hermes 内置调度触发的已验证运行。")
    job_id = _job_id(execution.job_id)
    evidence = snapshot(execution)
    if evidence is None or evidence[1] != (home, profile, principal):
        raise _error("cron_run_unverified", "无法核实这次运行的任务定义；不会使用当前存档代替。")
    try:
        instant = datetime.fromisoformat(execution.scheduled_instant)
        if instant.utcoffset() is None:
            raise ValueError
        occurrence = instant.astimezone(timezone.utc).isoformat()
    except (ValueError, OverflowError, OSError):
        raise _error("cron_run_unsupported", "无法确认 Hermes 计划触发时间。") from None
    scope = bridge.Scope(home, profile, principal, "hermes-cron:" + _digest([principal, profile, job_id, execution.execution_id]))
    with _db(home) as db:
        grant = db.execute("SELECT * FROM grants WHERE job=? AND profile=? AND principal=?",
                           (job_id, profile, principal)).fetchone()
    if grant is None:
        raise _error("cron_authorization_required", "请由机器 owner 在当前 profile 授权这条任务。")
    try:
        revision = _digest(_job(scope, job_id))
    except bridge.BridgeError as failure:
        if failure.code in ("cron_job_missing", "cron_job_inactive", "cron_job_unsupported"):
            _invalidate(home, grant["grant_id"])
        raise
    if revision != grant["revision"]:
        _invalidate(home, grant["grant_id"])
        raise _error("cron_job_changed", "存档任务定义已改变，旧授权已失效。")
    if evidence[0] != grant["revision"]:
        raise _error("cron_job_changed", "本次运行的冻结定义与当前授权版本不符，未执行。")
    scope_type = grant["scope_type"]
    stored_target = (grant["workspace"], grant["agent"], grant["slot"])
    if scope_type == _PATROL:
        if stored_target != _NO_TARGET:
            raise _error("cron_scope_denied", "巡检授权记录与其范围不匹配；本次调用已拒绝。")
        # 全权巡检使用现有工具的 Coder 登录、目标校验和操作保护，不套用单目标策略。
        return scope, None, occurrence, tuple(grant)
    if scope_type != _SINGLE_TARGET:
        raise _error("cron_scope_denied", "定时授权范围无效；本次调用已拒绝。")
    if name not in _SINGLE_TOOLS or name not in json.loads(grant["tools"]):
        raise _error("cron_tool_denied", "该工具未在定时任务的授权范围内。")
    target = _target(args)
    if target != stored_target:
        raise _error("cron_target_denied", "该 Coder 目标与定时任务授权不一致。")
    if name == "coder_send_task" and args.get("inputMode", "prompt") != "prompt":
        raise _error("cron_tool_denied", "后台只能向已确认的普通输入框派发任务。")
    return scope, target, occurrence, tuple(grant)


@contextmanager
def _target_lock(target):
    import fcntl
    from hermes_constants import get_routing_process_hermes_home
    launch = Path(get_routing_process_hermes_home()).resolve()
    fd = bridge._private_file(_directory(launch) / ("cron-target-" + _digest(target) + ".lock"),
                              os.O_CREAT | os.O_RDWR)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise _error("cron_target_busy", "已有定时任务正在向该目标派发，本次未发送。", 409) from None
        yield
    finally:
        os.close(fd)


async def call(name, args, kwargs, current, snapshot):
    execution = current() if current is not None else None
    if execution is None:
        if _bound_cron():
            raise _error("owner_required", "该 Hermes 调度调用没有可信运行身份。")
        return await bridge.call_tool(identity.tool_scope(kwargs), name, args)
    scope, target, occurrence, grant = _authorized(execution, snapshot, name, args)
    if target is None or name not in _WRITES:
        return await bridge.call_tool(scope, name, args)
    with _target_lock(target):
        key = execution.job_id, occurrence, name
        with _db(scope.home) as db:
            # 撤权和写入投递意图共享同一个事务边界。已经提交的投递意图视为已开始。
            db.execute("BEGIN IMMEDIATE")
            latest = db.execute("SELECT * FROM grants WHERE job=?", (execution.job_id,)).fetchone()
            if latest is None or tuple(latest) != grant:
                raise _error("cron_authorization_required", "授权已撤销或改动，本次未派发。")
            if _digest(_job(scope, execution.job_id)) != latest["revision"]:
                raise _error("cron_job_changed", "任务定义与授权版本不一致，本次未派发。")
            row = db.execute("SELECT state FROM dispatch WHERE job=? AND occurrence=? AND tool=?", key).fetchone()
            if row is not None:
                return {"delivery": row["state"], "taskStatus": "untracked", "code": "cron_not_replayed",
                        "message": "同一计划批次已有投递记录，未重发；请读取终端确认。"}
            db.execute("INSERT INTO dispatch VALUES (?, ?, ?, ?, 'unknown')", (*key, execution.execution_id))
        values = {**args}
        if name == "coder_send_task":
            values.update(requestId="cron-" + _digest([scope.owner, *key]), inputMode="prompt")
        result = await bridge.call_tool(scope, name, values)
        delivery = result.get("delivery")
        if delivery not in ("not_sent", "sent", "unknown"):
            delivery = "sent" if name == "coder_start_session" and result.get("connected") is True else "unknown"
        with _db(scope.home) as db:
            db.execute("UPDATE dispatch SET state=? WHERE job=? AND occurrence=? AND tool=?", (delivery, *key))
        return result
