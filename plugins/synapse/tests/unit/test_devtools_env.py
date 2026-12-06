"""Comandos de confianza: `devtools/run.ts env set|unset` sobre test o local no pide confirmación.

Traza real (WSL, 2026-12-01): un agente en un worktree ejecutó `cd <worktree> && bun devtools/run.ts env set --env=test ...`
y Claude Code pidió permiso. Synapse no objetó (pass): ningún patrón del comando es peligroso. El `cd` previo impide
que la regla de allow de Claude Code (`Bash(bun devtools/run.ts env set:*)`) encaje. Synapse aprueba aquí solo las
formas exactas que el proyecto declara en `.agent-plugins.json` (synapse.trusted_commands): el código no conoce
ningún proyecto. Ver docs/bitacora/versiones/1.10.0.md y 1.11.0.md.
"""

from __future__ import annotations

import json
import subprocess

import pytest

from support import GIT_REPOS_DIR, make_git_repo, remove_tree, run_in_process

GIT = ["git", "-c", "user.email=t@t", "-c", "user.name=t"]

# Lo que declararía el proyecto en .agent-plugins.json (la regla que antes vivía en el código de Synapse).
DEVTOOLS_ENV = {
    "id": "devtools.env_non_prod",
    "command": r"bun devtools/run\.ts env (?:set|unset)",
    "flags": ["group", "key", "value"],
    "switches": ["yes"],
    "require": {"env": ["test", "local"]},
    "reason": "CLI de devtools sobre un entorno de prueba (test o local)",
}
CONFIG = json.dumps({"synapse": {"trusted_commands": [DEVTOOLS_ENV]}})


@pytest.fixture
def repos(monkeypatch):
    """Repo principal con un worktree enlazado en `<repo>-worktrees/`, como lo crea el flujo del monorepo."""
    monkeypatch.delenv("CLAUDE_PROJECT_DIR", raising=False)
    monkeypatch.setenv("AGENT_PLUGINS_CONFIG", str(GIT_REPOS_DIR / "sin-config-de-usuario.json"))
    main = make_git_repo("devtools_env", tracked={"README.md": "x\n", ".gitignore": "tmp/\n", ".agent-plugins.json": CONFIG}, untracked={})
    subprocess.run([*GIT, "-C", str(main), "commit", "-qm", "init"], check=True)
    sibling = main.parent / (main.name + "-worktrees")
    remove_tree(sibling)
    wt = sibling / "06-inventory"
    wt.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([*GIT, "-C", str(main), "worktree", "add", "-q", "-b", "rama", str(wt)], check=True)
    outside = main.parent / "fuera-del-repo"
    outside.mkdir(parents=True, exist_ok=True)
    return {"wt": wt.as_posix(), "outside": outside.as_posix()}


def decide(command: str, cwd: str) -> str:
    result = run_in_process("block_dangerous", {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": cwd})
    if result.exit_code == 2:
        return "block"
    return result.decision or "pass"


ALLOW = [
    pytest.param("cd {wt} && bun devtools/run.ts env set --env=test --group=server --key=DOMAIN --value=local.tilinela.com", id="set_test_con_cd"),
    pytest.param("cd {wt} && bun devtools/run.ts env set --env=local --group=cli --key=DOMAIN --value=local.tilinela.com", id="set_local_con_cd"),
    pytest.param("bun devtools/run.ts env unset --env=test --group=cli --key=DOMAIN", id="unset_test_sin_cd"),
    pytest.param("bun devtools/run.ts env set --env test --group=server --key=DOMAIN --value=v", id="bandera_con_espacio"),
    # Formas reales de la traza (WSL, 2026-12-02): ruta entre comillas, --yes y la salida recortada con tail.
    pytest.param("cd '{wt}' && bun devtools/run.ts env set --env=test --group=server --key=DOMAIN --value=local.tilinela.com --yes 2>&1 | tail -3", id="real_comillas_yes_tail"),
    pytest.param("cd '{wt}' && bun devtools/run.ts env set --env=test --group=server --key=GOOGLE_ISSUER --value=https://oidc.local.tilinela.com --yes 2>&1 | tail -2", id="real_url_tail"),
    pytest.param("bash -c 'cd {wt} && bun devtools/run.ts env set --env=test --group=cli --key=DOMAIN --value=local.tilinela.com 2>&1 | tail -3'", id="real_bash_c"),
    pytest.param("bun devtools/run.ts env set --env=local --key=DOMAIN --value=v | head -n 5", id="head_n"),
]

NO_ALLOW = [
    pytest.param("bun devtools/run.ts env set --env=prod --group=server --key=DOMAIN --value=v", id="prod_no"),
    pytest.param("bun devtools/run.ts env set --env=prod --group=test --key=DOMAIN --value=local", id="test_en_otra_bandera_no_cuenta"),
    pytest.param("bun devtools/run.ts env set --env=test --key=DOMAIN --value=v; echo listo", id="encadenado_con_punto_y_coma"),
    pytest.param("bun devtools/run.ts env set --env=test --key=DOMAIN --value=$(id)", id="sustitucion"),
    pytest.param("bun devtools/run.ts env set --env=test --key=DOMAIN --value=v | tee out.txt", id="tuberia"),
    pytest.param("bun devtools/run.ts env set --env=test --key=DOMAIN --value=v > out.txt", id="redireccion"),
    pytest.param("bun devtools/run.ts env set --env=test --force --key=DOMAIN", id="bandera_desconocida"),
    pytest.param("bun devtools/run.ts env set --env=test --key=DOMAIN --value=--env=prod", id="valor_que_empieza_con_guion"),
    pytest.param("bun devtools/run.ts env set --env=testing --key=DOMAIN", id="entorno_con_sufijo"),
    pytest.param("bun devtools/run.ts env set --env=test --key=DOMAIN --value=a*b", id="comodin"),
    pytest.param("bun devtools/run.ts env set --key=DOMAIN --value=v", id="sin_entorno"),
    pytest.param("bun devtools/run.ts env set --env=test --env=prod --key=DOMAIN", id="bandera_repetida"),
    pytest.param("cd {outside} && bun devtools/run.ts env set --env=test --key=DOMAIN --value=v", id="cd_fuera_del_repo"),
    pytest.param("cd {wt} && bun devtools/run.ts env set --env=test --key=DOMAIN --value=v && echo listo", id="tres_partes"),
    pytest.param("bun devtools/run.ts ops-users --env=test", id="otro_subcomando"),
    pytest.param("bun devtools/run.ts env list --env=test", id="lectura_fuera_de_la_tabla"),
    pytest.param("cd '{wt}' && bun devtools/run.ts env set --env=prod --key=DOMAIN --value=v --yes 2>&1 | tail -3", id="prod_con_tail"),
    pytest.param("bun devtools/run.ts env set --env=test --key=DOMAIN --value=v 2>&1 | tail -3 | sh", id="tail_y_otra_tuberia"),
    pytest.param("bun devtools/run.ts env set --env=test --key=DOMAIN --value=v 2>&1 | tail -3; rm -f x", id="tail_y_punto_y_coma"),
    pytest.param("bun devtools/run.ts env set --env=test --key=DOMAIN --value=v | tail -f", id="tail_sin_numero"),
    pytest.param("cd '{outside}' && bun devtools/run.ts env set --env=test --key=DOMAIN --value=v --yes", id="cd_con_comillas_fuera_del_repo"),
    pytest.param("cd '$HOME' && bun devtools/run.ts env set --env=test --key=DOMAIN --value=v", id="cd_con_variable"),
    pytest.param("bash -c 'bun devtools/run.ts env set --env=prod --key=DOMAIN --value=v'", id="bash_c_prod"),
    pytest.param("bash -c 'bun devtools/run.ts env set --env=test --key=DOMAIN --value=v' && echo x", id="bash_c_encadenado"),
    pytest.param("bun devtools/run.ts env set --env=test --yes=prod --key=DOMAIN", id="yes_con_valor"),
]


@pytest.mark.parametrize("command", ALLOW)
def test_env_test_o_local_se_aprueba(repos, command: str) -> None:
    assert decide(command.format(**repos), repos["wt"]) == "allow"


@pytest.mark.parametrize("command", NO_ALLOW)
def test_lo_que_no_encaja_no_se_aprueba(repos, command: str) -> None:
    assert decide(command.format(**repos), repos["wt"]) != "allow"


def test_sin_configuracion_del_proyecto_nada_se_aprueba(repos, monkeypatch) -> None:
    # El mismo comando, en un proyecto que no lo declara: Synapse ya no lo conoce por código.
    other = make_git_repo("sin_config", tracked={"README.md": "x\n"}, untracked={})
    command = "bun devtools/run.ts env set --env=test --group=server --key=DOMAIN --value=v"
    assert decide(command, other.as_posix()) != "allow"
