"""structure.permanent_delete: borrar dentro de un worktree enlazado se aprueba, salvo lo que no tiene vuelta atras.

Traza real (WSL, 2026-11-30): la sesion de un worktree pidio confirmacion para borrar salidas grabadas de tests con
cambios locales sin commit, que el propio agente habia generado. Dentro del worktree se permite todo, salvo .git y sus
hooks, las reglas y configuracion de agentes, los handoff de session-handoff, las credenciales y la raiz del worktree.
Ver docs/bitacora/versiones/1.9.0.md.
"""

from __future__ import annotations

import json
import subprocess

import pytest

import block_dangerous
import common
from support import GIT_REPOS_DIR, make_git_repo, remove_tree, run_in_process

GIT = ["git", "-c", "user.email=t@t", "-c", "user.name=t"]


@pytest.fixture
def repos(monkeypatch):
    """Repo principal con un worktree enlazado en `<repo>-worktrees/`, como lo crea el flujo del monorepo."""
    main = make_git_repo(
        "borrado_worktree",
        tracked={
            ".gitignore": "tmp/\n.env*\n",
            "a.txt": "x\n",
            "src/app.ts": "app\n",
            "AGENTS.md": "# reglas\n",
            ".claude/settings.json": "{}\n",
            ".claude/hooks/h.py": "print(1)\n",
            "tests/e2e/generados-x/a.ts": "a\n",
            "tests/e2e/_api/generados-x-x.json": "{}\n",
            "tests/e2e/_api/generados-x-y.json": "{}\n",
        },
        untracked={},
    )
    subprocess.run([*GIT, "-C", str(main), "commit", "-qm", "init"], check=True)
    sibling = main.parent / (main.name + "-worktrees")
    remove_tree(sibling)
    wt = sibling / "rama"
    wt.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([*GIT, "-C", str(main), "worktree", "add", "-q", "-b", "rama", str(wt)], check=True)
    # Cambios locales sin commit en el worktree, como los deja una sesion
    (wt / "tests/e2e/generados-x/a.ts").write_text("cambiado\n")
    (wt / "tests/e2e/_api/generados-x-x.json").write_text('{"v": 2}\n')
    # Ignorados dentro del worktree: un handoff, un clip temporal y un .env
    (wt / "tmp" / "handoff" / "trabajo").mkdir(parents=True)
    (wt / "tmp" / "handoff" / "trabajo" / "PROGRESS.md").write_text("Status: in-progress\n")
    # Un trabajo cerrado y los vínculos de sesión: el cierre de session-handoff pide borrarlos (2026-12-14)
    for root in (wt, main):
        (root / "tmp" / "handoff" / "cerrado").mkdir(parents=True)
        (root / "tmp" / "handoff" / "cerrado" / "PROGRESS.md").write_text("Status: done\nPhase: closing\n")
        (root / "tmp" / "handoff" / ".sessions").mkdir(parents=True)
        (root / "tmp" / "handoff" / ".sessions" / "s-cerrado").write_text("cerrado\n")
        (root / "tmp" / "handoff" / ".sessions" / "s-huerfano").write_text("ya-no-existe\n")
        (root / "tmp" / "handoff" / ".sessions" / "s-activo").write_text("trabajo\n")
    (main / "tmp" / "handoff" / "trabajo").mkdir(parents=True)
    (main / "tmp" / "handoff" / "trabajo" / "PROGRESS.md").write_text("Status: in-progress\n")
    (wt / "tmp" / "media").mkdir(parents=True)
    (wt / "tmp" / "media" / "clip.mp4").write_text("v\n")
    (wt / ".env.local").write_text("X=1\n")
    # Cambio local tambien en el checkout principal: ahi no es un worktree enlazado
    (main / "tests/e2e/generados-x/a.ts").write_text("cambio principal\n")
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(main))
    monkeypatch.setattr(block_dangerous, "should_use_laya", lambda hook=None: False)
    common.allowed_roots.cache_clear()
    return {"main": main, "wt": wt}


def _copy_in_tmp(root, name: str) -> None:
    """Una copia del árbol en tmp/ (git archive | tar -x), con sus reglas, su .claude y sus hooks, sin .git."""
    copy = root / "tmp" / name
    for rel in ("AGENTS.md", ".claude/settings.json", ".git-hooks/pre-commit", "src/app.ts"):
        (copy / rel).parent.mkdir(parents=True, exist_ok=True)
        (copy / rel).write_text("x\n")


@pytest.mark.parametrize("where", ["main", "wt"])
def test_una_copia_del_repo_en_tmp_se_borra_sin_preguntar(repos, where) -> None:
    # Traza real (WSL, 2026-12-23): un revisor extrajo el árbol en tmp/ para sus e2e y se quedó esperando al borrarlo.
    root = repos[where]
    _copy_in_tmp(root, "copia-c104")
    assert decide(f"rm -rf '{root}/tmp/copia-c104'", root) == "allow"
    assert decide("rm -rf tmp/copia-c104/.git-hooks tmp/copia-c104/AGENTS.md", root) == "allow"


@pytest.mark.parametrize("extra", [".git/HEAD", ".env.local", "tmp/handoff/trabajo/PROGRESS.md"])
def test_una_copia_en_tmp_con_git_credenciales_o_handoff_sigue_preguntando(repos, extra) -> None:
    root = repos["main"]
    _copy_in_tmp(root, "copia")
    (root / "tmp/copia" / extra).parent.mkdir(parents=True, exist_ok=True)
    (root / "tmp/copia" / extra).write_text("Status: in-progress\n")
    assert decide("rm -rf tmp/copia", root) == "ask"


def test_las_reglas_fuera_de_un_tmp_de_repo_siguen_preguntando(repos) -> None:
    # `.claude/tmp/` no es el tmp/ de la raíz de un checkout
    root = repos["main"]
    (root / ".claude/tmp/x").mkdir(parents=True)
    (root / ".claude/tmp/x/AGENTS.md").write_text("x\n")
    assert decide("rm -rf .claude/tmp/x", root) == "ask"
    assert decide("rm -rf AGENTS.md .claude", root) == "ask"


def decide(command: str, cwd) -> str:
    result = run_in_process(
        "block_dangerous", {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(cwd)}
    )
    if result.exit_code == 2:
        return "block"
    return result.decision or "pass"


@pytest.mark.parametrize(
    ("command", "lugar", "expected"),
    [
        pytest.param("rm -rf tests/e2e/generados-x", "wt", "allow", id="carpeta_con_cambios_locales"),
        pytest.param("rm -f tests/e2e/_api/generados-x-*.json", "wt", "allow", id="glob_en_worktree"),
        pytest.param("rm -f tests/e2e/_api/generados-x-x.json", "wt", "allow", id="archivo_modificado"),
        pytest.param("rm -rf tmp/media", "wt", "allow", id="tmp_sin_handoff_sigue_permitido"),
        pytest.param("rm -rf tmp/handoff/trabajo", "wt", "ask", id="handoff_ignorado"),
        pytest.param("rm -rf tmp", "wt", "ask", id="tmp_que_contiene_handoff"),
        pytest.param("rm -f .env.local", "wt", "ask", id="credenciales_ignoradas"),
        pytest.param("rm -f AGENTS.md", "wt", "ask", id="instrucciones_del_agente"),
        pytest.param("rm -rf .claude/hooks", "wt", "ask", id="hooks_del_agente"),
        pytest.param("rm -f .claude/settings.json", "wt", "ask", id="configuracion_del_agente"),
        pytest.param("rm -rf .git", "wt", "ask", id="git_del_worktree"),
        pytest.param("rm -rf .", "wt", "ask", id="raiz_del_worktree"),
        pytest.param("rm -rf tests/e2e/generados-x", "main", "ask", id="repo_principal_no_es_worktree"),
        pytest.param("make build && rm -rf tests/e2e/generados-x", "wt", "block", id="otro_subcomando_no_trivial"),
        pytest.param("rm -rf ../../outside", "wt", "block", id="fuera_del_proyecto"),
        pytest.param("rm -rf tests/e2e/generados-x && rm -rf tmp/handoff/trabajo", "wt", "ask", id="mezcla_con_handoff"),
        pytest.param("rm -rf tmp/handoff/cerrado", "main", "allow", id="handoff_cerrado"),
        pytest.param("rm -rf tmp/handoff/cerrado tmp/handoff/.sessions/s-cerrado", "main", "allow", id="handoff_cerrado_y_su_vinculo"),
        pytest.param("rm -f tmp/handoff/.sessions/s-huerfano", "main", "allow", id="vinculo_a_trabajo_inexistente"),
        pytest.param("rm -f tmp/handoff/.sessions/s-activo", "main", "ask", id="vinculo_a_trabajo_activo"),
        pytest.param("rm -rf tmp/handoff/trabajo", "main", "ask", id="handoff_activo_en_principal"),
        pytest.param("rm -rf tmp/handoff", "main", "ask", id="handoff_completo"),
        pytest.param("rm -rf tmp/handoff/cerrado", "wt", "allow", id="handoff_cerrado_en_worktree"),
    ],
)
def test_borrado_en_worktree(repos, command: str, lugar: str, expected: str) -> None:
    assert decide(command, repos[lugar]) == expected


@pytest.mark.parametrize(
    "command",
    [
        pytest.param("cp tests/e2e/generados-x/a.ts tests/e2e/generados-x/b.ts; rm -f tests/e2e/generados-x/b.ts", id="cp_y_rm_del_temporal"),
        pytest.param("make build && rm -rf tests/e2e/generados-x", id="otro_subcomando_no_trivial"),
    ],
)
def test_borrado_encadenado_explica_que_se_separe(repos, command: str) -> None:
    """Un ask lo lee el usuario y no el agente: una sesión quedó detenida más de 30 minutos por un rm recuperable
    encadenado con sus pruebas (2026-12-24). El block le dice al agente que lo separe, y separado se aprueba."""
    result = run_in_process(
        "block_dangerous", {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(repos["wt"])}
    )
    assert result.exit_code == 2
    assert "en su propio comando" in result.stderr
    assert "archivos permanentes" not in result.stderr


def test_borrado_encadenado_con_algo_sin_vuelta_atras_sigue_preguntando(repos) -> None:
    assert decide("make build && rm -rf tmp/handoff/trabajo", repos["wt"]) == "ask"
    assert decide("make build && rm -f .env.local", repos["wt"]) == "ask"
