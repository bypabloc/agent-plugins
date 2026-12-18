"""Docker: lo que destruye datos sin vuelta atrás se bloquea; los prune de lo regenerable y los rm piden confirmación.

Visto en una sesión real (2026-12-17): un agente limpiaba Docker en una máquina donde corren bases de datos con
volúmenes del usuario. Un `docker system prune --volumes` o un `docker compose down -v` no tienen vuelta atrás.
"""

from __future__ import annotations

import pytest

from support import PROJECT_DIR, run_in_process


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
        pytest.param("docker system prune", id="system_prune_sin_flags"),
        pytest.param("docker volume prune -f", id="volume_prune"),
        pytest.param("docker volume rm app_postgres_data", id="volume_rm"),
        pytest.param("docker --context desktop-linux volume rm db", id="volume_rm_con_context"),
        pytest.param("docker compose -f compose.yml down -v", id="compose_down_v"),
        pytest.param("docker compose down --volumes --remove-orphans", id="compose_down_volumes"),
        pytest.param("docker-compose down -v", id="compose_v1_down_v"),
        pytest.param("cd infra && docker compose -p app down -v", id="tras_cd"),
        pytest.param("bash -c 'docker volume prune -f'", id="bash_c"),
    ],
)
def test_borrado_de_datos_se_bloquea(command: str) -> None:
    result = run(command)
    assert result.exit_code == 2
    assert "structure.docker_destructive" in result.stderr
    assert "pide al usuario" in result.stderr  # autosuficiencia: el agente sabe cómo seguir


@pytest.mark.parametrize(
    "command",
    [
        pytest.param("docker image prune -af", id="image_prune"),
        pytest.param("docker container prune -f", id="container_prune"),
        pytest.param("docker builder prune -af", id="builder_prune"),
        pytest.param("docker rm -f postgres_db", id="rm"),
        pytest.param("docker container rm app", id="container_rm"),
        pytest.param("docker kill django_app", id="kill"),
        pytest.param("docker rmi node:20", id="rmi"),
    ],
)
def test_borrado_recuperable_pide_confirmacion(command: str) -> None:
    assert decide(command) == "ask"


@pytest.mark.parametrize(
    "command",
    [
        pytest.param("docker compose down", id="compose_down_sin_v"),
        pytest.param("docker compose down --remove-orphans", id="compose_down_orphans"),
        pytest.param("docker run --rm -v ./src:/app/src node:20 npm test", id="run_rm"),
        pytest.param("docker volume ls", id="volume_ls"),
        pytest.param("docker ps -a", id="ps"),
        pytest.param('rg "docker system prune" README.md', id="busqueda"),
        pytest.param("git commit -m 'docs: nunca docker volume rm'", id="mensaje_git"),
    ],
)
def test_lo_rutinario_no_pregunta(command: str) -> None:
    assert decide(command) not in ("block", "ask")
