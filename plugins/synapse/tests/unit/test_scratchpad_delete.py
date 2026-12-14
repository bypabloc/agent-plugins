"""Borrar una copia de trabajo dentro del scratchpad de la sesión (/tmp/claude-*/s/<id>/scratchpad/).

Visto el 2026-12-13: una sesión hizo copias del repo para pruebas de mutación en su scratchpad y, al borrarlas con
`rm -rf`, Synapse pidió confirmación porque la copia trae su propio .git. El scratchpad es efímero y propio de la
sesión: lo que hay ahí no es la historia del proyecto.
"""

from __future__ import annotations

import os
import shutil
import subprocess

import pytest

import block_dangerous
from support import run_in_process

BASE = f"/tmp/claude-synapse-test-{os.getpid()}"
SCRATCH = f"{BASE}/s/sesion/scratchpad"


@pytest.fixture
def scratch(monkeypatch, tmp_path):
    monkeypatch.setattr(block_dangerous, "should_use_laya", lambda hook=None: False)
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
    copy = f"{SCRATCH}/mut44"
    os.makedirs(copy, exist_ok=True)
    subprocess.run(["git", "init", "-q", copy], check=True)
    yield tmp_path
    shutil.rmtree(BASE, ignore_errors=True)


def decide(command: str, cwd) -> str:
    result = run_in_process("block_dangerous", {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(cwd)})
    return result.decision or "pass"


def test_copia_con_git_dentro_del_scratchpad_se_borra_sin_preguntar(scratch) -> None:
    assert decide(f"rm -rf '{SCRATCH}/mut44'", scratch) == "allow"
    assert decide(f"cd '{SCRATCH}' && rm -rf mut44", scratch) == "allow"


def test_el_git_de_una_copia_del_scratchpad_se_borra_sin_preguntar(scratch) -> None:
    # Visto el 2026-12-13: `rm -rf '<scratchpad>/mut-44'/.git` pedía confirmación por structure.git_dir.
    assert decide(f"rm -rf '{SCRATCH}/mut44'/.git", scratch) == "allow"


def test_el_git_del_proyecto_sigue_preguntando(scratch) -> None:
    assert decide("rm -rf .git/hooks", scratch) == "ask"


def test_el_scratchpad_entero_o_la_carpeta_de_sesiones_sigue_preguntando(scratch) -> None:
    assert decide(f"rm -rf '{SCRATCH}'", scratch) == "ask"
    assert decide(f"rm -rf '{BASE}/s'", scratch) == "ask"
