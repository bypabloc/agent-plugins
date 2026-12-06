"""Comandos de confianza: lo que Synapse aprueba sin preguntar, declarado en la configuración de cada proyecto.

El código no conoce ningún proyecto. Cada uno declara sus comandos en `synapse.trusted_commands` de
`.agent-plugins.json` (o del archivo de usuario; ver common.plugin_config):

    {"synapse": {"trusted_commands": [{
        "id": "devtools.env_non_prod",
        "command": "bun devtools/run\\.ts env (?:set|unset)",
        "flags": ["group", "key", "value"], "switches": ["yes"],
        "require": {"env": ["test", "local"]},
        "reason": "CLI de devtools sobre un entorno de prueba (test o local)"}]}}

Un `allow` de Synapse salta el sistema de permisos de Claude Code (ver block_dangerous.py). Por eso la forma se arma
aquí y se ancla al comando completo: el prefijo `command` (expresión regular), solo las banderas de `flags` con un
valor seguro y los interruptores de `switches`, a lo sumo una bandera obligatoria de `require` con uno de sus
valores, y ningún operador de shell. Se admiten un `cd` previo dentro de las raíces del proyecto, la envoltura
`bash -c '...'` y un recorte de la salida con `tail`/`head`. Esta regla corre después de las catastróficas, las
estructurales y las de confirmación: un comando de confianza nunca anula un block ni un ask.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from common import allowed_roots, is_outside_project, log_step, plugin_config, resolve_candidates

# Ruta sin espacios, comillas ni operadores de shell.
PATH = r"[A-Za-z0-9./][A-Za-z0-9._/:@+-]*"
# Ruta entre comillas simples (así la escribe la shell de Claude Code): sin comillas, `$`, backticks ni barras invertidas.
QUOTED_PATH = r"'[^'$`\\\n]+'"
# Filtro de salida al final: `2>&1` y una tubería a `tail`/`head` con un número de líneas. Solo recorta lo que se ve.
OUTPUT_TAIL = r"(?: 2>&1)?(?: \| (?:tail|head) -(?:n ?)?[0-9]+)?"
# Envoltura `bash -c '<comando>'` (o `sh -c`): se evalúa el comando de adentro, que no lleva comillas simples.
SHELL_WRAP_RE = re.compile(r"^(?:bash|sh) -c '([^']*)'$")
# Valor de bandera seguro. Empieza por alfanumérico: nunca parece otra bandera ni lleva comodines o sustituciones.
VALUE = r"[A-Za-z0-9][A-Za-z0-9._:/@+,=-]*"


def _flag(names: str, switches: str = "") -> str:
    """Bandera `--nombre=valor` o `--nombre valor` con un valor seguro, o un interruptor sin valor de `switches`."""
    switch = rf"| --(?:{switches})" if switches else ""
    return rf"(?: --(?:{names})(?:=| ){VALUE}{switch})"


@dataclass(frozen=True)
class TrustedCommand:
    id: str
    pattern: re.Pattern[str]  # anclada al comando completo, con un grupo `cd` opcional
    reason: str  # cómo se muestra en la decisión


NAME = re.compile(r"^[a-z][a-z0-9-]*$")


def _names(values: object) -> list[str] | None:
    if values is None:
        return []
    if not isinstance(values, list) or not all(isinstance(v, str) and NAME.match(v) for v in values):
        return None
    return values


def build(entry: object) -> TrustedCommand | None:
    """Una entrada de la configuración como TrustedCommand; None (y queda en la traza) si no es válida."""
    if not isinstance(entry, dict):
        return None
    ident, command, reason = entry.get("id"), entry.get("command"), entry.get("reason")
    flags, switches = _names(entry.get("flags")), _names(entry.get("switches"))
    require = entry.get("require") or {}
    if not (isinstance(ident, str) and isinstance(command, str) and command.strip()) or flags is None or switches is None:
        return None
    if not isinstance(require, dict) or len(require) > 1:
        return None
    optional = _flag("|".join(map(re.escape, flags)), "|".join(map(re.escape, switches))) if flags or switches else ""
    middle = rf"{optional}*" if optional else ""
    if require:
        (name, values), = require.items()
        if not (isinstance(name, str) and NAME.match(name)) or _names(values) is None or not values:
            return None
        allowed = "|".join(map(re.escape, values))
        middle = rf"{middle} --{re.escape(name)}(?:=| )(?:{allowed}){middle}"
    try:
        pattern = re.compile(rf"^(?:cd (?P<cd>{PATH}|{QUOTED_PATH}) && )?(?:{command}){middle}{OUTPUT_TAIL}$")
    except re.error:
        return None
    if "cd" not in pattern.groupindex or len(pattern.groupindex) > 1:
        return None  # el prefijo no puede declarar grupos con nombre propios
    return TrustedCommand(ident, pattern, reason if isinstance(reason, str) and reason else ident)


def configured(cwd: str) -> tuple[TrustedCommand, ...]:
    entries = plugin_config("synapse", cwd).get("trusted_commands")
    built: list[TrustedCommand] = []
    for entry in entries if isinstance(entries, list) else []:
        spec = build(entry)
        if spec is None:
            log_step("trusted.invalid", entry=str(entry)[:200])
            continue
        built.append(spec)
    return tuple(built)


def match(command: str, cwd: str) -> TrustedCommand | None:
    """La entrada de la tabla que coincide con el comando completo y cuyo `cd` (si hay) cae en el proyecto."""
    line = command.strip()
    wrapped = SHELL_WRAP_RE.fullmatch(line)
    if wrapped:
        line = wrapped.group(1).strip()
    for spec in configured(cwd):
        found = spec.pattern.fullmatch(line)
        if not found:
            continue
        target = cwd
        if "cd" in spec.pattern.groupindex and found.group("cd") is not None:
            dest = resolve_candidates(found.group("cd").strip("'"), {}, cwd)
            if not dest or len(dest) != 1:
                return None
            target = dest[0]
        if is_outside_project(target, cwd, allowed_roots(cwd)):
            return None
        return spec
    return None
