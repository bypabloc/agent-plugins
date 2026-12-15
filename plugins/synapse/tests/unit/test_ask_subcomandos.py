"""ASK_PATTERNS por sub-comando también dentro de bash -c y de $(...): un ls de docker y un GET al socket no se juntan.

Traza real 2026-12-15: un diagnóstico de solo lectura (ls /usr/bin/docker y curl GET /_ping al docker.sock dentro de
bash -c y echo "$(...)") pidió confirmación por \\bdocker\\b.*docker\\.sock. Lo que sí escribe o monta sigue pidiendo.
"""

from __future__ import annotations

import pytest

from support import PROJECT_DIR, run_in_process


def decide(command: str) -> str:
    result = run_in_process(
        "block_dangerous", {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(PROJECT_DIR)}
    )
    if result.exit_code == 2:
        return "block"
    return result.decision or "pass"


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        pytest.param("bash -c 'curl -s --unix-socket /var/run/docker.sock http://x/_ping'", "pass", id="bash_c_ping"),
        pytest.param("bash -c 'ls /usr/bin/docker; curl -s --unix-socket /var/run/docker.sock http://x/_ping'", "pass", id="bash_c_ls_y_ping"),
        pytest.param('echo "ping: $(curl -s -m 5 --unix-socket /var/run/docker.sock http://x/_ping)"', "pass", id="sustitucion_ping"),
        pytest.param("bash -c 'echo \"cli: $(ls /usr/bin/docker)\"; echo \"p: $(curl -s --unix-socket /var/run/docker.sock http://x/_ping)\"'", "pass", id="traza_real"),
        pytest.param("bash -c 'docker run -v /var/run/docker.sock:/var/run/docker.sock img'", "ask", id="bash_c_montaje_sigue"),
        pytest.param('echo "$(docker run -v /var/run/docker.sock:/s img)"', "ask", id="sustitucion_montaje_sigue"),
        pytest.param("bash -c 'curl -s --unix-socket /var/run/docker.sock -X POST http://x/containers/create'", "ask", id="bash_c_post_sigue"),
        pytest.param("echo \"$(cat q.sql)\" | psql -c 'DROP DATABASE x'", "ask", id="drop_fuera_de_la_sustitucion_sigue"),
    ],
)
def test_ask_por_subcomando(command: str, expected: str) -> None:
    assert decide(command) == expected
