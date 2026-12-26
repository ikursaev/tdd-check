"""Pytest plugin: notes which test files ran, and on which content.

For each test file of a run, <checkout>/.tdd/ran/<test file> holds the git blob of the content that ran, whether its
tests passed or not. gate/commit-check.mjs compares it with a commit. Recording never fails or changes a run.
"""

from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path

# A run inside a git hook sees the hook's files, not the session's. One inside a test is not the session's either.
_NESTED = ("PRE_COMMIT", "GIT_INDEX_FILE", "PYTEST_CURRENT_TEST")


def _checkout_of(path):
    """The git checkout that holds the file, or None. Pytest's own root can lie above it."""
    return next((folder for folder in path.parents if (folder / ".git").exists()), None)


def _blobs(root, names):
    listed = os.fsencode("".join(f"{name}\n" for name in names))
    command = ["git", "-C", str(root), "hash-object", "--stdin-paths"]
    return (
        subprocess.run(command, input=listed, capture_output=True, check=True)
        .stdout.decode()
        .split()
    )


def _write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f"{path.name}.{os.getpid()}.part")
    partial.write_text(text, encoding="utf-8")
    partial.replace(path)


def _record(root, names):
    own = root / ".tdd"
    if not (own / ".gitignore").exists():
        _write(own / ".gitignore", "*\n")
    for name, blob in zip(names, _blobs(root, names), strict=True):
        _write(own / "ran" / name, f"{blob}\n")


class _Recorder:
    def __init__(self, folder):
        self.folder = folder
        self.start = time.time_ns()
        self.ran = set()

    def pytest_runtest_logreport(self, report):
        self.ran.add(report.nodeid.split("::")[0])

    def pytest_collectreport(self, report):
        # A file that can't be imported, skips itself or holds no test has no test to report.
        if not report.passed or not report.result:
            self.ran.add(report.nodeid.split("::")[0])

    def _files(self):
        """The test files that ran, by checkout. What one held when the run read it is unknown once it has changed."""
        checkouts = {}
        for path in {(self.folder / name).resolve() for name in self.ran}:
            root = _checkout_of(path)
            if root and path.is_file() and path.stat().st_mtime_ns < self.start:
                checkouts.setdefault(root, []).append(path.relative_to(root).as_posix())
        return checkouts

    def pytest_sessionfinish(self):
        try:
            for root, names in self._files().items():
                _record(root, names)
        except (OSError, subprocess.CalledProcessError, ValueError):
            return


def pytest_configure(config):
    # An xdist worker has `workerinput`; the main process gets every report.
    if (
        hasattr(config, "workerinput")
        or config.option.collectonly
        or any(name in os.environ for name in _NESTED)
    ):
        return
    config.pluginmanager.register(_Recorder(Path(config.rootpath)), "tdd-record")
