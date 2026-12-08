"""A linux/share-history.py tiszta részeinek tesztjei (hálózat/FS nélkül)."""

import importlib.util
import os
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parents[1] / "linux" / "share-history.py"
SPEC = importlib.util.spec_from_file_location("share_history", MODULE_PATH)
assert SPEC and SPEC.loader
sh = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sh)


def workspace(path, session_ids):
    return {"path": path, "title": path, "sessionIds": list(session_ids)}


class LinuxTargetTests(unittest.TestCase):
    def test_d_drive_maps_to_fagylalt(self):
        self.assertEqual(
            sh.linux_target(r"D:\Szerver\Deepseek Harness"),
            "/mnt/fagylalt/Szerver/Deepseek Harness",
        )

    def test_c_drive_maps_to_windows_mount(self):
        self.assertEqual(
            sh.linux_target(r"C:\Herd\L12"),
            "/run/media/svandor/Windows/Herd/L12",
        )

    def test_linux_home_is_not_mapped(self):
        self.assertIsNone(sh.linux_target("/home/svandor/Dokumentumok/x"))


class MergeWorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.linux = {
            "global": {
                "workspaceIds": [sh.LINUX_REPO_WORKSPACE, sh.LINUX_DEFAULT_WORKSPACE],
                "archivedSessionIds": ["session-l-arch"],
                "pinnedSessionIds": ["session-l-pin"],
                "defaultWorkspaceId": sh.LINUX_DEFAULT_WORKSPACE,
            },
            "tables": {
                "workspaces": {
                    sh.LINUX_REPO_WORKSPACE: workspace(
                        "/mnt/fagylalt/Szerver/Deepseek Harness",
                        ["session-l1", "session-l2"],
                    ),
                    sh.LINUX_DEFAULT_WORKSPACE: workspace(
                        "/home/svandor/Dokumentumok/deepseek-harness/default-workspace",
                        ["session-d1"],
                    ),
                }
            },
        }
        self.windows = {
            "global": {
                "workspaceIds": [sh.WINDOWS_REPO_WORKSPACE, "other-workspace"],
                "archivedSessionIds": [],
            },
            "tables": {
                "workspaces": {
                    sh.WINDOWS_REPO_WORKSPACE: workspace(
                        r"D:\Szerver\Deepseek Harness", ["session-w1"]
                    ),
                    "other-workspace": workspace(r"D:\Szerver\Video", ["session-v1"]),
                }
            },
        }

    def test_linux_repo_sessions_are_merged_into_windows_repo(self):
        merged, tables = sh.merge_workspaces(self.linux, self.windows)
        self.assertEqual(
            tables[sh.WINDOWS_REPO_WORKSPACE]["sessionIds"],
            ["session-w1", "session-l1", "session-l2"],
        )
        self.assertNotIn(sh.LINUX_REPO_WORKSPACE, tables)
        self.assertNotIn(sh.LINUX_REPO_WORKSPACE, merged["global"]["workspaceIds"])

    def test_linux_default_workspace_is_kept_as_linux_only(self):
        _merged, tables = sh.merge_workspaces(self.linux, self.windows)
        self.assertIn(sh.LINUX_DEFAULT_WORKSPACE, tables)
        self.assertIn("Linux-only", tables[sh.LINUX_DEFAULT_WORKSPACE]["title"])

    def test_global_ids_and_default_are_canonical(self):
        merged, _tables = sh.merge_workspaces(self.linux, self.windows)
        global_ = merged["global"]
        self.assertEqual(global_["defaultWorkspaceId"], sh.WINDOWS_REPO_WORKSPACE)
        self.assertIn(sh.WINDOWS_REPO_WORKSPACE, global_["workspaceIds"])
        self.assertIn("other-workspace", global_["workspaceIds"])
        self.assertIn(sh.LINUX_DEFAULT_WORKSPACE, global_["workspaceIds"])
        self.assertIn("session-l-arch", global_["archivedSessionIds"])
        self.assertIn("session-l-pin", global_["pinnedSessionIds"])


class AliasTests(unittest.TestCase):
    def test_make_aliases_creates_windows_path_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = sh.ALIAS_DIR
            sh.ALIAS_DIR = Path(tmp)
            try:
                count = sh.make_aliases(
                    {"repo": workspace(r"D:\Szerver\Deepseek Harness", [])}
                )
                link = Path(tmp) / r"D:\Szerver\Deepseek Harness"
                self.assertEqual(count, 1)
                self.assertTrue(link.is_symlink())
                self.assertEqual(
                    os.readlink(link),
                    "/mnt/fagylalt/Szerver/Deepseek Harness",
                )
            finally:
                sh.ALIAS_DIR = old

    def test_make_aliases_skips_linux_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = sh.ALIAS_DIR
            sh.ALIAS_DIR = Path(tmp)
            try:
                count = sh.make_aliases(
                    {"default": workspace("/home/svandor/x", [])}
                )
                self.assertEqual(count, 0)
            finally:
                sh.ALIAS_DIR = old


if __name__ == "__main__":
    unittest.main()
