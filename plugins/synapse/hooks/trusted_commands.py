"""Comandos de confianza: lo que Synapse aprueba sin preguntar, con una tabla declarativa.

Un `allow` de Synapse salta el sistema de permisos de Claude Code (ver block_dangerous.py). Por eso solo entran aquí
comandos cuya forma exacta queda fijada: un prefijo de comando, un subcomando de una lista, banderas conocidas con
valores permitidos y ningún operador de shell (solo `&&`, para un `cd` previo). Lo que no encaja sigue en su regla
de siempre: ask o pass.

Para sumar un caso: una entrada nueva en TRUSTED y sus pruebas en tests/unit/test_devtools_env.py (o un archivo nuevo).
"""

from __future__ import annotations

import re
import shlex
from dataclasses import dataclass

from common import allowed_roots, is_outside_project, resolve_candidates

# Todo lo que cambie el significado de la línea. `&&` se separa antes de aplicar esta regla.
SHELL_UNSAFE_RE = re.compile(r"[;|&<>`\n\r(){}$*?\[\]~#\\]")


@dataclass(frozen=True)
class TrustedCommand:
    id: str
    argv: tuple[str, ...]  # prefijo fijo del comando
    verbs: frozenset[str]  # subcomandos permitidos
    flags: dict[str, frozenset[str] | None]  # bandera -> valores permitidos (None: cualquiera)
    required: frozenset[str]  # banderas obligatorias
    reason: str  # cómo se muestra en la decisión


TRUSTED: tuple[TrustedCommand, ...] = (
    TrustedCommand(
        id="devtools.env_non_prod",
        argv=("bun", "devtools/run.ts", "env"),
        verbs=frozenset({"set", "unset"}),
        flags={"--env": frozenset({"test", "local"}), "--group": None, "--key": None, "--value": None},
        required=frozenset({"--env"}),
        reason="CLI de devtools sobre un entorno de prueba (test o local)",
    ),
)


def _parse_flags(tokens: list[str], spec: TrustedCommand) -> bool:
    """True si las banderas son exactamente las de la tabla: nombres conocidos, sin repetir y con valor permitido."""
    seen: set[str] = set()
    i = 0
    while i < len(tokens):
        token = tokens[i]
        if not token.startswith("--"):
            return False
        if "=" in token:
            name, value = token.split("=", 1)
            i += 1
        else:
            if i + 1 >= len(tokens):
                return False
            name, value = token, tokens[i + 1]
            i += 2
        if name not in spec.flags or name in seen:
            return False
        allowed = spec.flags[name]
        if allowed is not None and value not in allowed:
            return False
        seen.add(name)
    return spec.required <= seen


def _cd_target(words: list[str], cwd: str) -> str | None:
    if len(words) != 2 or words[0] != "cd":
        return None
    dest = resolve_candidates(words[1], {}, cwd)
    if not dest or len(dest) != 1:
        return None
    return dest[0]


def match(command: str, cwd: str) -> TrustedCommand | None:
    """La entrada de la tabla que coincide con el comando completo, o None si no hay coincidencia segura."""
    parts = [part.strip() for part in command.split("&&")]
    if not parts or any(not part or SHELL_UNSAFE_RE.search(part) for part in parts):
        return None
    try:
        words = shlex.split(parts[-1])
        if len(parts) == 2:
            target = _cd_target(shlex.split(parts[0]), cwd)
        elif len(parts) == 1:
            target = cwd
        else:
            return None
    except ValueError:
        return None
    if target is None or is_outside_project(target, cwd, allowed_roots(cwd)):
        return None
    for spec in TRUSTED:
        size = len(spec.argv)
        if tuple(words[:size]) != spec.argv or len(words) <= size + 1:
            continue
        if words[size] in spec.verbs and _parse_flags(words[size + 1 :], spec):
            return spec
    return None
