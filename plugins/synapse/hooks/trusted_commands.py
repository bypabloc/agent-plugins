"""Comandos de confianza: lo que Synapse aprueba sin preguntar, con una tabla de expresiones regulares.

Un `allow` de Synapse salta el sistema de permisos de Claude Code (ver block_dangerous.py). Por eso cada entrada fija
la forma exacta del comando con una expresión regular anclada al comando completo: un prefijo, un subcomando, banderas
con valores seguros o de una lista, y ningún operador de shell. El único `&&` permitido es el de un `cd` previo, cuya
ruta debe caer dentro de las raíces del proyecto. Lo que no encaja sigue en su regla de siempre: ask o pass.

Para sumar un caso: una entrada nueva en TRUSTED y sus pruebas en tests/unit/test_devtools_env.py (o un archivo nuevo).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from common import allowed_roots, is_outside_project, resolve_candidates

# Ruta sin espacios, comillas ni operadores de shell.
PATH = r"[A-Za-z0-9./][A-Za-z0-9._/:@+-]*"
# Valor de bandera seguro. Empieza por alfanumérico: nunca parece otra bandera ni lleva comodines o sustituciones.
VALUE = r"[A-Za-z0-9][A-Za-z0-9._:/@+,=-]*"


def _flag(names: str) -> str:
    """Bandera `--nombre=valor` o `--nombre valor` con un valor seguro."""
    return rf"(?: --(?:{names})(?:=| ){VALUE})"


@dataclass(frozen=True)
class TrustedCommand:
    id: str
    pattern: re.Pattern[str]  # anclada al comando completo; puede tener un grupo `cd` opcional
    reason: str  # cómo se muestra en la decisión


TRUSTED: tuple[TrustedCommand, ...] = (
    TrustedCommand(
        id="devtools.env_non_prod",
        pattern=re.compile(
            rf"^(?:cd (?P<cd>{PATH}) && )?"
            r"bun devtools/run\.ts env (?:set|unset)"
            rf"{_flag('group|key|value')}*"
            r" --env(?:=| )(?P<env>test|local)"
            rf"{_flag('group|key|value')}*$"
        ),
        reason="CLI de devtools sobre un entorno de prueba (test o local)",
    ),
)


def match(command: str, cwd: str) -> TrustedCommand | None:
    """La entrada de la tabla que coincide con el comando completo y cuyo `cd` (si hay) cae en el proyecto."""
    line = command.strip()
    for spec in TRUSTED:
        found = spec.pattern.fullmatch(line)
        if not found:
            continue
        target = cwd
        if "cd" in spec.pattern.groupindex and found.group("cd") is not None:
            dest = resolve_candidates(found.group("cd"), {}, cwd)
            if not dest or len(dest) != 1:
                return None
            target = dest[0]
        if is_outside_project(target, cwd, allowed_roots(cwd)):
            return None
        return spec
    return None
