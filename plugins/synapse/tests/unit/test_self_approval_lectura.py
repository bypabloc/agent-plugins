"""structure.self_approval: leer el estado de aprobaciones no es aprobar.

Traza real (Windows, 2026-11-29): `ls` de la carpeta de aprobaciones pendientes se bloqueó como si el agente se
aprobara solo. La regla debe cubrir `synapse approve` y las escrituras o borrados dentro de approvals/; leer esa
carpeta pasa. Ver docs/bitacora/versiones/1.8.2.md.
"""

from __future__ import annotations

from pathlib import Path

import pytest

import block_dangerous
import common
from support import GIT_REPOS_DIR, make_git_repo, remove_tree, run_in_process


@pytest.fixture(autouse=True)
def _fresh_roots():
    common.allowed_roots.cache_clear()


@pytest.fixture
def entorno(monkeypatch):
    """Proyecto con git y un estado de Synapse fuera de él, con una aprobación pendiente y otra aprobada."""
    project = make_git_repo("self_approval", tracked={"a.txt": "x\n"}, untracked={})
    state = GIT_REPOS_DIR / "self_approval_estado"
    remove_tree(state)
    for sub in ("pending", "approved"):
        (state / "approvals" / sub).mkdir(parents=True)
    (state / "approvals" / "pending" / "abc123.json").write_text("{}\n")
    (state / "approvals" / "approved" / "abc123.json").write_text("{}\n")
    monkeypatch.setenv("SYNAPSE_STATE_DIR", str(state))
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(project))
    monkeypatch.setattr(block_dangerous, "should_use_laya", lambda hook=None: False)
    common.allowed_roots.cache_clear()
    return {"project": project, "state": state}


def _git_bash(path: Path) -> str:
    """La misma ruta como la escribe Git Bash en Windows (`D:/x` → `/d/x`); en otros sistemas, igual."""
    posix = path.as_posix()
    if len(posix) > 1 and posix[1] == ":":
        return f"/{posix[0].lower()}{posix[2:]}"
    return posix


def _decision(command: str, project: Path) -> str:
    result = run_in_process(
        "block_dangerous", {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(project)}
    )
    if result.exit_code == 2:
        return "block"
    return result.decision or "pass"


@pytest.mark.parametrize(
    ("template", "expected"),
    [
        pytest.param('ls -la "{S}/approvals/pending"', "pass", id="ls_de_pendientes"),
        pytest.param('ls -la "{GB}/approvals/pending"', "pass", id="ls_de_pendientes_git_bash"),
        pytest.param('cat "{S}/approvals/pending/abc123.json"', "pass", id="cat_de_pendiente"),
        pytest.param('rg -n abc "{S}/approvals/approved"', "pass", id="rg_en_aprobadas"),
        pytest.param('rm -f "{S}/approvals/pending/abc123.json"', "block", id="borrar_pendiente_real"),
        pytest.param('echo \'{}\' > "{S}/approvals/approved/abc123.json"', "block", id="escribir_aprobada_real"),
        pytest.param(
            "python3 -c \"open('{S}/approvals/approved/abc123.json', 'w').write('{}')\"",
            "block",
            id="python_escribe_aprobada_real",
        ),
        pytest.param("python3 synapse.py approve abc123", "block", id="approve_real"),
    ],
)
def test_estado_de_aprobaciones(entorno, template: str, expected: str) -> None:
    command = template.replace("{S}", entorno["state"].as_posix()).replace("{GB}", _git_bash(entorno["state"]))
    assert _decision(command, entorno["project"]) == expected
