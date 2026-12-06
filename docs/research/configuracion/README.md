# Configuración de los plugins por capas

Decisión del usuario (2026-12-06): ni Synapse ni session-handoff llevan código específico de un proyecto. Lo propio
de cada proyecto, o de cada usuario, vive en un archivo de configuración que los plugins leen.

## Cómo lo resuelven otras herramientas

| Herramienta | Capas | Formato | Combinación |
| :--- | :--- | :--- | :--- |
| Claude Code | usuario (`~/.claude/settings.json`), proyecto (`.claude/settings.json`), local (`.claude/settings.local.json`), política administrada | JSON | Gana la capa más específica; las listas de permisos se suman entre capas |
| gitleaks | `--config`, `GITLEAKS_CONFIG`, `.gitleaks.toml` del repositorio, reglas por defecto | TOML | `[extend]` suma reglas sobre las por defecto en vez de reemplazarlas |
| mise | `~/.config/mise/config.toml`, `mise.toml` del proyecto, `mise.local.toml` no versionado | TOML | La capa más cercana gana por clave |
| Ruff | `ruff.toml` o `pyproject.toml` del proyecto; `~/.config/ruff/ruff.toml` cuando el proyecto no tiene uno | TOML | `extend` hereda de otro archivo |

El patrón común tiene cuatro partes:
- un archivo de usuario en `~/.config/<herramienta>/` (o en `$XDG_CONFIG_HOME`);
- un archivo versionado en la raíz del proyecto;
- una variante `.local` que no se versiona;
- una variable de entorno que apunta a un archivo explícito.

Las capas más específicas ganan, y las listas de reglas se suman en lugar de reemplazarse.

## Decisión

| Capa (de menor a mayor prioridad) | Ruta |
| :--- | :--- |
| 1. Usuario | `$AGENT_PLUGINS_CONFIG`, o `$XDG_CONFIG_HOME/agent-plugins/config.json`, o `~/.config/agent-plugins/config.json` (la misma ruta en Windows, WSL y macOS) |
| 2. Proyecto, heredada | `.synapse/<nombre>.json`, `.claude/synapse-<nombre>.json` y `.claude/session-handoff.json`: se siguen leyendo |
| 3. Proyecto | `<raíz>/.agent-plugins.json` (versionado) |
| 4. Local | `<raíz>/.agent-plugins.local.json` (no versionado) |

- **Un solo archivo para todos los plugins**, con una sección por plugin: `"synapse"` y `"session-handoff"`. El nombre no depende de ningún host, para que el mismo archivo sirva en Claude Code, Codex, Antigravity y OpenCode.
- **Combinación:** los objetos se combinan clave por clave, las listas se suman sin duplicados y un valor simple de una capa alta reemplaza al de una baja. Es la misma regla en Python (`common.merge_config`) y en TypeScript (`handoff.mergeConfig`).
- **JSON y no TOML:** Synapse admite Python 3.10, que no trae `tomllib` (llegó en 3.11), y el mod de session-handoff no puede agregar dependencias. JSON no necesita nada externo en ninguno de los dos, y el esquema (`docs/agent-plugins.schema.json`) da autocompletado en el editor.
- **Archivo ausente o inválido:** no aporta nada. Synapse lo anota en su traza (`config.invalid`).
- **Seguridad:** editar cualquiera de estos archivos pide confirmación (`protect_files`), porque el agente no debe ampliar sus propias reglas. Un comando de confianza solo puede aprobar la forma exacta que declara, y corre después de las reglas de bloqueo y de confirmación, así que nunca anula un `block` ni un `ask`.

## Claves

Ver [`docs/agent-plugins.schema.json`](../../agent-plugins.schema.json) y el ejemplo [`docs/agent-plugins.example.json`](../../agent-plugins.example.json).

| Sección | Clave | Qué hace |
| :--- | :--- | :--- |
| `synapse` | `trusted_commands` | Comandos que Synapse aprueba sin preguntar, con su forma exacta (prefijo, banderas, interruptores y una bandera obligatoria con sus valores) |
| `synapse` | `routine_commands` | Prefijos de desarrollo rutinario que no consultan a Laya (`pass`) |
| `synapse` | `password_rule_values` | Valores exactos que la firma de contraseña deja pasar |
| `session-handoff` | `blockReasons`, `context`, `specsDir`, `decisionsDir`, `pendingDir`, `closing`, `phases`, `usageLimit` | Las mismas claves de antes (ver el README del plugin) |
