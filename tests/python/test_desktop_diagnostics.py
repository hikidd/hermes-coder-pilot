"""桌面半包诊断只读检查，不导入或运行宿主和插件。"""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("desktop_diagnostics", ROOT / "scripts" / "diagnose-desktop.py")
diag = importlib.util.module_from_spec(spec)
spec.loader.exec_module(diag)


class DesktopDiagnosticsTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="desktop-diagnostics-")
        self.addCleanup(self.temporary.cleanup)
        self.home = Path(self.temporary.name)
        self.package = self.home / "plugins" / "coder-pilot"
        self.source = self.package / "desktop"
        self.desktop = self.home / "desktop-plugins" / "coder-pilot"

    def installed(self):
        self.source.mkdir(parents=True)
        self.desktop.mkdir(parents=True)
        (self.package / "package.json").write_text(json.dumps({"version": "1.1.1"}))
        (self.source / "plugin.js").write_text("export default {id:'coder-pilot'}")
        (self.desktop / "plugin.js").write_bytes((self.source / "plugin.js").read_bytes())
        self.marker = self.desktop / ".hermes-package.json"
        self.marker.write_text(json.dumps({"package": "coder-pilot", "source": str(self.source), "sourceMtimeMs": 0}))

    def test_missing_entries_are_not_reported_loaded(self):
        result = diag.inspect(self.home)
        self.assertFalse(result["entriesMatch"])
        self.assertEqual(result["sourceEntry"]["status"], "missing")
        self.assertTrue(result["warnings"])
        self.assertFalse(self.package.exists())

    def test_matching_package_is_read_only_and_does_not_claim_frontend_enabled(self):
        self.installed()
        before = self.marker.read_bytes()
        result = diag.inspect(self.home)
        self.assertEqual(result["packageVersion"], "1.1.1")
        self.assertTrue(result["entriesMatch"])
        self.assertTrue(result["marker"]["sourceMatches"])
        self.assertEqual(result["warnings"], [])
        self.assertTrue(result["readOnly"])
        self.assertIn("pluginDecisions.v2", result["frontendCheck"])
        self.assertEqual(self.marker.read_bytes(), before)

    def test_markerless_or_stale_copy_is_reported_without_overwrite(self):
        self.installed()
        self.marker.unlink()
        (self.desktop / "plugin.js").write_text("old desktop half")
        result = diag.inspect(self.home)
        self.assertEqual(result["marker"]["status"], "missing")
        self.assertFalse(result["entriesMatch"])
        self.assertEqual((self.desktop / "plugin.js").read_text(), "old desktop half")
        self.assertFalse(self.marker.exists())

    def test_wrong_source_and_timestamp_skip_are_diagnosed(self):
        self.installed()
        (self.desktop / "plugin.js").write_text("old desktop half")
        self.marker.write_text(json.dumps({"package": "other", "source": str(self.home / "old"), "sourceMtimeMs": 10**15}))
        result = diag.inspect(self.home)
        self.assertFalse(result["marker"]["packageMatches"])
        self.assertFalse(result["marker"]["sourceMatches"])
        self.assertTrue(any("按时间跳过同步" in value for value in result["warnings"]))

    def test_invalid_marker_does_not_break_diagnostics(self):
        self.installed()
        self.marker.write_text('{"source":')
        self.assertEqual(diag.inspect(self.home)["marker"]["status"], "unreadable_or_invalid")
        self.marker.write_text(json.dumps({"package": "coder-pilot", "source": "bad\u0000path"}))
        self.assertFalse(diag.inspect(self.home)["marker"]["sourceMatches"])

    def test_explicit_desktop_root_can_be_inspected(self):
        self.installed()
        root = self.home / "app-desktop-plugins"
        self.desktop.rename(root)
        folder = self.home / "custom" / "coder-pilot"
        folder.parent.mkdir()
        root.rename(folder)
        self.assertTrue(diag.inspect(self.home, folder.parent)["entriesMatch"])
