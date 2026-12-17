# Mejoras pendientes

Ideas detectadas al vigilar el plugin que aún no se implementaron. Cada una dice qué se vio y por qué no se hizo
todavía. Al implementarla, muévela a su archivo de [versiones/](versiones/).

| Idea | Qué se vio | Por qué espera |
| :--- | :--- | :--- |
| Aviso de arranque más corto para sesiones de una sola pregunta | Decenas de sesiones cortas en worktrees recibían el aviso «sin trabajo vinculado» (unos 1.300 a 1.800 caracteres cada una). | Al iniciar no se sabe si la sesión será de una vuelta; recortarlo para todas empeora el caso normal. |
| Detectar `external-wait` sobre una tarea ya terminada | Una sesión siguió con la fase en `external-wait` sobre una tarea que había terminado; no llegó a soltar en falso. | `stop.recheck` (0.3.1) ya lo frena tras 3 paradas; detectarlo antes exige leer las notificaciones de tareas. |
| Avisar cuando un hash anotado desaparece de `PROGRESS.md` | Al resumir `Done`, una sesión quitó hashes que ya estaban anotados. | El plugin deja de seguir un hash en cuanto aparece; recordarlos todos exige guardar el historial de la sesión. |
| Soltar el Stop cuando el usuario acaba de interrumpir y el agente le pregunta | Un proyecto con Claude Code en WSL (2026-12-12, lote de specs): el usuario interrumpió con «No me has hecho la pregunta», el agente le preguntó y el Stop lo empujó a seguir dos veces (`stop.block` y el aviso de `external-wait` por decisión del usuario) antes de soltar con `blocked — user-stop`. Unos 45 s y dos vueltas de más. | Distinguir «el usuario espera respuesta» de «el usuario dijo sigue» exige leer el último prompt y la respuesta; el resultado final fue correcto y el diseño de run-specs prioriza no parar. **Parcial en 0.7.10:** si `Current` nombra `user-stop`, el Stop suelta sin pedir `Status: blocked`. **0.7.14:** los avisos del Stop lo dicen. |
| Aceptar sinónimos en español en `Phase` | La misma sesión escribió 4 `Phase` inválidas en un día (`spec 63 F1`, `fv`, `verificación final`, `FV de 38`); el aviso las corrigió en el mismo turno. | Solo una se resolvería con sinónimos; el costo es una escritura extra por caso. |
| Banda en los slots TUI de OpenCode (`session.composer.top`) | Opcional en el spec 001 (T-91): estado, fase y `ctx %` como en Claude Code. | Sin pedido real todavía; OpenCode no se usa en los proyectos vigilados. |
| `antigravity statusline` | Opcional en el spec 001 (T-92). | Igual que la anterior. |
| Statusline vía MCP de Codex (`tui_extensions_statusline`) | Opcional en el spec 001 (T-93); experimental en Codex. | La API de Codex no es estable. |
| Avisar cuando un hook propio del proyecto duplica al plugin | klinikae (Codex, WSL, 2026-11-21): `~/.codex/hooks.json` corría un `session_handoff.py` propio además del plugin; cada compactación inyectaba unos 14.600 caracteres más 3.500. | Hoy lo detecta `scripts/vigilancia.py` (eventos sin `v`); el plugin podría verlo en `SessionStart` leyendo los hooks del host. |

- **(2026-12-10) Tests del log de eventos con Claude Code 2.1.345.** En local, 5 tests de `register.test.ts` que
  esperan líneas en `tmp/handoff/.log/events.jsonl` (stop.release, handed-off, cap, stop.recheck, limit.warn) fallan
  también en `dev`; la CI, con la versión fijada, pasa. En sesiones reales el log se escribe. Revisar qué cambió en
  `claude-code/testing` antes de subir la versión probada.
