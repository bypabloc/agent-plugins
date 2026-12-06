"""Configuración por capas (common.plugin_config): usuario, heredada, proyecto y local.

Decisión del usuario (2026-12-06): Synapse y session-handoff no llevan código específico de ningún proyecto; cada
proyecto (o el usuario) declara lo suyo en un archivo. Ver docs/research/configuracion/README.md y 1.11.0.md.
"""

from __future__ import annotations

import json

import pytest

import common
import trusted_commands
from support import GIT_REPOS_DIR, make_git_repo


@pytest.fixture
def project(monkeypatch, tmp_path):
    repo = make_git_repo("capas", tracked={"README.md": "x\n"}, untracked={})
    monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(repo))
    monkeypatch.setenv("AGENT_PLUGINS_CONFIG", str(GIT_REPOS_DIR / "capas-usuario.json"))
    (GIT_REPOS_DIR / "capas-usuario.json").unlink(missing_ok=True)
    common.allowed_roots.cache_clear()
    yield repo
    (GIT_REPOS_DIR / "capas-usuario.json").unlink(missing_ok=True)


def put(path, data) -> None:
    path.write_text(json.dumps(data) if not isinstance(data, str) else data, encoding="utf-8")


def test_las_capas_se_combinan_de_usuario_a_local(project) -> None:
    put(GIT_REPOS_DIR / "capas-usuario.json", {"synapse": {"routine_commands": ["graphify"], "modo": "usuario"}})
    (project / ".claude").mkdir(exist_ok=True)
    put(project / ".claude" / "synapse-commands.json", {"routine_commands": ["make"]})
    put(project / ".agent-plugins.json", {"synapse": {"routine_commands": ["bun devtools/run.ts"], "modo": "proyecto"}})
    put(project / ".agent-plugins.local.json", {"synapse": {"modo": "local"}})
    cfg = common.plugin_config("synapse", str(project))
    # Las listas se suman en orden y sin duplicados; el valor simple de la capa más alta gana.
    assert cfg["routine_commands"] == ["graphify", "make", "bun devtools/run.ts"]
    assert cfg["modo"] == "local"


def test_las_secciones_de_otros_plugins_no_se_mezclan(project) -> None:
    put(project / ".agent-plugins.json", {"session-handoff": {"decisionsDir": "docs"}, "synapse": {"x": 1}})
    assert common.plugin_config("synapse", str(project)) == {"x": 1}


def test_un_archivo_invalido_no_aporta_nada(project) -> None:
    put(project / ".agent-plugins.json", "{ no es json")
    put(GIT_REPOS_DIR / "capas-usuario.json", {"synapse": {"routine_commands": ["graphify"]}})
    assert common.plugin_config("synapse", str(project)) == {"routine_commands": ["graphify"]}


def test_la_configuracion_de_usuario_vale_en_cualquier_proyecto(project) -> None:
    put(GIT_REPOS_DIR / "capas-usuario.json", {"synapse": {"password_rule_values": ["required"]}})
    assert common.plugin_config("synapse", str(project)) == {"password_rule_values": ["required"]}


@pytest.mark.parametrize(
    "entry",
    [
        pytest.param({"id": "x", "command": "make (?P<objetivo>\\w+)"}, id="grupo_con_nombre"),
        pytest.param({"id": "x", "command": "make", "require": {"a": ["1"], "b": ["2"]}}, id="dos_obligatorias"),
        pytest.param({"id": "x", "command": "make", "flags": ["--doble"]}, id="nombre_de_bandera_invalido"),
        pytest.param({"id": "x", "command": "make ("}, id="regex_rota"),
        pytest.param({"command": "make"}, id="sin_id"),
        pytest.param({"id": "x", "command": "make", "require": {"env": []}}, id="obligatoria_sin_valores"),
    ],
)
def test_una_entrada_invalida_se_descarta(entry) -> None:
    assert trusted_commands.build(entry) is None


def test_una_entrada_valida_solo_acepta_su_forma_exacta() -> None:
    spec = trusted_commands.build({"id": "make.test", "command": "make test", "flags": ["jobs"], "reason": "pruebas"})
    assert spec is not None
    assert spec.pattern.fullmatch("make test --jobs=4")
    assert spec.pattern.fullmatch("cd sub && make test 2>&1 | tail -5")
    assert not spec.pattern.fullmatch("make test --jobs=4; rm -rf x")
    assert not spec.pattern.fullmatch("make test --otra=1")


@pytest.mark.parametrize("name", [".agent-plugins.json", ".agent-plugins.local.json"])
def test_editar_la_configuracion_pide_confirmacion(project, name) -> None:
    from support import run_in_process

    result = run_in_process("protect_files", {"tool_name": "Write", "cwd": str(project),
                                              "tool_input": {"file_path": str(project / name), "content": "{}"}})
    assert result.decision == "ask"
