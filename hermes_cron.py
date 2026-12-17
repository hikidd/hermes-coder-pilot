"""Hermes 定时任务与看板 worker 授权。分别校验宿主运行身份和 owner 授权。"""
from __future__ import annotations

from contextlib import closing, contextmanager
import hashlib
import _imp
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import uuid
from functools import wraps
from threading import Lock

from . import hermes_bridge as bridge, hermes_identity as identity

# Hermes 2026.9.24 stable / 3158e077。公开运行身份只暴露 ID，不暴露执行定义。
# 只在已审查的源码上观察 Gateway 的冻结定义；不改变宿主的调度行为。
_HOST_FILES = {
    "scheduler": "0ccfb49b7563785aadc3e1e66ddaa2e319feb3021cd03ab083069493aba19e9a",
    "execution_identity": "d0e7a2bb5b7383a30761c102662b271184c2d6935d8dfd03ad7db3449b9c7699",
    "jobs": "91e9fe440fedc101ac87f1f086ad10ea7e0d9cecf0b997373267d37be4f67c41",
    "job_definition": "4734388d4b6898963a2a310a5a6019f1bd8e5bffd5c9327ed0816f353bfb2869",
    "session_cron": "6f7b434b272eab87ed549a8ccdb55ed26a683bfed46594a82ace72b202a96232",
    "scheduler_authority": "7076fe60f31264acbaacbcb1865190fb5e3588c9313639d9645da6b8a8505757",
    "executions": "181516984e3f324440551157da308fca8d437b1da24990c09cc8f414d85a2fc7",
}
_PATROL = "patrol"
TOOL_NAMES = frozenset({
    "coder_list_workspaces", "coder_list_sessions", "coder_start_session", "coder_read_output",
    "coder_read_transcript", "coder_send_task", "coder_send_keys", "coder_interrupt", "coder_stop_session",
    "coder_upload_file", "coder_download_file",
})
_HEX = re.compile(r"[a-f0-9]{12}")
_MARKER = "_coder_pilot_cron_capture_v2"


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


def _host_modules():
    try:
        from cron import execution_identity, executions, job_definition, jobs, scheduler, scheduler_authority
        from gateway import session_cron
        modules = (scheduler, execution_identity, jobs, job_definition, session_cron, scheduler_authority, executions)
        files = [Path(module.__file__).resolve() for module in modules]
        if len({file.parent.parent for file in files}) != 1:
            return None
        for name, file in zip(_HOST_FILES, files):
            if hashlib.sha256(file.read_bytes().replace(b"\r\n", b"\n")).hexdigest() != _HOST_FILES[name]:
                return None
        return execution_identity, jobs, job_definition, session_cron, executions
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
    host, jobs, job_definition, gateway, executions = modules
    fields = job_definition.JOB_DEFINITION_FIELDS | {"interpreter"}
    _imp.acquire_lock()
    try:
        run = gateway._run_identified
        capture = getattr(run, _MARKER, None)
        if capture is None:
            if run.__module__ != gateway.__name__:
                return current, None, None
            admitted, guard, users = {}, Lock(), set()

            @wraps(run)
            def observe_run(run_job, job, execution_id, **kwargs):
                @wraps(run_job)
                def after_bind(frozen_job, **options):
                    admission = None
                    try:
                        execution = host.current_cron_execution()
                        record = executions.get_execution(execution_id) if execution is not None else None
                        # 手动或跨进程调度也有同一 profile 的持久运行记录，以及 Gateway 冻结的真实定义。
                        if (record and record["status"] == "running" and execution.execution_id == execution_id
                                and frozen_job["id"] == execution.job_id == record["job_id"]
                                and execution.started_at == record["started_at"]
                                and execution.source == record["source"]
                                and execution.scheduled_instant == record["scheduled_instant"]):
                            normalized = jobs._normalize_job_record(frozen_job)
                            proof = _digest(_definition(normalized, fields)), identity._host_identity()
                            with guard:
                                admission = id(execution)
                                admitted[admission] = proof
                    except Exception:
                        # 观察失败只影响插件授权，Hermes 仍照常运行。
                        pass
                    try:
                        return run_job(frozen_job, **options)
                    finally:
                        if admission is not None:
                            with guard:
                                del admitted[admission]
                return run(after_bind, job, execution_id, **kwargs)

            capture = (run, observe_run, admitted, guard, users)
            setattr(observe_run, _MARKER, capture)
            gateway._run_identified = observe_run
        run, observe_run, admitted, guard, users = capture
        registration = object()
        users.add(registration)
    finally:
        _imp.release_lock()

    def snapshot(execution):
        if gateway._run_identified is observe_run:
            with guard:
                return admitted.get(id(execution))
        return None

    def uninstall():
        _imp.acquire_lock()
        try:
            users.discard(registration)
            if not users and gateway._run_identified is observe_run:
                gateway._run_identified = run
        finally:
            _imp.release_lock()

    return current, snapshot, uninstall


def _job_id(value):
    if not isinstance(value, str) or not _HEX.fullmatch(value):
        raise _error("invalid_job", "必须提供 Hermes 的 12 位定时任务 ID。", 400)
    return value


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
            yield db
    except (OSError, sqlite3.Error):
        raise _error("cron_storage_unavailable", "定时授权记录不可用。", 503) from None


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
    db.execute("""CREATE TABLE IF NOT EXISTS kanban_grants (
        profile TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        updated_at TEXT NOT NULL)""")


def _job(scope, job_id):
    from cron.jobs import _normalize_job_record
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
    fields = JOB_DEFINITION_FIELDS | {"interpreter"}
    return _definition(_normalize_job_record(matches[0]), fields)


def manage(scope, action, args):
    """仅从 Hermes 已认证的管理 HTTP 路径调用，不注册为模型工具。"""
    if bridge.IS_WINDOWS:
        raise _error("cron_host_unsupported", "当前平台不支持 CoderPilot 定时授权。", 409)
    if not isinstance(args, dict):
        raise _error("invalid_args", "请求参数必须是 JSON 对象。", 400)
    if action == "grants":
        with _db(scope.home) as db:
            rows = db.execute("""SELECT job, revision, tools, granted_at, scope_type AS scope FROM grants
                               WHERE profile=? AND principal=? AND scope_type=? ORDER BY job""",
                              (scope.profile, scope.principal, _PATROL))
            return {"profile": scope.profile, "grants": [{**row, "tools": json.loads(row["tools"])} for row in rows]}
    job_id = _job_id(args.get("jobId"))
    keys = {"jobId"}
    if action == "grant":
        if args.get("scope") != _PATROL:
            raise _error("cron_scope_denied", "定时任务须由 owner 显式授予 patrol。", 400)
        keys |= {"jobVersion", "scope"}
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
    # 保留旧表结构，旧单目标记录须由 owner 显式替换才会获得 patrol。
    with _db(scope.home) as db:
        db.execute("""INSERT OR REPLACE INTO grants
                   (job, profile, principal, revision, workspace, agent, slot, tools, grant_id, scope_type, granted_at)
                   VALUES (?, ?, ?, ?, '', '', 0, ?, ?, ?, datetime('now'))""",
                   (job_id, scope.profile, scope.principal, revision, json.dumps(sorted(TOOL_NAMES)),
                    uuid.uuid4().hex, _PATROL))
    return {"jobId": job_id, "jobVersion": revision, "profile": scope.profile, "scope": _PATROL}


def _invalidate(home, grant_id):
    with _db(home) as db:
        db.execute("DELETE FROM grants WHERE grant_id=?", (grant_id,))


def _bound_cron():
    try:
        from gateway.session_context import bound_session_env
        return bound_session_env("HERMES_CRON_SESSION") == "1"
    except (ImportError, AttributeError):
        return False


def _authorized(execution, snapshot):
    home, profile, principal = identity._host_identity()
    if snapshot is None or execution.profile != profile:
        raise _error("cron_run_unsupported", "无法在当前 profile 验证 Hermes 定时任务运行。")
    job_id = _job_id(execution.job_id)
    evidence = snapshot(execution)
    if evidence is None or evidence[1] != (home, profile, principal):
        raise _error("cron_run_unverified", "无法核实这次运行的任务定义；不会使用当前存档代替。")
    scope = bridge.Scope(home, profile, principal, "hermes-cron:" + _digest([principal, profile, job_id, execution.execution_id]))
    with _db(home) as db:
        grant = db.execute("SELECT revision, grant_id FROM grants WHERE job=? AND profile=? AND principal=? AND scope_type=?",
                           (job_id, profile, principal, _PATROL)).fetchone()
    if grant is None:
        raise _error("cron_authorization_required", "请由机器 owner 在当前 profile 为这条任务授予 patrol。")
    try:
        revision = _digest(_job(scope, job_id))
    except bridge.BridgeError as failure:
        if failure.code == "cron_job_missing":
            _invalidate(home, grant["grant_id"])
        raise
    if revision != grant["revision"]:
        _invalidate(home, grant["grant_id"])
        raise _error("cron_job_changed", "存档任务定义已改变，旧授权已失效。")
    if evidence[0] != grant["revision"]:
        raise _error("cron_job_changed", "本次运行的冻结定义与当前授权版本不符，未执行。")
    # 读取任务定义期间可能发生撤权或重新授权，交付给桥接前再核对一次。
    with _db(home) as db:
        if db.execute("SELECT 1 FROM grants WHERE job=? AND grant_id=?", (job_id, grant["grant_id"])).fetchone() is None:
            raise _error("cron_authorization_required", "授权已撤销或改动，本次未执行。")
    return scope


def manage_kanban(scope, action, args):
    """只接收 Dashboard 的已认证 scope，授权范围固定为当前 profile。"""
    if bridge.IS_WINDOWS:
        raise _error("kanban_host_unsupported", "当前平台不支持 CoderPilot 看板授权。", 409)
    if not isinstance(args, dict) or args:
        raise _error("invalid_args", "看板授权接口只接受空 JSON 对象。", 400)
    with _db(scope.home) as db:
        if action in ("grant", "revoke"):
            db.execute("""INSERT INTO kanban_grants (profile, enabled, updated_at) VALUES (?, ?, datetime('now'))
                          ON CONFLICT(profile) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at
                          WHERE kanban_grants.enabled != excluded.enabled""", (scope.profile, action == "grant"))
        row = db.execute("SELECT enabled, updated_at FROM kanban_grants WHERE profile=?", (scope.profile,)).fetchone()
    return {"profile": scope.profile, "enabled": bool(row and row["enabled"]),
            "updatedAt": row["updated_at"] if row else None}


def _unbound_session():
    try:
        from gateway.session_context import bound_session_key
        return not bound_session_key()
    except (ImportError, AttributeError):
        return False


def _kanban_profile(value, resolve_profile_env):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("缺少看板任务 profile。")
    path = Path(value)
    return (path if path.is_absolute() else Path(resolve_profile_env(value))).resolve()


def _kanban_scope():
    if bridge.IS_WINDOWS:
        return None
    try:
        from gateway.session_policy import active_policy

        policy = active_policy()
        if policy is None or policy.source != "kanban" or policy.platform != "cli":
            return None
        context = json.loads(policy.kanban_json)
        db_path, task_id, run_id, claim_lock, launch_profile = (
            context[key] for key in ("db", "task_id", "run_id", "claim_lock", "profile"))
        if (not all(isinstance(value, str) and value.strip() for value in (db_path, task_id, claim_lock))
                or type(run_id) is not int or run_id <= 0):
            return None

        from hermes_cli.profiles import resolve_profile_env

        home, profile, principal = identity._host_identity()
        if _kanban_profile(launch_profile, resolve_profile_env) != home:
            return None
        # 启动策略来自 gateway，任务状态和领取凭据仍须在每次调用时重新核对。
        path = Path(db_path)
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            task = db.execute("SELECT status, current_run_id, claim_lock, assignee FROM tasks WHERE id=?",
                              (task_id,)).fetchone()
        if (task is None or task[:3] != ("running", run_id, claim_lock)
                or _kanban_profile(task[3], resolve_profile_env) != home):
            return None
        with _db(home) as db:
            grant = db.execute("SELECT enabled FROM kanban_grants WHERE profile=?", (profile,)).fetchone()
        if grant is None or grant["enabled"] != 1:
            return None
        # 保留当前 profile 的 Coder 登录，用看板库和任务标识隔离工具请求所有者。
        return bridge.Scope(home, profile, principal, "hermes-kanban:" + _digest([db_path, task_id]))
    except (ImportError, AttributeError, KeyError, TypeError, ValueError, OSError,
            RuntimeError, sqlite3.Error, bridge.BridgeError):
        return None


async def call(name, args, kwargs, current, snapshot):
    execution = current() if current is not None else None
    if execution is not None:
        scope = _authorized(execution, snapshot)
    elif _bound_cron():
        raise _error("owner_required", "该 Hermes 调度调用没有可信运行身份。")
    elif _unbound_session():
        scope = _kanban_scope()
        if scope is None:
            raise _error("owner_required", "工具必须从已绑定的 Hermes 会话调用。")
    else:
        scope = identity.tool_scope(kwargs)
    return await bridge.call_tool(scope, name, args)
