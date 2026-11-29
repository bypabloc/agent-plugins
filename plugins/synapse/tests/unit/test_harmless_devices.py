"""block_dangerous: los dispositivos inocuos (/dev/null, /dev/stderr) nunca son rutas fuera del proyecto.

Síntoma real (2026-11-28, Claude Code en Windows): `ls x 2>/dev/null` se bloqueó con
structure.outside_project porque la ruta resuelta llegó como \\dev\\null y la excepción comparaba con /dev/null.
"""

from __future__ import annotations

import os
import subprocess

import pytest

import common
from support import run_in_process


@pytest.fixture(autouse=True)
def _fresh_roots():
    common.allowed_roots.cache_clear()


@pytest.fixture(scope="module")
def root(tmp_path_factory):
    repo = tmp_path_factory.mktemp("devnull")
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    return repo


@pytest.mark.parametrize("device", ["/dev/null", "/dev/stderr", "/dev/fd/2"])
def test_device_normalized_by_the_os_is_not_outside(device, tmp_path):
    # En Windows os.path.normpath convierte /dev/null en \\dev\\null: sigue siendo el dispositivo
    assert not common.is_outside_project(os.path.normpath(device), str(tmp_path), (str(tmp_path),))


@pytest.mark.parametrize("command", ["ls x 2>/dev/null", "ls plugins/x/types 2>/dev/null; git status", "git log -1 >/dev/null 2>&1"])
def test_redirect_to_dev_null_is_not_blocked(command, root, monkeypatch):
    import block_dangerous

    monkeypatch.setattr(block_dangerous, "should_use_laya", lambda hook=None: False)
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(root))
    result = run_in_process("block_dangerous", {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(root)})
    assert result.exit_code != 2, result.stderr
