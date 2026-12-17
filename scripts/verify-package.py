"""校验发行归档，并在无 node_modules 的新目录中启动真实 Node 产物。"""
from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tarfile
import tempfile
import time

FILES = {
    "plugin.yaml", "__init__.py", "hermes_bridge.py", "hermes_identity.py", "hermes_cron.py",
    "dashboard/manifest.json", "dashboard/plugin_api.py", "dashboard/no-ui.js",
    "desktop/plugin.js", "lib/host.mjs", "lib/tool-definitions.json", "lib/build-info.json",
    "README.md", "VALIDATION.md", "DESKTOP-TROUBLESHOOTING.md", "scripts/diagnose-desktop.py",
    "LICENSE", "THIRD_PARTY_NOTICES.md", "package.json",
}
TOOLS = {"coder_list_workspaces", "coder_list_sessions", "coder_start_session",
         "coder_read_output", "coder_read_transcript", "coder_send_task", "coder_interrupt", "coder_send_keys",
         "coder_stop_session", "coder_upload_file", "coder_download_file"}


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=3)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(str(self.path))


def request(path, route, headers, body=None):
    connection = UnixConnection(path)
    try:
        payload = json.dumps(body).encode() if body is not None else None
        if payload is not None:
            headers = {**headers, "Content-Type": "application/json"}
        connection.request("POST" if payload is not None else "GET", route, body=payload, headers=headers)
        response = connection.getresponse()
        return response.status, json.loads(response.read())
    finally:
        connection.close()


def verify(archive, node, structure_only=False):
    expected_hash, filename = Path(str(archive) + ".sha256").read_text().strip().split()
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    assert filename == archive.name and digest == expected_hash, "SHA256 不一致"
    with tempfile.TemporaryDirectory(prefix="hcpack-") as directory:
        temporary = Path(directory)
        with tarfile.open(archive, "r:gz") as source:
            names = set()
            for member in source.getmembers():
                path = Path(member.name)
                assert not path.is_absolute() and ".." not in path.parts, "非法归档路径"
                assert path.parts[0] == "coder-pilot", "非法归档根目录"
                assert member.isdir() or member.isfile(), "归档不允许链接或特殊文件"
                if member.isfile():
                    relative = str(path.relative_to("coder-pilot"))
                    assert relative in FILES and relative not in names, "文件清单不符"
                    names.add(relative)
                else:
                    assert any(str(Path("coder-pilot") / file).startswith(member.name.rstrip("/") + "/")
                               for file in FILES), "多余归档目录"
            assert names == FILES, "缺少发行文件"
            source.extractall(temporary, filter="data")
        root = temporary / "coder-pilot"
        package = json.loads((root / "package.json").read_text())
        build = json.loads((root / "lib/build-info.json").read_text())
        dashboard = json.loads((root / "dashboard/manifest.json").read_text())
        definitions = json.loads((root / "lib/tool-definitions.json").read_text())
        assert {item["name"] for item in definitions} == TOOLS and len(definitions) == len(TOOLS)
        assert package["name"] == build["name"] == dashboard["name"] == "coder-pilot"
        assert package["version"] == build["version"] == dashboard["version"]
        assert archive.name == f"coder-pilot-{package['version']}.tar.gz", "归档名称与版本不一致"
        assert package.get("license") == "Apache-2.0 AND MIT", "许可声明不一致"
        assert package.get("repository") == "github:hikidd/hermes-coder-pilot", "仓库地址不一致"
        assert build.get("fileService") == "https://dump.kidd.one", "构建记录的文件服务不一致"
        manifest = (root / "plugin.yaml").read_text()
        assert f"version: {package['version']}\n" in manifest and "name: coder-pilot\n" in manifest
        assert "label: CoderPilot\n" in manifest
        assert "license: Apache-2.0 AND MIT\n" in manifest
        assert all(f"  - {tool}\n" in manifest for tool in TOOLS)
        assert not (root / "node_modules").exists()
        for file in FILES:
            if file.endswith(".py"):
                compile((root / file).read_bytes(), file, "exec")
        entry = (root / "desktop/plugin.js").read_bytes()
        assert 0 < len(entry) <= 16 * 1024 * 1024
        assert b"__DSH_TRANSPORT__" not in entry and b"@deepseek-ai/" not in entry
        host = (root / "lib/host.mjs").read_bytes()
        assert b"https://dump.kidd.one" in host and b"https://img.kidd.one" not in host, "文件服务构建产物仍指向旧域名"
        if structure_only:
            return {"passed": True, "version": package["version"], "files": len(FILES), "sha256": digest, "structureOnly": True}
        private_socket = temporary / "bridge.sock"
        secret = secrets.token_hex(32)
        env = {**os.environ, "HERMES_CODER_SOCKET": str(private_socket),
               "HERMES_CODER_STATE_DIR": str(temporary / "state"),
               "HERMES_CODER_BRIDGE_SECRET": secret, "HERMES_CODER_TERMINAL_CONFIG": "{}"}
        child = subprocess.Popen([str(node), str(root / "lib/host.mjs")], cwd=temporary,
                                 env=env, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            deadline = time.monotonic() + 10
            while not private_socket.exists():
                assert child.poll() is None, "打包核心提前退出"
                assert time.monotonic() < deadline, "打包核心启动超时"
                time.sleep(0.025)
            headers = {"Authorization": "Bearer " + secret}
            status, health = request(private_socket, "/health", headers)
            assert status == 200 and health == {"ready": True, "pid": child.pid, "protocol": 1}
            assert request(private_socket, "/health", {})[0] == 401
            status, tools = request(private_socket, "/internal/tool-definitions", headers)
            assert status == 200 and tools == definitions
            status, state = request(private_socket, "/api/plugins/coder-pilot/state",
                                    {**headers, "X-Coder-Pilot-Context": "a" * 64})
            assert status == 200 and state["authenticated"] is False and "token" not in state
            # 无 Coder 登录时，新快照路由也必须经过现有认证边界。
            status, snapshot = request(private_socket,
                                      "/api/plugins/coder-pilot/terminal/state?id=11111111-1111-4111-8111-111111111111",
                                      {**headers, "X-Coder-Pilot-Context": "a" * 64})
            assert status == 401 and snapshot.get("error", {}).get("code") == "login_required", f"快照接口登录校验失败：HTTP {status}，code={snapshot.get('error', {}).get('code')}"
            status, upload = request(private_socket, "/internal/tools/coder_upload_file",
                                     {**headers, "X-Coder-Pilot-Context": "a" * 64,
                                      "X-Coder-Pilot-Owner": "package-verification"},
                                     {"path": str(temporary / "missing-upload.txt")})
            assert status == 200 and upload.get("error", {}).get("code") == "transfer_failed", "上传不存在的本地文件应失败"
            status, legacy = request(private_socket, "/internal/tools/coder_download_file",
                                     {**headers, "X-Coder-Pilot-Context": "a" * 64,
                                      "X-Coder-Pilot-Owner": "package-verification"},
                                     {"url": "https://img.kidd.one/legacy.txt"})
            assert status == 200 and legacy.get("error", {}).get("code") == "invalid_file_url", "旧文件域名必须在联网前拒绝"
        finally:
            if child.poll() is None:
                child.terminate()
            try:
                stdout, stderr = child.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.communicate()
                raise AssertionError("打包核心未能正常退出") from None
        assert child.returncode == 0, "打包核心退出失败"
        assert not private_socket.exists(), "打包核心遗留 socket"
        assert not stderr.strip(), "打包核心有错误输出"
        return {"passed": True, "version": package["version"], "files": len(FILES),
                "tools": len(TOOLS), "browserBytes": len(entry), "sha256": digest,
                "standaloneNode": True, "socketCleaned": True, "missingUploadFileRejected": True,
                "snapshotAuthProtected": True,
                "fileService": "https://dump.kidd.one", "legacyFileUrlRejected": True}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("--node", default="node")
    parser.add_argument("--structure-only", action="store_true")
    options = parser.parse_args()
    node = shutil.which(options.node)
    if node is None and not options.structure_only:
        parser.error("找不到指定的 Node 可执行文件。")
    print(json.dumps(verify(options.archive.resolve(), Path(node).resolve() if node else None, options.structure_only), ensure_ascii=False))
