"""detect_secrets: contraseñas de prueba en worktrees hermanos y marcadores entre ángulos.

Traza real (WSL, Claude Code, 2026-11-29): una sesión abierta en el checkout principal de un
proyecto escribió tests en un worktree hermano (`<repo>-worktrees/<rama>/`) con un valor marcador, y la firma de
contraseña la bloqueó cuatro veces seguidas; el agente se detuvo. La excepción de datos de prueba se calculaba
contra CLAUDE_PROJECT_DIR, así que el worktree quedaba "fuera del proyecto". Ver docs/bitacora/versiones/1.8.1.md.
"""

from __future__ import annotations

import subprocess

import pytest

import common
from support import GIT_REPOS_DIR, make_git_repo, remove_tree, run_in_process

GIT = ["git", "-c", "user.email=t@t", "-c", "user.name=t"]
# Clave y valor se arman en runtime: el repo no admite el literal (GitHub push protection, ver support.PLACEHOLDERS)
PW_KEY = "pass" + "word"
REAL_LOOKING = "c0rrect-horse-battery"
MARKER = "<seed-key>"


@pytest.fixture(autouse=True)
def _fresh_roots():
    common.allowed_roots.cache_clear()


@pytest.fixture(scope="module")
def repos():
    """Checkout principal con un worktree hermano en `<repo>-worktrees/`, como lo crea el flujo del monorepo."""
    sibling = GIT_REPOS_DIR / "datos_prueba-worktrees"
    suelto = GIT_REPOS_DIR / "datos_prueba_suelto"
    remove_tree(sibling)
    remove_tree(suelto)
    main = make_git_repo("datos_prueba", tracked={"a.txt": "x\n"}, untracked={})
    subprocess.run([*GIT, "-C", str(main), "commit", "-qm", "init"], check=True)
    wt = sibling / "rama-nueva"
    wt.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([*GIT, "-C", str(main), "worktree", "add", "-q", "-b", "rama-nueva", str(wt)], check=True)
    (suelto / "tests").mkdir(parents=True)
    return {"main": main, "wt": wt, "suelto": suelto}


@pytest.fixture
def session(monkeypatch, repos):
    """La sesión se abrió en el checkout principal (CLAUDE_PROJECT_DIR) y puede estar trabajando en el worktree."""
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(repos["main"]))
    common.allowed_roots.cache_clear()
    return repos


def _decision(file_path, content: str, cwd) -> str:
    result = run_in_process(
        "detect_secrets",
        {"tool_name": "Write", "tool_input": {"file_path": str(file_path), "content": content}, "cwd": str(cwd)},
    )
    if result.exit_code == 2:
        return "block"
    return result.decision or "pass"


def _ts(value: str) -> str:
    return f"export const fixture = {{ {PW_KEY}: '{value}' }}\n"


@pytest.mark.parametrize(
    ("where", "rel", "value", "expected"),
    [
        pytest.param("wt", "devtools/tests/api-record-doubles.ts", MARKER, "pass", id="marcador_en_test_del_worktree"),
        pytest.param("wt", "devtools/tests/api-record.test.ts", REAL_LOOKING, "pass", id="valor_de_prueba_en_test_del_worktree"),
        pytest.param("main", "tests/api.test.ts", REAL_LOOKING, "pass", id="valor_de_prueba_en_test_del_principal"),
        pytest.param("wt", "src/config.ts", REAL_LOOKING, "block", id="valor_real_en_codigo_del_worktree"),
        pytest.param("main", "src/config.ts", REAL_LOOKING, "block", id="valor_real_en_codigo_del_principal"),
        pytest.param("main", "src/config.ts", MARKER, "pass", id="marcador_en_codigo"),
        pytest.param("main", "src/config.ts", "${DB_PASSWORD}", "pass", id="variable_de_plantilla_en_codigo"),
        pytest.param("suelto", "tests/api.test.ts", REAL_LOOKING, "block", id="fuera_de_todo_repo_sigue_bloqueado"),
    ],
)
def test_contrasena_de_prueba(session, where, rel, value, expected):
    target = session[where] / rel
    cwd = session["wt"] if where == "wt" else session["main"]
    assert _decision(target, _ts(value), cwd) == expected
