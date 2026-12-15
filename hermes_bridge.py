"""Hermes 与私有 Node 核心之间的 Linux 连接层。"""
from __future__ import annotations

import atexit
import asyncio
from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import signal
import socket
import struct
import stat
import subprocess
import tempfile
import threading
import time
from typing import AsyncIterator

import anyio
import httpcore
import httpx

PLUGIN_ID = "coder-pilot"
PROTOCOL = 1
MAX_BODY = 24 * 1024
MAX_RESPONSE = 1024 * 1024
MAX_SOCKET_PATH_BYTES = 100
ROOT = Path(__file__).resolve().parent


class BridgeError(Exception):
    def __init__(self, code: str, message: str, status: int = 503):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status

    def body(self) -> dict:
        return {"error": {"code": self.code, "message": self.message}}


@dataclass(frozen=True)
class Scope:
    home: Path
    profile: str
    principal: str
    owner: str = ""

    @property
    def context(self) -> str:
        value = [str(self.home.resolve()), self.profile, self.principal]
        return hashlib.sha256(json.dumps(value, ensure_ascii=False).encode()).hexdigest()


def _private_dir(path: Path) -> None:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise BridgeError("runtime_permissions", "插件私有目录的类型或所有者不正确。")
    if stat.S_IMODE(info.st_mode) != 0o700:
        raise BridgeError("runtime_permissions", "插件私有目录权限不正确。")


def _private_file(path: Path, flags: int) -> int:
    fd = os.open(path, flags | os.O_NOFOLLOW, 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
        os.close(fd)
        raise BridgeError("runtime_permissions", "插件运行文件的类型或所有者不正确。")
    if stat.S_IMODE(info.st_mode) != 0o600:
        os.close(fd)
        raise BridgeError("runtime_permissions", "插件运行文件权限不正确。")
    return fd


def _atomic_json(path: Path, value: dict) -> None:
    if path.exists() or path.is_symlink():
        fd = _private_file(path, os.O_RDONLY)
        os.close(fd)
    fd, name = tempfile.mkstemp(prefix=".runtime-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(value, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def _process_stat(proc: Path) -> tuple[str, str]:
    fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
    return fields[0], fields[19]


def _process_start(pid: int) -> str | None:
    try:
        proc = Path(f"/proc/{pid}")
        if proc.stat().st_uid != os.getuid():
            return None
        state, start = _process_stat(proc)
        return None if state == "Z" else start
    except (OSError, IndexError):
        return None


def _recorded_process_exited(value: dict) -> bool:
    try:
        state, start = _process_stat(Path(f"/proc/{value['pid']}"))
        return state in ("Z", "X") or start != str(value["start"])
    except FileNotFoundError:
        return True
    except (OSError, IndexError):
        return False


def _live_clients(clients: dict) -> dict:
    alive = {}
    for key, value in clients.items():
        try:
            pid, start, *_ = key.split(":")
            if _process_start(int(pid)) == start:
                alive[key] = value
        except (ValueError, TypeError):
            pass
    return alive


class Runtime:
    def __init__(self, home: Path, root: Path = ROOT):
        self.home, self.root = home.resolve(), root.resolve()
        self.directory = self.home / "plugin-data" / PLUGIN_ID
        self.host = self.root / "lib" / "host.mjs"
        self.metadata = self.directory / "daemon.json"
        self.lock_path = self.directory / "daemon.lock"
        name = hashlib.sha256(str(self.directory).encode()).hexdigest()[:24]
        self.socket_name = f"{name}.sock"
        self.socket_root = self.directory / "run"
        if len(os.fsencode(self.socket_root / self.socket_name)) >= MAX_SOCKET_PATH_BYTES:
            self.socket_root = Path("/tmp") / f"coder-pilot-{os.getuid()}"
        self.socket = self.socket_root / self.socket_name
        # 进程临时目录只用于校验旧版记录。
        self.legacy_socket_root = Path(tempfile.gettempdir()) / f"coder-pilot-{os.getuid()}"
        self.client_key = f"{os.getpid()}:{_process_start(os.getpid())}:{secrets.token_hex(8)}"
        self.borrowed = False
        self.registered = False
        self.child: subprocess.Popen | None = None
        self.lock = threading.RLock()

    @contextmanager
    def locked(self):
        self._check_socket_path(self.directory)
        self._check_socket_path(self.socket_root)
        _private_dir(self.directory)
        self._check_run_ancestors()
        _private_dir(self.socket_root)
        fd = _private_file(self.lock_path, os.O_CREAT | os.O_RDWR)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

    def _roots(self) -> set[Path]:
        roots = {self.root, self.home / "plugins" / PLUGIN_ID}
        if self.home.parent.name == "profiles":
            roots.add(self.home.parent.parent / "plugins" / PLUGIN_ID)
        return {root.resolve() for root in roots}

    def _socket_roots(self) -> set[Path]:
        suffix = Path("cache") / "scratch" / f"coder-pilot-{os.getuid()}"
        roots = {self.socket_root, self.legacy_socket_root, self.home / suffix}
        if self.home.parent.name == "profiles":
            launch = self.home.parent.parent
            try:
                from hermes_constants import get_routing_process_hermes_home
            except ImportError:
                pass  # 独立桥接环境只能严格按 profiles/<name> 直接层级推导。
            else:
                try:
                    if Path(get_routing_process_hermes_home()).resolve() != launch:
                        return roots
                except (OSError, TypeError, ValueError):
                    raise BridgeError("runtime_conflict", "无法确认可信启动 home；已保留现有运行记录。") from None
            if self.home.parent == launch / "profiles":
                roots.add(launch / suffix)
        return roots

    def _socket_paths(self) -> set[Path]:
        # 新建 socket 只使用稳定名称。固定回退根也可能是旧版进程的临时目录。
        legacy_roots = (self._socket_roots() - {self.socket_root}) | {self.legacy_socket_root}
        legacy_names = {self.socket_name}
        legacy_names.update(hashlib.sha256(f"{self.directory}:{root}".encode()).hexdigest()[:24] + ".sock"
                            for root in self._roots())
        return {self.socket_root / self.socket_name} | {
            root / name for root in legacy_roots for name in legacy_names
        }

    @staticmethod
    def _check_socket_path(path: Path) -> None:
        try:
            if path.resolve() == path:
                return
        except (OSError, RuntimeError):
            raise BridgeError("runtime_conflict", "socket 路径无法安全校验；已保留现有文件。") from None
        raise BridgeError("runtime_conflict", "socket 路径经过符号链接；已保留现有文件。")

    def read_metadata(self) -> dict | None:
        if not self.metadata.exists() and not self.metadata.is_symlink():
            return None
        try:
            fd = _private_file(self.metadata, os.O_RDONLY)
            with os.fdopen(fd, "r", encoding="utf-8") as source:
                value = json.load(source)
            if (not isinstance(value, dict) or value.get("socket") not in {str(p) for p in self._socket_paths()}
                    or type(value.get("pid")) is not int or value["pid"] <= 0
                    or not re.fullmatch(r"[0-9]+", str(value.get("start", "")))
                    or not re.fullmatch(r"[a-f0-9]{64}", str(value.get("secret", "")))
                    or not isinstance(value.get("clients"), dict)
                    or type(value.get("inode")) is not int or type(value.get("device")) is not int
                    or ("protocol" in value and (type(value["protocol"]) is not int or value["protocol"] != PROTOCOL))):
                raise ValueError("metadata")
            return value
        except (OSError, ValueError, BridgeError):
            raise BridgeError("runtime_conflict", "插件运行记录不可用；请检查私有运行目录，不会覆盖已有连接。") from None

    def _check_run_ancestors(self) -> None:
        # Hermes 创建的 plugin-data 允许组写，插件自己的目录仍须为 0700。
        for directory in (self.directory.parent, self.directory):
            info = directory.lstat()
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & 0o002
                    or (directory == self.directory and stat.S_IMODE(info.st_mode) != 0o700)):
                raise BridgeError("runtime_permissions", "插件运行目录的类型、所有者或权限不正确。")

    def _socket_info(self, value: dict):
        path = Path(value["socket"])
        if path not in self._socket_paths():
            raise BridgeError("runtime_conflict", "socket 路径不属于当前 profile。")
        self._check_socket_path(path)
        try:
            if path.parent == self.socket_root:
                self._check_run_ancestors()
            else:
                scratch = path.parent.parent
                known_scratch = {self.home / "cache" / "scratch"}
                if self.home.parent.name == "profiles":
                    known_scratch.add(self.home.parent.parent / "cache" / "scratch")
                if path.parent != self.legacy_socket_root or scratch in known_scratch:
                    for directory in (scratch.parent, scratch):
                        entry = directory.lstat()
                        if not stat.S_ISDIR(entry.st_mode) or entry.st_uid != os.getuid():
                            raise BridgeError("runtime_conflict", "socket 上级目录不属于当前 profile。")
            parent = path.parent.lstat()
            if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid()
                    or stat.S_IMODE(parent.st_mode) != 0o700):
                raise BridgeError("runtime_conflict", "socket 父目录身份或权限不匹配；已保留现有文件。")
            info = path.lstat()
        except FileNotFoundError:
            return None
        except OSError:
            raise BridgeError("runtime_conflict", "socket 路径无法安全校验；已保留现有文件。") from None
        if (not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600
                or (info.st_dev, info.st_ino) != (value.get("device"), value.get("inode"))):
            raise BridgeError("runtime_conflict", "socket 身份或权限不匹配；已保留现有文件。")
        return info

    @staticmethod
    def _node_host(pid: int, start: str, node: str | None) -> Path | None:
        try:
            if not node or _process_start(pid) != start:
                return None
            proc = Path(f"/proc/{pid}")
            if not os.path.samefile(proc / "exe", node):
                return None
            args = (proc / "cmdline").read_bytes().split(b"\0")
            if len(args) == 3 and not args[-1]:
                return Path(os.fsdecode(args[1]))
        except (OSError, ValueError):
            pass
        return None

    def _host_identity(self, pid: int, start: str, value: dict, allow_version: bool) -> bool:
        node = os.environ.get("HERMES_CODER_NODE") or shutil.which("node")
        host = self._node_host(pid, start, node)
        if host is None:
            return False
        try:
            environment = (Path(f"/proc/{pid}") / "environ").read_bytes().split(b"\0")
            for key, expected in ((b"HERMES_CODER_STATE_DIR", str(self.directory / "contexts")),
                                  (b"HERMES_CODER_SOCKET", value["socket"])):
                matches = [entry[len(key) + 1:] for entry in environment if entry.startswith(key + b"=")]
                if matches != [os.fsencode(expected)]:
                    return False
            if host in {root / "lib" / "host.mjs" for root in self._roots()}:
                return True
            # 当前及原 TMPDIR 的稳定路径允许其他安装根，产物仍须匹配才能复用。
            stable_paths = {self.socket_root / self.socket_name, self.legacy_socket_root / self.socket_name}
            if (Path(value["socket"]) not in stable_paths or not host.is_absolute()
                    or host.name != "host.mjs" or host.parent.name != "lib" or host.resolve() != host):
                return False
            if host.read_bytes() == self.host.read_bytes():
                return True
            config = os.environ.get("HERMES_CODER_TERMINAL_CONFIG", "")
            current = hashlib.sha256(self.host.read_bytes() + b"\0" + config.encode()).hexdigest()
            return allow_version and value.get("fingerprint") != current
        except (OSError, ValueError):
            return False

    def _preflight(self, value: dict, *, allow_version: bool = False):
        info = self._socket_info(value)
        if info is not None and not self._host_identity(value["pid"], value["start"], value, allow_version):
            raise BridgeError("runtime_conflict", "私有 socket 的进程身份不匹配；已保留现有服务。")
        return info

    def _verify_peer(self, value: dict, peer, info, *, allow_version: bool = False) -> None:
        try:
            peer_pid, uid, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
            current = self._socket_info(value)
            if (peer_pid == value["pid"] and uid == os.getuid() and current is not None
                    and (current.st_dev, current.st_ino) == (info.st_dev, info.st_ino)
                    and self._host_identity(value["pid"], value["start"], value, allow_version)):
                return
        except (OSError, AttributeError, TypeError, struct.error):
            pass
        raise BridgeError("runtime_conflict", "私有 socket 的进程身份不匹配；已保留现有服务。")

    def probe(self, value: dict, *, allow_version: bool = False) -> bool:
        info = self._preflight(value, allow_version=allow_version)
        if info is None:
            return False
        pid, start = value["pid"], value["start"]
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
                peer.settimeout(1.0)
                peer.connect(value["socket"])
                self._verify_peer(value, peer, info, allow_version=allow_version)
                connection = http.client.HTTPConnection("localhost", timeout=1.0)
                connection.sock = peer
                connection.request("GET", "/health", headers={"Authorization": f"Bearer {value['secret']}"})
                response = connection.getresponse()
                data = json.loads(response.read(MAX_RESPONSE + 1))
                current = self._socket_info(value)
                if (response.status != 200 or data.get("ready") is not True
                        or data.get("pid") != pid or data.get("protocol") != PROTOCOL
                        or current is None or (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino)
                        or not self._host_identity(pid, start, value, allow_version)):
                    raise BridgeError("runtime_conflict", "私有 socket 的服务身份不匹配；已保留现有服务。")
                return True
        except (ConnectionRefusedError, FileNotFoundError):
            return False
        except (OSError, http.client.HTTPException, ValueError, AttributeError):
            raise BridgeError("runtime_unavailable", "私有核心未正常响应；请检查插件日志，不会自动重发输入。") from None

    def _remove_stale_socket(self, value: dict | None) -> bool:
        if value is None:
            if not self.socket.exists() and not self.socket.is_symlink():
                return False
            raise BridgeError("runtime_conflict", "socket 已被其他文件或服务占用，不会删除或替换。")
        if self._socket_info(value) is None:
            return False
        if not _recorded_process_exited(value):
            raise BridgeError("runtime_conflict", "socket 已被其他文件或服务占用，不会删除或替换。")
        # 其他进程可能仍持有监听句柄。只尝试连接，不发送请求或凭据。
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
                peer.settimeout(1.0)
                peer.connect(value["socket"])
        except ConnectionRefusedError:
            if _recorded_process_exited(value) and self._socket_info(value) is not None:
                Path(value["socket"]).unlink(missing_ok=True)
                return True
        except OSError:
            pass
        raise BridgeError("runtime_conflict", "无法确认 socket 已失效；已保留现有文件。")

    def _reclaim_orphan(self, value: dict, node: str | None, refusal: BridgeError) -> bool:
        pid, start = value["pid"], value["start"]
        installed_host = self.home / "plugins" / PLUGIN_ID / "lib" / "host.mjs"
        try:
            pidfd = os.pidfd_open(pid)
        except ProcessLookupError:
            return False
        except (AttributeError, OSError):
            raise refusal from None
        try:
            exited = select.poll()
            exited.register(pidfd, select.POLLIN)
            if exited.poll(0):
                return False
            if self._node_host(pid, start, node) != installed_host:
                raise refusal

            # 发送信号前，仍能连接的当前 socket 必须通过实际 peer 校验。
            info = self._socket_info(value) if value["socket"] == str(self.socket) else None
            if info is not None:
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
                    peer.settimeout(1.0)
                    try:
                        peer.connect(value["socket"])
                    except (ConnectionRefusedError, FileNotFoundError):
                        pass
                    else:
                        self._verify_peer(value, peer, info, allow_version=True)

            for signum in (signal.SIGTERM, signal.SIGKILL):
                if exited.poll(0):
                    break
                if self._node_host(pid, start, node) != installed_host:
                    raise refusal
                try:
                    signal.pidfd_send_signal(pidfd, signum)
                except ProcessLookupError:
                    break
                if exited.poll(3000):
                    break
            else:
                raise refusal
            if self.child is not None and self.child.pid == pid:
                self.child.poll()
            return True
        except (AttributeError, OSError):
            raise refusal from None
        finally:
            os.close(pidfd)

    def ensure(self) -> dict:
        with self.lock, self.locked():
            if not self.host.is_file():
                raise BridgeError("build_missing", "Node 核心产物缺失，请先构建或安装完整的 coder-pilot 包。")
            config = os.environ.get("HERMES_CODER_TERMINAL_CONFIG", "")
            fingerprint = hashlib.sha256(self.host.read_bytes() + b"\0" + config.encode()).hexdigest()
            value = self.read_metadata()
            legacy = value is not None and value["socket"] != str(self.socket)
            if value is not None and _recorded_process_exited(value):
                if legacy:
                    self._remove_stale_socket(None)
                if self._remove_stale_socket(value):
                    self.metadata.unlink()
                    value, legacy = None, False
            probe_error = None
            try:
                ready = value is not None and self.probe(value, allow_version=True)
            except BridgeError as error:
                if error.code != "runtime_unavailable":
                    raise
                probe_error = error
                ready = False
            if ready:
                if value.get("fingerprint") != fingerprint:
                    raise BridgeError("runtime_version", "核心产物已更新；请先结束旧插件进程再重载，不会中断现有会话。")
                if legacy:
                    self.borrowed = True
                    return value
                value["clients"] = _live_clients(value["clients"])
                value["clients"][self.client_key] = True
                _atomic_json(self.metadata, value)
                self.borrowed, self.registered = False, True
                return value
            if len(os.fsencode(self.socket)) >= MAX_SOCKET_PATH_BYTES:
                raise BridgeError("runtime_unavailable", f"插件 Unix socket 完整路径须少于 {MAX_SOCKET_PATH_BYTES} 字节。")
            node = os.environ.get("HERMES_CODER_NODE") or shutil.which("node")
            if value is not None:
                if legacy:
                    self._remove_stale_socket(None)
                    refusal = BridgeError("runtime_conflict", "旧版运行记录未就绪；已保留现有记录和 socket。")
                else:
                    refusal = BridgeError("runtime_unavailable", "已记录的核心进程仍在运行但未就绪，请检查插件日志。")
                recovered = self._reclaim_orphan(value, node, probe_error or refusal)
                if not recovered and (legacy or probe_error is not None):
                    raise probe_error or refusal
            self._remove_stale_socket(None if legacy else value)
            if not node:
                raise BridgeError("node_runtime", "未找到 Node，请配置 HERMES_CODER_NODE（要求 >=24.9.0）。")
            try:
                version = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=5, check=True).stdout.strip()
                match = re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)", version)
                if not match or tuple(map(int, match.groups())) < (24, 9, 0):
                    raise ValueError("node version")
            except (OSError, subprocess.SubprocessError, ValueError):
                raise BridgeError("node_runtime", "插件要求 Node >=24.9.0；请配置正确的 HERMES_CODER_NODE。") from None
            secret = secrets.token_hex(32)
            env = {**os.environ, "HERMES_CODER_SOCKET": str(self.socket),
                   "HERMES_CODER_BRIDGE_SECRET": secret,
                   "HERMES_CODER_STATE_DIR": str(self.directory / "contexts")}
            log_fd = _private_file(self.directory / "host.log", os.O_CREAT | os.O_WRONLY | os.O_APPEND)
            try:
                self.child = subprocess.Popen([node, str(self.host)], cwd=self.root, env=env,
                                              stdin=subprocess.DEVNULL, stdout=log_fd, stderr=log_fd,
                                              start_new_session=True)
            except OSError:
                raise BridgeError("runtime_start", "无法启动 Node 核心，请检查 Node 路径及插件目录权限。") from None
            finally:
                os.close(log_fd)
            value = {"pid": self.child.pid, "start": _process_start(self.child.pid), "secret": secret,
                     "socket": str(self.socket), "fingerprint": fingerprint,
                     "clients": {self.client_key: True}, "inode": None, "device": None}
            try:
                if value["start"] is None:
                    raise BridgeError("runtime_start", "Node 核心启动失败，请检查插件私有 host.log。")
                _atomic_json(self.metadata, value)
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline:
                    if self.child.poll() is not None:
                        raise BridgeError("runtime_start", "Node 核心启动失败，请检查插件私有 host.log。")
                    if self.socket.exists():
                        info = self.socket.lstat()
                        value.update(inode=info.st_ino, device=info.st_dev)
                        if self.probe(value):
                            current = self.socket.lstat()
                            if (not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid()
                                    or (info.st_dev, info.st_ino) != (current.st_dev, current.st_ino)):
                                raise BridgeError("runtime_conflict", "socket 在就绪检查期间发生变化，不会删除或替换。")
                            value.update(inode=info.st_ino, device=info.st_dev)
                            _atomic_json(self.metadata, value)
                            self.borrowed, self.registered = False, True
                            return value
                    time.sleep(0.05)
                raise BridgeError("runtime_start", "Node 核心就绪超时，请检查插件私有 host.log。")
            except BaseException:
                if self.child.poll() is None:
                    self.child.terminate()
                    try:
                        self.child.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        self.child.kill()
                self.child.wait()
                # 未认证的 socket 不能按启动期间观察到的 inode 删除。
                if not self.socket.exists() and not self.socket.is_symlink():
                    self.metadata.unlink(missing_ok=True)
                raise

    def close(self) -> None:
        if self.borrowed or not self.registered or not self.directory.exists():
            return
        with self.lock, self.locked():
            value = self.read_metadata()
            config = os.environ.get("HERMES_CODER_TERMINAL_CONFIG", "")
            try:
                fingerprint = hashlib.sha256(self.host.read_bytes() + b"\0" + config.encode()).hexdigest()
            except OSError:
                return
            if (not value or value.get("fingerprint") != fingerprint
                    or self.client_key not in value["clients"] or not self.probe(value)):
                return
            value["clients"] = _live_clients(value["clients"])
            value["clients"].pop(self.client_key, None)
            _atomic_json(self.metadata, value)
            self.registered = False
            if value["clients"]:
                return
            try:
                pidfd = os.pidfd_open(value["pid"])
            except (AttributeError, OSError):
                return
            try:
                if _process_start(value["pid"]) != value.get("start"):
                    return
                signal.pidfd_send_signal(pidfd, signal.SIGTERM)
            finally:
                os.close(pidfd)
            if self.child is not None and self.child.pid == value["pid"]:
                try:
                    self.child.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    return
            else:
                deadline = time.monotonic() + 3
                while _process_start(value["pid"]) == value.get("start") and time.monotonic() < deadline:
                    time.sleep(0.05)
            if _process_start(value["pid"]) != value.get("start"):
                self._remove_stale_socket(value)
                self.metadata.unlink(missing_ok=True)


_runtimes: dict[tuple[str, str], Runtime] = {}
_runtimes_lock = threading.RLock()


def runtime(home: Path, root: Path = ROOT) -> Runtime:
    key = (str(home.resolve()), str(root.resolve()))
    with _runtimes_lock:
        if key not in _runtimes:
            _runtimes[key] = Runtime(home, root)
        return _runtimes[key]


def close_all() -> None:
    with _runtimes_lock:
        for instance in _runtimes.values():
            try:
                instance.close()
            except (BridgeError, OSError):
                pass
        _runtimes.clear()


atexit.register(close_all)


class _VerifiedUnixBackend:
    """在 httpcore 发送任何请求字节前认证实际连接。"""

    def __init__(self, backend, instance: Runtime, value: dict):
        self.backend, self.instance, self.value = backend, instance, value

    async def connect_unix_socket(self, path, timeout=None, socket_options=None):
        if path != self.value["socket"]:
            raise BridgeError("runtime_conflict", "请求的 socket 路径不匹配。")
        info = await asyncio.to_thread(self.instance._preflight, self.value)
        if info is None:
            raise BridgeError("runtime_conflict", "私有 socket 不存在；已保留现有记录。")
        stream = await self.backend.connect_unix_socket(path, timeout=timeout, socket_options=socket_options)
        try:
            peer = stream.get_extra_info("socket")
            self.instance._verify_peer(self.value, peer, info)
            return stream
        except BaseException:
            with anyio.CancelScope(shield=True):
                await stream.aclose()
            raise

    async def connect_tcp(self, *args, **kwargs):
        raise BridgeError("runtime_conflict", "私有核心不允许 TCP 连接。")

    async def sleep(self, seconds):
        return await self.backend.sleep(seconds)


def _verified_transport(instance: Runtime, value: dict):
    # 仅启用已验证其连接池接入方式的版本；升级依赖时须重新验证。
    if httpx.__version__ != "0.28.1" or httpcore.__version__ != "1.0.9":
        raise BridgeError("runtime_unavailable", "当前 HTTP 传输版本尚未通过安全校验。")
    transport = httpx.AsyncHTTPTransport(uds=value["socket"])
    try:
        pool = transport._pool
        if type(pool) is not httpcore.AsyncConnectionPool:
            raise AttributeError("unsupported pool")
        backend = pool._network_backend
        if not all(callable(getattr(backend, name, None)) for name in ("connect_unix_socket", "connect_tcp", "sleep")):
            raise AttributeError("unsupported backend")
        pool._network_backend = _VerifiedUnixBackend(backend, instance, value)
        if not isinstance(pool._network_backend, _VerifiedUnixBackend):
            raise AttributeError("unsupported backend")
    except (AttributeError, TypeError):
        raise BridgeError("runtime_unavailable", "当前 HTTP 传输不支持安全的 Unix socket 校验。") from None
    return transport


async def open_response(scope: Scope, method: str, path: str, body: bytes = b"", query: str = "", *, read_timeout: float = 35):
    if len(body) > MAX_BODY:
        raise BridgeError("body_size", "请求体不能超过 24 KiB。", 413)
    if not path.startswith("/") or ".." in path.split("/"):
        raise BridgeError("invalid_path", "不支持的插件路径。", 400)
    instance = runtime(scope.home)
    value = await asyncio.to_thread(instance.ensure)
    headers = {"Authorization": f"Bearer {value['secret']}", "X-Coder-Pilot-Context": scope.context}
    if scope.owner:
        headers["X-Coder-Pilot-Owner"] = scope.owner
    if method == "POST":
        headers["Content-Type"] = "application/json"
    client = httpx.AsyncClient(transport=_verified_transport(instance, value),
                               timeout=httpx.Timeout(60, read=read_timeout))
    try:
        url = "http://localhost" + path + ("?" + query if query else "")
        request = client.build_request(method, url, content=body or None, headers=headers)
        response = await client.send(request, stream=True)
        return client, response
    except BaseException:
        with anyio.CancelScope(shield=True):
            await client.aclose()
        raise


async def close_response(client, response) -> None:
    with anyio.CancelScope(shield=True):
        try:
            await response.aclose()
        finally:
            await client.aclose()


async def response_bytes(response, limit: int = MAX_RESPONSE) -> bytes:
    output = bytearray()
    async for chunk in response.aiter_bytes():
        output.extend(chunk)
        if len(output) > limit:
            raise BridgeError("response_size", "返回内容过大，请缩小查询范围。", 502)
    return bytes(output)


async def call_tool(scope: Scope, name: str, args: dict) -> dict:
    body = json.dumps(args, ensure_ascii=False).encode()
    client = response = None
    try:
        options = {"read_timeout": 75} if name in ("coder_upload_file", "coder_download_file") else {}
        client, response = await open_response(scope, "POST", f"/internal/tools/{name}", body, **options)
        raw = await response_bytes(response, 64 * 1024)
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise BridgeError("invalid_response", "工具返回格式不正确。", 502)
        return value
    except httpx.HTTPError:
        if name in ("coder_send_task", "coder_interrupt", "coder_send_keys", "coder_stop_session"):
            result = {"requestId": args.get("requestId"), "delivery": "unknown", "taskStatus": "untracked",
                      "code": "bridge_disconnected", "message": "核心连接中断，投递结果未知；请读取终端检查，不会自动重发。"}
            if name == "coder_stop_session":
                result["sessionState"] = "unknown"
            return result
        return BridgeError("bridge_disconnected", "核心连接中断；请检查连接后重新读取。").body()
    finally:
        if response is not None:
            await close_response(client, response)
