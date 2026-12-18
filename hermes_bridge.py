"""Hermes 与私有 Node 核心之间的连接层。"""
from __future__ import annotations

import atexit
import asyncio
from contextlib import contextmanager
import csv
from dataclasses import dataclass
import errno
from functools import cache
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

IS_WINDOWS = os.name == "nt"
if IS_WINDOWS:
    import msvcrt
else:
    import fcntl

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
    if IS_WINDOWS:
        # Windows 文件位于已校验 ACL 的目录；拒绝符号链接及其他重解析点。
        try:
            _windows_entry(path, stat.S_ISREG)
        except FileNotFoundError:
            pass
        fd = os.open(path, flags | os.O_BINARY, 0o600)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise BridgeError("runtime_permissions", "插件运行文件类型不正确。")
        return fd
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
            if IS_WINDOWS:
                _windows_command("icacls.exe", name, "/grant:r", f"*{_windows_sid()}:(F)", "/inheritance:r")
            json.dump(value, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


@cache
def _windows_psutil():
    try:
        import psutil
    except ImportError:
        raise BridgeError("runtime_dependency", "Windows 桥接需要在 Hermes 网关的 Python 环境中安装 psutil。") from None
    return psutil


def _windows_command(program: str, *args: str, env: dict | None = None) -> str:
    system_root = Path(os.environ.get("SystemRoot", ""))
    if not system_root.is_absolute():
        raise BridgeError("runtime_permissions", "无法确认 Windows 系统目录。")
    try:
        return subprocess.run([str(system_root / "System32" / program), *args], env=env,
                              capture_output=True, text=True, errors="replace", check=True, timeout=10,
                              creationflags=subprocess.CREATE_NO_WINDOW).stdout
    except (OSError, subprocess.SubprocessError):
        raise BridgeError("runtime_permissions", "无法确认或设置 Windows 插件运行目录的访问权限。") from None


@cache
def _windows_sid() -> str:
    rows = list(csv.reader(_windows_command("whoami.exe", "/user", "/fo", "csv", "/nh").splitlines()))
    if len(rows) != 1 or len(rows[0]) != 2 or not re.fullmatch(r"S-1-(?:[0-9]+-)*[0-9]+", rows[0][1]):
        raise BridgeError("runtime_permissions", "无法确认当前 Windows 用户的 SID。")
    return rows[0][1]


def _windows_entry(path: Path, expected_type):
    info = path.lstat()
    if not expected_type(info.st_mode) or info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise BridgeError("runtime_permissions", "插件运行路径类型不正确或经过 Windows 重解析点。")
    return info


def _windows_private_dir(path: Path) -> None:
    # 在创建目录时一并设置受保护的 DACL，文件在首次写入前就只允许当前用户访问。
    _windows_command("WindowsPowerShell/v1.0/powershell.exe", "-NoProfile", "-NonInteractive", "-Command", r"""
$ErrorActionPreference = 'Stop'
$path = $env:CODER_PILOT_ACL_PATH
$sid = [System.Security.Principal.SecurityIdentifier]::new($env:CODER_PILOT_ACL_SID)
$wanted = [System.Security.AccessControl.DirectorySecurity]::new()
$wanted.SetAccessRuleProtection($true, $false)
$wanted.SetOwner($sid)
$wanted.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
    $sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
$directory = [System.IO.Directory]::CreateDirectory($path, $wanted)
if ($directory.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Reparse point' }
$actual = $directory.GetAccessControl()
$rules = @($actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
if ($actual.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $sid -or
    !$actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
    $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or $rules[0].PropagationFlags -ne 'None') {
    throw 'Unexpected directory ACL'
}
""", env={**os.environ, "CODER_PILOT_ACL_PATH": str(path), "CODER_PILOT_ACL_SID": _windows_sid()})


def _node_executable() -> str | None:
    node = os.environ.get("HERMES_CODER_NODE") or shutil.which("node")
    return shutil.which(node) if IS_WINDOWS and node else node


def _check_node_version(node: str | None) -> None:
    if not node:
        raise BridgeError("node_runtime", "未找到 Node，请配置 HERMES_CODER_NODE（要求 >=24.9.0）。")
    try:
        version = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=5, check=True).stdout.strip()
        match = re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)", version)
        if not match or tuple(map(int, match.groups())) < (24, 9, 0):
            raise ValueError("node version")
    except (OSError, subprocess.SubprocessError, ValueError):
        raise BridgeError("node_runtime", "插件要求 Node >=24.9.0；请配置正确的 HERMES_CODER_NODE。") from None


def _process_stat(proc: Path) -> tuple[str, str]:
    fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
    return fields[0], fields[19]


def _process_start(pid: int) -> str | None:
    if IS_WINDOWS:
        psutil = _windows_psutil()
        try:
            return str(int(psutil.Process(pid).create_time()))
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            return None
    try:
        proc = Path(f"/proc/{pid}")
        if proc.stat().st_uid != os.getuid():
            return None
        state, start = _process_stat(proc)
        return None if state == "Z" else start
    except (OSError, IndexError):
        return None


def _recorded_process_exited(value: dict) -> bool:
    if IS_WINDOWS:
        psutil = _windows_psutil()
        try:
            return str(int(psutil.Process(value["pid"]).create_time())) != value["start"]
        except psutil.NoSuchProcess:
            return True
        except psutil.AccessDenied:
            return False
    try:
        state, start = _process_stat(Path(f"/proc/{value['pid']}"))
        return state in ("Z", "X") or start != str(value["start"])
    except FileNotFoundError:
        # /proc 可能隐藏仍存活的进程。用信号 0 区分不可见和不存在。
        try:
            os.kill(value["pid"], 0)
        except ProcessLookupError:
            return True
        except (OSError, OverflowError):
            pass
        return False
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


class _RuntimeBase:
    def __init__(self, home: Path, root: Path):
        self.home, self.root = home.resolve(), root.resolve()
        self.directory = self.home / "plugin-data" / PLUGIN_ID
        self.host = self.root / "lib" / "host.mjs"
        self.metadata = self.directory / "daemon.json"
        self.lock_path = self.directory / "daemon.lock"
        self.client_key = f"{os.getpid()}:{_process_start(os.getpid())}:{secrets.token_hex(8)}"
        self.registered = False
        self.child: subprocess.Popen | None = None
        self.lock = threading.RLock()


class Runtime(_RuntimeBase):
    def __init__(self, home: Path, root: Path = ROOT):
        super().__init__(home, root)
        name = hashlib.sha256(str(self.directory).encode()).hexdigest()[:24]
        self.socket_name = f"{name}.sock"
        self.socket_root = self.directory / "run"
        if len(os.fsencode(self.socket_root / self.socket_name)) >= MAX_SOCKET_PATH_BYTES:
            self.socket_root = Path("/tmp") / f"coder-pilot-{os.getuid()}"
        self.socket = self.socket_root / self.socket_name
        # 进程临时目录只用于校验旧版记录。
        self.legacy_socket_root = Path(tempfile.gettempdir()) / f"coder-pilot-{os.getuid()}"
        self.borrowed = False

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

    def read_metadata(self, *, allow_incomplete_start: bool = False) -> dict | None:
        if not self.metadata.exists() and not self.metadata.is_symlink():
            return None
        try:
            fd = _private_file(self.metadata, os.O_RDONLY)
            with os.fdopen(fd, "r", encoding="utf-8") as source:
                value = json.load(source)
            if (not isinstance(value, dict) or not isinstance(value.get("socket"), str)
                    or value["socket"] not in {str(p) for p in self._socket_paths()}
                    or type(value.get("pid")) is not int or value["pid"] <= 0
                    or not re.fullmatch(r"[0-9]+", str(value.get("start", "")))
                    or not re.fullmatch(r"[a-f0-9]{64}", str(value.get("secret", "")))
                    or not isinstance(value.get("clients"), dict)
                    or ("protocol" in value and (type(value["protocol"]) is not int or value["protocol"] != PROTOCOL))):
                raise ValueError("metadata")
            if type(value.get("inode")) is not int or type(value.get("device")) is not int:
                if not (allow_incomplete_start and value["socket"] == str(self.socket)
                        and "inode" in value and "device" in value
                        and value["inode"] is None and value["device"] is None):
                    raise ValueError("metadata socket identity")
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

    def _socket_info(self, value: dict, *, incomplete_start: bool = False):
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
        expected = value.get("device"), value.get("inode")
        # Node 在 bind 时使用 umask 077，就绪前才收紧为 0600。
        modes = (0o600, 0o700) if incomplete_start else (0o600,)
        if (not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) not in modes
                or (expected != (info.st_dev, info.st_ino)
                    and not (incomplete_start and expected == (None, None)))):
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

    @staticmethod
    def _socket_unbound(info: os.stat_result) -> bool:
        # 仅 bind 的 socket 也会拒绝连接。用 UNIX_DIAG_VFS 按设备号和 inode
        # 检查内核是否仍持有该文件，涵盖通过目录 fd 或其他路径绑定的情况。
        netlink_sock_diag, sock_diag_by_family = 4, 20
        nlmsg_done, nlm_f_request_dump, nlm_f_dump_intr = 3, 0x301, 0x10
        udiag_show_vfs, unix_diag_vfs = 2, 1
        identity = (info.st_ino & 0xFFFFFFFF, (os.major(info.st_dev) << 20) | os.minor(info.st_dev))
        header = struct.Struct("=IHHII")
        request = struct.pack("=BBHIIIII", socket.AF_UNIX, 0, 0, 0xFFFFFFFF,
                              0, udiag_show_vfs, 0xFFFFFFFF, 0xFFFFFFFF)
        try:
            with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, netlink_sock_diag) as diag:
                diag.settimeout(1.0)
                diag.sendto(header.pack(header.size + len(request), sock_diag_by_family,
                                        nlm_f_request_dump, 1, 0) + request, (0, 0))
                while True:
                    data, _, flags, sender = diag.recvmsg(65536)
                    if not data or sender[0] != 0 or flags & socket.MSG_TRUNC:
                        return False
                    offset = 0
                    while offset < len(data):
                        length, kind, flags, sequence, _ = header.unpack_from(data, offset)
                        if (not header.size <= length <= len(data) - offset
                                or sequence != 1 or flags & nlm_f_dump_intr):
                            return False
                        payload = data[offset + header.size:offset + length]
                        if kind == nlmsg_done:
                            return struct.unpack_from("=i", payload)[0] == 0
                        if kind != sock_diag_by_family or len(payload) < 16:
                            return False
                        attribute = 16  # unix_diag_msg 的长度。
                        while attribute < len(payload):
                            size, kind = struct.unpack_from("=HH", payload, attribute)
                            if not 4 <= size <= len(payload) - attribute:
                                return False
                            if kind == unix_diag_vfs:
                                if size != 12 or struct.unpack_from("=II", payload, attribute + 4) == identity:
                                    return False
                            attribute += (size + 3) & ~3
                        offset += (length + 3) & ~3
        except (AttributeError, OSError, struct.error):
            return False

    def _remove_stale_socket(self, value: dict | None, *, incomplete_start: bool = False) -> bool:
        if value is None:
            if not self.socket.exists() and not self.socket.is_symlink():
                return False
            raise BridgeError("runtime_conflict", "socket 已被其他文件或服务占用，不会删除或替换。")
        info = self._socket_info(value, incomplete_start=incomplete_start)
        if (incomplete_start or info is not None) and not _recorded_process_exited(value):
            raise BridgeError("runtime_conflict", "socket 已被其他文件或服务占用，不会删除或替换。")
        if info is None:
            return False
        # 其他进程可能仍持有监听句柄。只尝试连接，不发送请求或凭据。
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
                peer.settimeout(1.0)
                peer.connect(value["socket"])
        except ConnectionRefusedError:
            observed = {**value, "device": info.st_dev, "inode": info.st_ino} if incomplete_start else value
            if ((not incomplete_start or self._socket_unbound(info))
                    and _recorded_process_exited(value)
                    and self._socket_info(observed, incomplete_start=incomplete_start) is not None):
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
            value = self.read_metadata(allow_incomplete_start=True)
            if value is not None and value["inode"] is None:
                self._remove_stale_socket(value, incomplete_start=True)
                self.metadata.unlink()
                value = None
            legacy = value is not None and value["socket"] != str(self.socket)
            previous = value.get("fingerprint") if value is not None else None
            changed = value is not None and previous != fingerprint
            # 缺少有效指纹的记录不能用版本错误掩盖本来的身份冲突。
            updating = changed and isinstance(previous, str) and re.fullmatch(r"[a-f0-9]{64}", previous) is not None
            refusal = BridgeError("runtime_version", "核心产物已更新；请先结束旧插件进程再重载，不会中断现有会话。")
            if value is not None and _recorded_process_exited(value):
                try:
                    if updating and _process_start(value["pid"]) is not None:
                        raise refusal  # 启动时间不同但 PID 仍被占用，保留现有记录。
                    if legacy:
                        self._remove_stale_socket(None)
                    if self._remove_stale_socket(value) or updating:
                        self.metadata.unlink()
                        value, legacy = None, False
                except (BridgeError, OSError):
                    if updating:
                        raise refusal from None
                    raise
            probe_error = None
            try:
                ready = value is not None and self.probe(value, allow_version=True)
            except BridgeError as error:
                if updating:
                    raise refusal from None
                if error.code != "runtime_unavailable":
                    raise
                probe_error = error
                ready = False
            if ready and changed:
                if not updating:
                    raise refusal
                try:
                    if legacy:
                        self._remove_stale_socket(None)
                    stopped = self._stop(value, reload=True)
                except (BridgeError, OSError):
                    raise refusal from None
                if not stopped:
                    raise refusal
                value, legacy, ready = None, False, False
            if ready:
                if legacy:
                    self.borrowed = True
                    return value
                value["clients"] = _live_clients(value["clients"])
                value["clients"][self.client_key] = True
                _atomic_json(self.metadata, value)
                self.borrowed, self.registered = False, True
                return value
            if updating and value is not None:
                # 重载不能借道未就绪进程恢复，后者不一定能认证 socket 对端。
                raise refusal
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
            _check_node_version(node)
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
            self._stop(value)

    def _stop(self, value: dict, *, reload: bool = False) -> bool:
        # 调用方持有运行锁，且已通过 socket 对端及健康检查。
        pid, start = value["pid"], value["start"]
        try:
            pidfd = os.pidfd_open(pid)
        except (AttributeError, OSError):
            return False
        try:
            if _process_start(pid) != start:
                return False
            if reload and self._node_host(pid, start, _node_executable()) != self.host:
                # 可以借用不同安装根的兼容服务，但不能替对方升级。
                return False
            exited = select.poll()
            exited.register(pidfd, select.POLLIN)
            if not exited.poll(0):
                signal.pidfd_send_signal(pidfd, signal.SIGTERM)
                if not exited.poll(3000):
                    return False
        finally:
            os.close(pidfd)
        if self.child is not None and self.child.pid == pid:
            self.child.poll()
        self._remove_stale_socket(value)
        self.metadata.unlink(missing_ok=True)
        return True


LOOPBACK = "127.0.0.1"


class _WindowsRuntime(_RuntimeBase):
    def __init__(self, home: Path, root: Path):
        self.psutil = _windows_psutil()
        super().__init__(home, root)
        self.port_file = self.directory / "daemon.port"
        self.checked_directory = None

    @contextmanager
    def locked(self):
        self.directory.parent.mkdir(parents=True, exist_ok=True)
        _windows_entry(self.directory.parent, stat.S_ISDIR)
        try:
            info = _windows_entry(self.directory, stat.S_ISDIR)
        except FileNotFoundError:
            info = None
        if info is None or self.checked_directory is None or not os.path.samestat(info, self.checked_directory):
            _windows_private_dir(self.directory)
            self.checked_directory = _windows_entry(self.directory, stat.S_ISDIR)
        fd = _private_file(self.lock_path, os.O_CREAT | os.O_RDWR)
        try:
            deadline = time.monotonic() + 45
            # msvcrt 可锁定超过 EOF 的范围。锁的位置始终为第一个字节。
            while True:
                os.lseek(fd, 0, os.SEEK_SET)
                try:
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                    break
                except OSError as error:
                    if error.errno not in (errno.EACCES, errno.EDEADLK) or time.monotonic() >= deadline:
                        raise BridgeError("runtime_unavailable", "无法获取 Windows 插件运行锁。") from None
                    time.sleep(0.05)
            try:
                yield
            finally:
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        finally:
            os.close(fd)

    def read_metadata(self) -> dict | None:
        try:
            with os.fdopen(_private_file(self.metadata, os.O_RDONLY), encoding="utf-8") as source:
                value = json.load(source)
            if (not isinstance(value, dict) or type(value.get("pid")) is not int or value["pid"] <= 0
                    or not isinstance(value.get("start"), str) or not re.fullmatch(r"[0-9]+", value["start"])
                    or any(not re.fullmatch(r"[a-f0-9]{64}", str(value.get(key, "")))
                           for key in ("secret", "fingerprint", "host_sha256"))
                    or not isinstance(value.get("clients"), dict) or value.get("protocol") != PROTOCOL
                    or "port" not in value or (value["port"] is not None
                    and (type(value["port"]) is not int or not 1 <= value["port"] <= 65535))):
                raise ValueError("metadata")
            return value
        except FileNotFoundError:
            return None
        except (OSError, ValueError, BridgeError):
            raise BridgeError("runtime_conflict", "Windows 插件运行记录不可用；已保留现有记录。") from None

    def read_port(self) -> int | None:
        try:
            with os.fdopen(_private_file(self.port_file, os.O_RDONLY), "rb") as source:
                raw = source.read(8)
        except FileNotFoundError:
            return None
        if not re.fullmatch(rb"[0-9]{1,5}\r?\n?", raw) or not 1 <= int(raw) <= 65535:
            raise BridgeError("runtime_conflict", "Windows 私有核心端口文件内容无效。")
        return int(raw)

    def _host_process(self, value: dict, *, reload: bool = False):
        node = _node_executable()
        try:
            process = self.psutil.Process(value["pid"])
            if (node and str(int(process.create_time())) == value["start"]
                    and process.username().casefold() == self.psutil.Process().username().casefold()
                    and os.path.samefile(process.exe(), node)):
                args = process.cmdline()
                if len(args) == 2:
                    host = Path(args[1])
                    if host.is_absolute() and host.name == "host.mjs" and host.parent.name == "lib":
                        if reload:
                            # 磁盘产物已更换，只允许重载本安装、本 profile 的进程。
                            matches = (host == self.host and process.environ().get("HERMES_CODER_STATE_DIR")
                                       == str(self.directory / "contexts"))
                        else:
                            matches = hashlib.sha256(host.read_bytes()).hexdigest() == value["host_sha256"]
                        if matches and process.is_running():
                            return process
        except (OSError, ValueError, self.psutil.Error):
            pass
        raise BridgeError("runtime_conflict", "Windows 私有核心进程身份无法确认；已保留现有服务。")

    def _verify_port_owner(self, process, port: int, peer=None) -> None:
        remote = peer.getsockname() if peer is not None else ()
        status = self.psutil.CONN_ESTABLISHED if peer is not None else self.psutil.CONN_LISTEN
        try:
            if (any(conn.laddr == (LOOPBACK, port) and conn.raddr == remote and conn.status == status
                    for conn in process.net_connections(kind="tcp4")) and process.is_running()):
                return
        except self.psutil.Error:
            pass
        raise BridgeError("runtime_conflict", "Windows 私有核心端口与进程身份不匹配；已保留现有服务。")

    def probe(self, value: dict, *, reload: bool = False) -> bool:
        port = value["port"]
        if port is None or self.read_port() != port:
            return False
        process = self._host_process(value, reload=reload)
        try:
            with socket.create_connection((LOOPBACK, port), timeout=1.0) as peer:
                # 发送 Bearer 前检查已建立连接的服务端 PID，而非只检查监听表。
                self._verify_port_owner(process, port, peer)
                connection = http.client.HTTPConnection(LOOPBACK, port, timeout=1.0)
                connection.sock = peer
                connection.request("GET", "/health", headers={"Authorization": f"Bearer {value['secret']}"})
                response = connection.getresponse()
                data = json.loads(response.read(MAX_RESPONSE + 1))
                if (response.status != 200 or data.get("ready") is not True
                        or data.get("pid") != value["pid"] or data.get("protocol") != PROTOCOL
                        or self.read_port() != port):
                    raise BridgeError("runtime_conflict", "Windows 私有核心未通过服务身份校验。")
                self._verify_port_owner(process, port)
                return True
        except ConnectionRefusedError:
            return False
        except (OSError, http.client.HTTPException, ValueError, AttributeError):
            raise BridgeError("runtime_unavailable", "Windows 私有核心未正常响应；不会自动重发输入。") from None

    def _forget(self) -> None:
        self.port_file.unlink(missing_ok=True)
        self.metadata.unlink(missing_ok=True)

    def _terminate(self, value: dict, *, reload: bool = False) -> None:
        if reload and self.read_port() != value["port"]:
            raise BridgeError("runtime_conflict", "Windows 私有核心端口文件在重载期间发生变化。")
        process = self._host_process(value, reload=reload)
        self._verify_port_owner(process, value["port"])
        try:
            process.terminate()
            try:
                process.wait(timeout=3)
            except self.psutil.TimeoutExpired:
                process.kill()
                process.wait(timeout=3)
        except self.psutil.NoSuchProcess:
            pass
        except self.psutil.Error:
            raise BridgeError("runtime_unavailable", "无法结束已验证的 Windows 私有核心进程。") from None
        if self.child is not None and self.child.pid == process.pid:
            self.child.poll()
        self._forget()

    def ensure(self) -> dict:
        with self.lock, self.locked():
            if not self.host.is_file():
                raise BridgeError("build_missing", "Node 核心产物缺失，请先构建或安装完整的 coder-pilot 包。")
            config = os.environ.get("HERMES_CODER_TERMINAL_CONFIG", "")
            content = self.host.read_bytes()
            fingerprint = hashlib.sha256(content + b"\0" + config.encode()).hexdigest()
            value = self.read_metadata()
            changed = value is not None and value["fingerprint"] != fingerprint
            refusal = BridgeError("runtime_version", "核心产物已更新；请先结束旧插件进程再重载。")
            if value is not None and _recorded_process_exited(value):
                if changed and self.psutil.pid_exists(value["pid"]):
                    raise refusal  # PID 已复用，保留记录等待人工核实。
                try:
                    self._forget()
                except OSError:
                    if changed:
                        raise refusal from None
                    raise
                value = None
            if value is not None:
                try:
                    # Hermes 异常退出可能留下尚未补全端口的记录。
                    if value["port"] is None:
                        value["port"] = self.read_port()
                    ready = self.probe(value, reload=changed)
                except (BridgeError, OSError) as error:
                    if changed:
                        raise refusal from None
                    if not isinstance(error, BridgeError) or error.code != "runtime_unavailable" or _live_clients(value["clients"]):
                        raise
                    ready = False
                if ready and changed:
                    try:
                        self._terminate(value, reload=True)
                    except (BridgeError, OSError):
                        raise refusal from None
                elif ready:
                    clients = _live_clients(value["clients"])
                    clients[self.client_key] = True
                    if clients != value["clients"] or not self.registered:
                        value["clients"] = clients
                        _atomic_json(self.metadata, value)
                    self.registered = True
                    return value
                elif changed:
                    raise refusal
                elif _live_clients(value["clients"]) or value["port"] is None or self.read_port() != value["port"]:
                    raise BridgeError("runtime_unavailable", "已记录的 Windows 私有核心未就绪；已保留现有服务。")
                else:
                    self._terminate(value)
            if self.read_port() is not None:
                raise BridgeError("runtime_conflict", "Windows 端口文件缺少对应的进程记录；已保留现有文件。")
            return self._start(fingerprint, hashlib.sha256(content).hexdigest())

    def _start(self, fingerprint: str, host_sha256: str) -> dict:
        node = _node_executable()
        _check_node_version(node)
        secret = secrets.token_hex(32)
        env = {**os.environ, "HERMES_CODER_BRIDGE_SECRET": secret,
               "HERMES_CODER_STATE_DIR": str(self.directory / "contexts"), "HERMES_CODER_USER_SID": _windows_sid()}
        log_fd = _private_file(self.directory / "host.log", os.O_CREAT | os.O_WRONLY | os.O_APPEND)
        try:
            child = self.child = subprocess.Popen([node, str(self.host)], cwd=self.root, env=env,
                                                  stdin=subprocess.DEVNULL, stdout=log_fd, stderr=log_fd,
                                                  creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
        except OSError:
            raise BridgeError("runtime_start", "无法启动 Windows 私有核心；请检查 Node 路径及插件目录权限。") from None
        finally:
            os.close(log_fd)
        try:
            start = _process_start(child.pid)
            if start is None:
                raise BridgeError("runtime_start", "无法确认 Windows 私有核心启动时间。")
            value = {"pid": child.pid, "start": start, "secret": secret, "port": None, "protocol": PROTOCOL,
                     "fingerprint": fingerprint, "host_sha256": host_sha256, "clients": {self.client_key: True}}
            _atomic_json(self.metadata, value)
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline and child.poll() is None:
                value["port"] = self.read_port()
                if value["port"] is not None and self.probe(value):
                    _atomic_json(self.metadata, value)
                    self.registered = True
                    return value
                time.sleep(0.05)
            raise BridgeError("runtime_start", "Windows 私有核心退出或就绪超时；请检查插件私有 host.log。")
        except BaseException:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=3)
            self._forget()
            raise

    def close(self) -> None:
        if not self.registered or not self.directory.exists():
            return
        with self.lock, self.locked():
            value = self.read_metadata()
            if not value or self.client_key not in value["clients"]:
                return
            if _recorded_process_exited(value):
                self._forget()
            else:
                if not self.probe(value):
                    return
                value["clients"] = _live_clients(value["clients"])
                value["clients"].pop(self.client_key, None)
                if value["clients"]:
                    _atomic_json(self.metadata, value)
                else:
                    self._terminate(value)
            self.registered = False


_runtimes: dict[tuple[str, str], Runtime | _WindowsRuntime] = {}
_runtimes_lock = threading.RLock()


def runtime(home: Path, root: Path = ROOT) -> Runtime | _WindowsRuntime:
    key = (str(home.resolve()), str(root.resolve()))
    with _runtimes_lock:
        if key not in _runtimes:
            _runtimes[key] = (_WindowsRuntime if IS_WINDOWS else Runtime)(home, root)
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
    if IS_WINDOWS:
        transport = httpx.AsyncHTTPTransport(trust_env=False)
        origin = f"http://{LOOPBACK}:{value['port']}"
    else:
        transport = _verified_transport(instance, value)
        origin = "http://localhost"
    client = httpx.AsyncClient(transport=transport, timeout=httpx.Timeout(60, read=read_timeout))
    try:
        url = origin + path + ("?" + query if query else "")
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
