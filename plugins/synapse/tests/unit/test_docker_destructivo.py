"""Docker: solo se bloquea lo que afecta a otros proyectos o a toda la máquina; lo del proyecto de la sesión pasa.

Visto en una sesión real (2026-12-17): un agente limpiaba Docker en una máquina donde corren bases de datos de otros
proyectos. `docker system prune` o un `docker rm` de un contenedor ajeno los afecta; el stack de pruebas del propio
proyecto sí lo puede borrar. El dueño sale de las etiquetas de docker compose (working_dir de sus contenedores).
"""

from __future__ import annotations

import importlib
import subprocess
import sys

import pytest

from support import HOOKS_DIR, PROJECT_DIR, run_in_process

OWN = str(PROJECT_DIR / "infra")
FOREIGN = "/home/otro/proyecto-ajeno"
CONTAINERS = {"app-own": OWN, "postgres_db": FOREIGN, "suelto": ""}
VOLUMES = {"own_data": "own", "pg_data": "ajeno", "huerfano": ""}
PROJECTS = {"own": [OWN], "ajeno": [FOREIGN]}


def fake_docker(*args: str) -> subprocess.CompletedProcess[str]:
    def done(out: str = "", code: int = 0, err: str = "") -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(["docker", *args], code, out, err)

    if args[0] == "inspect":
        kind, name = args[2], args[-1]
        table = CONTAINERS if kind == "container" else VOLUMES
        return done(table[name] + "\n") if name in table else done(code=1, err=f"Error: No such {kind}: {name}")
    label = next((a.split("=", 2)[2] for a in args if a.startswith("label=")), "")
    if args[0] == "ps":
        return done("".join(d + "\n" for d in PROJECTS.get(label, [])))
    return done("")  # volume ls: sin volúmenes sueltos


@pytest.fixture(autouse=True)
def docker(monkeypatch: pytest.MonkeyPatch) -> None:
    if str(HOOKS_DIR) not in sys.path:
        sys.path.insert(0, str(HOOKS_DIR))
    monkeypatch.setattr(importlib.import_module("block_dangerous"), "_docker", fake_docker)


def run(command: str):
    return run_in_process(
        "block_dangerous", {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(PROJECT_DIR)}
    )


def decide(command: str) -> str:
    result = run(command)
    if result.exit_code == 2:
        return "block"
    return result.decision or "pass"


@pytest.mark.parametrize(
    "command",
    [
        pytest.param("docker system prune -af --volumes", id="system_prune"),
        pytest.param("docker volume prune -f", id="volume_prune"),
        pytest.param("docker image prune -a", id="image_prune"),
        pytest.param("docker --context desktop-linux builder prune", id="builder_prune_context"),
        pytest.param("docker rm -f postgres_db", id="rm_ajeno"),
        pytest.param("docker restart postgres_db", id="restart_ajeno"),
        pytest.param("docker container stop app-own postgres_db", id="uno_propio_uno_ajeno"),
        pytest.param("docker volume rm pg_data", id="volume_rm_ajeno"),
        pytest.param("docker compose -p ajeno down -v", id="compose_p_ajeno"),
        pytest.param("COMPOSE_PROJECT_NAME=ajeno docker compose down", id="compose_env_ajeno"),
        pytest.param("docker compose -f /home/otro/proyecto-ajeno/compose.yml down -v", id="compose_f_ajeno"),
        pytest.param("cd /home/otro/proyecto-ajeno && docker compose down -v", id="compose_tras_cd_ajeno"),
        pytest.param("docker rm -f $(docker ps -aq)", id="todos_los_contenedores"),
        pytest.param("bash -c 'docker volume prune -f'", id="bash_c"),
    ],
)
def test_lo_ajeno_o_global_se_bloquea(command: str) -> None:
    result = run(command)
    assert result.exit_code == 2, result.stdout
    assert "structure.docker_scope" in result.stderr
    assert "pide al usuario" in result.stderr  # autosuficiencia: el agente sabe cómo seguir


@pytest.mark.parametrize(
    "command",
    [
        pytest.param("docker rm -f suelto", id="contenedor_sin_etiquetas"),
        pytest.param("docker volume rm huerfano", id="volumen_sin_etiquetas"),
        pytest.param("docker rm -f $(docker ps -aq --filter name=app)", id="sustitucion_filtrada"),
        pytest.param("docker rmi node:20", id="imagen_compartida"),
    ],
)
def test_lo_que_no_tiene_dueno_visible_pregunta(command: str) -> None:
    assert decide(command) == "ask"


@pytest.mark.parametrize(
    "command",
    [
        pytest.param("docker compose down -v", id="compose_del_proyecto"),
        pytest.param("docker compose -f infra/compose.yml down --volumes", id="compose_f_propio"),
        pytest.param("docker compose -p own down -v", id="compose_p_propio"),
        pytest.param("docker rm -f app-own", id="rm_propio"),
        pytest.param("docker volume rm own_data", id="volume_rm_propio"),
        pytest.param("docker rm no-existe", id="no_existe"),
        pytest.param("docker run --rm -v ./src:/app/src node:20 npm test", id="run_rm"),
        pytest.param("docker ps -a", id="ps"),
        pytest.param('rg "docker system prune" README.md', id="busqueda"),
        pytest.param("git commit -m 'docs: nunca docker system prune'", id="mensaje_git"),
    ],
)
def test_lo_del_proyecto_no_pregunta(command: str) -> None:
    assert decide(command) not in ("block", "ask")
