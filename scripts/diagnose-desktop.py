"""只读核对统一插件与桌面副本，不修改插件、启用决策或私有配置。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path

PLUGIN_ID = "coder-pilot"


def _json(path: Path) -> tuple[dict | None, str]:
    try:
        if path.stat().st_size > 64 * 1024:
            return None, "too_large"
        value = json.loads(path.read_text(encoding="utf-8-sig"))
        return (value, "ok") if isinstance(value, dict) else (None, "invalid")
    except FileNotFoundError:
        return None, "missing"
    except (OSError, ValueError, UnicodeError):
        return None, "unreadable_or_invalid"


def _entry(path: Path) -> dict:
    try:
        stat = path.stat()
        if not path.is_file() or stat.st_size > 16 * 1024 * 1024:
            return {"status": "invalid_or_oversized"}
        return {"status": "ok", "bytes": stat.st_size,
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                "mtimeMs": stat.st_mtime_ns // 1_000_000}
    except FileNotFoundError:
        return {"status": "missing"}
    except OSError:
        return {"status": "unreadable"}


def inspect(hermes_home: Path, desktop_root: Path | None = None) -> dict:
    home = hermes_home.expanduser().resolve()
    package = home / "plugins" / PLUGIN_ID
    desktop = (desktop_root.expanduser().resolve() if desktop_root else home / "desktop-plugins") / PLUGIN_ID
    source = package / "desktop"
    original, copied = _entry(source / "plugin.js"), _entry(desktop / "plugin.js")
    manifest, manifest_status = _json(package / "package.json")
    marker, marker_status = _json(desktop / ".hermes-package.json")
    warnings = []
    same = original.get("status") == copied.get("status") == "ok" and original["sha256"] == copied["sha256"]
    if original["status"] != "ok":
        warnings.append("统一插件包缺少可读的 desktop/plugin.js，请确认安装的是完整发行包。")
    if copied["status"] != "ok":
        warnings.append("未发现可读的桌面副本，请在 Hermes 插件管理中检查 desktop half 的同步与启用。")
    elif not same:
        warnings.append("桌面副本与统一包内容不同，可能仍在加载旧版本；请核对当前 Hermes home 和宿主同步状态。")
    marker_info = {"status": marker_status}
    if marker:
        recorded = marker.get("source")
        try:
            source_matches = isinstance(recorded, str) and Path(recorded).expanduser().resolve() == source.resolve()
        except (OSError, ValueError, RuntimeError):
            source_matches = False
        marker_info.update({"packageMatches": marker.get("package") == PLUGIN_ID,
                            "sourceMatches": source_matches, "linked": marker.get("linked") is True})
        if not source_matches or marker.get("package") != PLUGIN_ID:
            warnings.append("桌面标记指向其他包或来源，请核对是否安装在运行中实例使用的 Hermes home。")
        recorded_time = marker.get("sourceMtimeMs")
        if isinstance(recorded_time, (int, float)) and not isinstance(recorded_time, bool):
            marker_info["sourceMtimeMs"] = recorded_time
            if not same and original["status"] == "ok" and recorded_time >= original["mtimeMs"] and marker.get("linked") is not True:
                warnings.append("标记时间不早于源入口但文件内容不同；该宿主版本可能按时间跳过同步，需通过宿主插件管理处理。")
    elif copied["status"] == "ok":
        warnings.append("桌面入口缺少有效 .hermes-package.json；宿主可能将其视为手工安装的独立插件而保留旧文件。不要伪造或盲删标记。")
    version = manifest.get("version") if manifest else None
    return {"plugin": PLUGIN_ID, "packageVersion": version if isinstance(version, str) and len(version) < 100 else None,
            "packageManifestStatus": manifest_status, "sourceEntry": original, "desktopEntry": copied,
            "entriesMatch": same, "marker": marker_info, "warnings": warnings,
            "readOnly": True,
            "frontendCheck": "还需在实际 Hermes 窗口检查插件管理、hermes.desktop.pluginDecisions.v2 和加载错误；磁盘文件存在不代表前端已加载。"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hermes-home", type=Path, default=Path(os.environ.get("HERMES_HOME", str(Path.home() / ".hermes"))))
    parser.add_argument("--desktop-root", type=Path, help="实际 desktop-plugins 根目录；不指定时使用 Hermes home 下目录")
    args = parser.parse_args()
    print(json.dumps(inspect(args.hermes_home, args.desktop_root), ensure_ascii=False, indent=2))
