"""从固定项目路径发现标准库 unittest，不依赖调用者 cwd。"""
from pathlib import Path
import sys
import unittest

root = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(root / "tests" / "python"))
suite = unittest.defaultTestLoader.discover(str(root / "tests" / "python"), pattern="test_*.py")
result = unittest.TextTestRunner(verbosity=2).run(suite)
raise SystemExit(0 if result.wasSuccessful() else 1)
