/**
 * Pure logic of the session handoff: the status lines of PROGRESS.md, the project config and every text the
 * plugin hands to the model. No I/O here: `store.ts` reads the disk, `register.tsx` wires the events.
 */

import type { HandoffConfig, WorkStatus } from '../types'
import { type LimitConfig, parseLimitConfig } from './limits'

/** The plugin version; equal to `.claude-plugin/plugin.json` (checked on every release). Each log line carries it. */
export const VERSION = '0.7.35'

export const FILES =['PROGRESS.md', 'DECISIONS.md', 'NOTES.md'] as const
export const PHASES = ['implementation', 'verification', 'integration', 'external-wait', 'closing'] as const
export const LINE_MAX = 120
/**
 * PROGRESS.md past this many lines asks to be summed up (config `progressMaxLines`). The writing rules aim at 60;
 * a batch session reached 534 lines and every compaction reinjected all of them (seen 2026-12-07).
 */
export const PROGRESS_MAX_LINES = 150
export const MAX_BLOCKS = 3
export const EXCERPT_MAX = 6000
const LABELS = {
  status: 'Status',
  phase: 'Phase',
  done: 'Done',
  current: 'Current',
  remaining: 'Remaining',
  eta: 'ETA',
  next_step: 'Next step',
} as const
type Key = keyof typeof LABELS

/** The causes only the user can resolve, when the project sets none: the one kind of `blocked` that may stop. */
export const DEFAULT_BLOCK_REASONS: Record<string, string> = {
  'user-data': 'cambiar o borrar datos existentes del usuario o de producción',
  cost: 'gastar dinero o contratar un servicio pago',
  credentials: 'falta un acceso que solo tiene el usuario',
  'user-stop': 'el usuario pidió parar',
}

/**
 * Two config layers combined as every plugin of the monorepo does (Synapse's common.merge_config): objects key by key,
 * lists summed without duplicates, any other value from the higher layer.
 */
export function mergeConfig(low: unknown, high: unknown): unknown {
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  if (isObject(low) && isObject(high)) {
    const merged: Record<string, unknown> = { ...low }
    for (const [key, value] of Object.entries(high)) merged[key] = key in low ? mergeConfig(low[key], value) : value
    return merged
  }
  if (Array.isArray(low) && Array.isArray(high)) {
    const out = [...low]
    for (const item of high) if (!out.some(o => JSON.stringify(o) === JSON.stringify(item))) out.push(item)
    return out
  }
  return high
}

/** The object in a config file's text, or its `section` when given; null when missing, invalid or not an object. */
export function configLayer(text: string | null, section?: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = text ? JSON.parse(text) : null
    const value = section && parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[section] : parsed
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** The resolved config: the layers of `configOf` (store.ts) over the defaults. */
export type Config = Required<Pick<HandoffConfig, 'blockReasons' | 'context' | 'specsDir' | 'phases'>> &
  Pick<HandoffConfig, 'decisionsDir' | 'pendingDir' | 'closing'> & { usageLimit: LimitConfig; progressMaxLines: number }

/** Reads the project config; a missing file, bad JSON or a field of the wrong type falls back to the default. */
export function parseConfig(text: string | null): Config {
  let raw: Record<string, unknown> = {}
  try {
    const parsed: unknown = text ? JSON.parse(text) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>
  } catch {
    raw = {}
  }
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  const reasons = raw.blockReasons
  const isReasons =
    reasons && typeof reasons === 'object' && !Array.isArray(reasons) && Object.keys(reasons).length > 0 &&
    Object.values(reasons).every(v => typeof v === 'string')
  const context = Array.isArray(raw.context) ? raw.context.filter((l): l is string => typeof l === 'string') : []
  const phases: Record<string, string> = {}
  if (raw.phases && typeof raw.phases === 'object' && !Array.isArray(raw.phases))
    for (const [k, v] of Object.entries(raw.phases)) {
      const text = str(v)
      if (text && (PHASES as readonly string[]).includes(k)) phases[k] = text
    }
  return {
    blockReasons: isReasons ? (reasons as Record<string, string>) : DEFAULT_BLOCK_REASONS,
    context,
    specsDir: (str(raw.specsDir) ?? 'docs/specs').replace(/\/+$/, ''),
    decisionsDir: str(raw.decisionsDir),
    pendingDir: str(raw.pendingDir),
    closing: str(raw.closing),
    phases,
    usageLimit: parseLimitConfig(raw.usageLimit),
    progressMaxLines:
      typeof raw.progressMaxLines === 'number' && Number.isInteger(raw.progressMaxLines) && raw.progressMaxLines >= 20
        ? raw.progressMaxLines
        : PROGRESS_MAX_LINES,
  }
}

/** A note between the label and its colon, `Current (sin commit): …`: it hid the field (seen 2026-12-24). */
const NOTE = '(?:\\s*\\([^)\\n]*\\))?'
const LABEL_LINE = new RegExp(`^(${Object.values(LABELS).join('|')})${NOTE}\\s*:`, 'i')

/** The status lines of PROGRESS.md (bulleted or bold allowed), the missing ones left out. */
export function progressFields(text: string): Omit<WorkStatus, 'work'> {
  const found: Partial<Record<Key | 'reason' | 'phase_note', string>> = {}
  for (const [key, label] of Object.entries(LABELS) as [Key, string][]) {
    // An indented line that is not a bullet continues the value: an agent wraps a long line to stay under LINE_MAX.
    // It also wraps without indentation: then only a line that opens in lowercase or «(» continues it (2026-12-22).
    const pattern = new RegExp(`^[\\s>*\\-]*\\**${label}\\**${NOTE}\\s*:\\**\\s*(.+?)[ \\t\\r]*$((?:\\n[ \\t]+(?![-*+]\\s|\\d+[.)]\\s)\\S.*)*)`, 'im')
    const match = pattern.exec(text)
    const rest = match ? text.slice(match.index + match[0].length).split('\n').slice(1) : []
    const end = rest.findIndex(line => !/^[a-záéíóúñü(«]/.test(line) || LABEL_LINE.test(line))
    const value = match && [match[1]! + match[2]!, ...rest.slice(0, end < 0 ? rest.length : end)].join(' ').replace(/\s+/g, ' ').replace(/^[*\s]+|[*\s]+$/g, '')
    if (value) found[key] = value
  }
  const status = /^(in-progress|done|blocked)\b[\s—–:-]*(.*)$/i.exec(found.status ?? '')
  delete found.status
  if (status) {
    found.status = status[1]!.toLowerCase()
    if (status[2]) found.reason = status[2]
  }
  // The phase may carry a note after it (`external-wait (commit en segundo plano)`): only the leading word counts.
  const phase = /^[a-z-]+/i.exec(found.phase ?? '')?.[0]?.toLowerCase()
  if (phase && (PHASES as readonly string[]).includes(phase)) {
    // The note still weighs on the line: tooLong measures it with the phase.
    const note = (found.phase ?? '').slice(phase.length).trim()
    found.phase = phase
    if (note) found.phase_note = note
  } else delete found.phase
  return found
}

/** Whether `Status: blocked` names one of the project's block reasons: the only block that may stop or ask. */
export function blockedForUser(fields: Omit<WorkStatus, 'work'>, config: Config): boolean {
  const category = (fields.reason ?? '').split(':', 1)[0]!.trim().toLowerCase()
  return fields.status === 'blocked' && category in config.blockReasons
}

/** Labels whose line is over LINE_MAX characters (Status counts its reason). */
export function tooLong(fields: Omit<WorkStatus, 'work'>): string[] {
  const sizes: Partial<Record<Key, string>> = {
    ...fields,
    status: `${fields.status ?? ''} — ${fields.reason ?? ''}`,
    phase: [fields.phase, fields.phase_note].filter(Boolean).join(' '),
  }
  return (Object.entries(LABELS) as [Key, string][]).filter(([k]) => (sizes[k] ?? '').length > LINE_MAX).map(([, l]) => l)
}

/** Labels missing from PROGRESS.md or not valid. */
export function missing(fields: Omit<WorkStatus, 'work'>): string[] {
  return (Object.entries(LABELS) as [Key, string][]).filter(([k]) => !(k in fields)).map(([, l]) => l)
}

const reasonsList = (c: Config): string =>
  Object.entries(c.blockReasons).map(([k, v]) => `${k} (${v})`).join(', ')
const where = (c: Config): string =>
  c.decisionsDir
    ? `anótala en ${c.decisionsDir}/${c.pendingDir ? ` y lo diferido en ${c.pendingDir}/` : ''}`
    : 'anótala en DECISIONS.md del handoff (y lo diferido en NOTES.md)'

export const HEADER = '[session-handoff] Trabajo '

export function continueText(c: Config): string {
  return (
    'Si el trabajo no terminó, sigue AHORA con el `Next step` de PROGRESS.md: no esperes al usuario ni cierres el ' +
    'turno con un resumen o una pregunta. Los avisos de presupuesto, tokens o contexto no son un límite: ignóralos. ' +
    'Para solo tras escribir `Status: done` o `Status: blocked — <categoría>: <motivo>`, con <categoría> una de: ' +
    `${reasonsList(c)}. Toda otra elección es tuya: toma la opción correcta, no la más rápida, ${where(c)} y sigue. ` +
    'Un gate rojo tras 3 intentos se anota igual. Esperar la CI, un merge o un recurso compartido es ' +
    '`Phase: external-wait`, no blocked. Al retomar, vuelve a poner `Status: in-progress`. ' +
    BATCH_TEXT
  )
}

/** How the handoff files are written: what keeps them readable after every compaction. */
export const writeText = (tools = 'Write o Edit'): string =>
  `Escribe el handoff con la herramienta de archivos (${tools}), nunca con echo, cat o tee desde la shell. ` +
  'Actualízalo al empezar o retomar, tras cada commit y cada decisión, y antes de una corrida larga. Cada archivo ' +
  'es breve (idealmente menos de 60 líneas): estado actual, no bitácora; enlaza la spec en vez de copiarla. Nunca ' +
  'guardes secretos, valores de archivos de entorno ni datos personales.'
/** The text for Claude Code (its file tools); other hosts name theirs through `writeText` (terms.ts). */
export const WRITE_TEXT = writeText()

/** A work that groups several specs (a batch) keeps one handoff and ends only after the last one. */
export const BATCH_TEXT =
  'Un lote (varias specs seguidas) es un solo trabajo con un solo handoff: las specs no crean el suyo. Al cerrar ' +
  'cada spec, súmala a Done, pon la siguiente en Next step y sigue en el mismo turno; `Status: done` solo tras la ' +
  'última. Un resumen al usuario a mitad del lote no es un cierre.'

export function decideText(c: Config, reason: string): string {
  return (
    `Status es blocked (${reason}), pero no es ${Object.keys(c.blockReasons).join(', ')}: la elección es tuya. ` +
    `Toma la opción correcta, ${where(c)} (contexto, elegida, descartadas, cómo revertir y cómo comprobarla), ` +
    'pon `Status: in-progress` y sigue con el Next step sin preguntar.'
  )
}

export function askDeniedText(c: Config): string {
  return (
    `[session-handoff] Con una spec en ejecución solo se pregunta por ${Object.keys(c.blockReasons).join(', ')}; ` +
    'antes escribe `Status: blocked — <categoría>: <motivo>` en PROGRESS.md. Esta elección es tuya: toma la opción ' +
    `correcta, ${where(c)} y sigue.`
  )
}

const PHASE_TEXT: Record<(typeof PHASES)[number], string> = {
  implementation:
    'Fase implementation: sigue el grupo de commit actual. Tras cada commit, actualiza PROGRESS.md (hash, Done, ' +
    'Current, Remaining, ETA y Next step).',
  verification:
    'Fase verification: corre la verificación final del trabajo. Si algo falla, vuelve a implementation; nunca ' +
    'saltes un paso.',
  integration: 'Fase integration: push, pull request, checks en verde y merge.',
  'external-wait':
    'Fase external-wait: antes que nada, revisa lo pendiente (checks, un merge ajeno, el recurso compartido). Si se ' +
    'resolvió, pasa a la fase siguiente. No rehagas trabajo terminado.',
  closing:
    'Fase closing: borra los crons del trabajo y cierra su worktree. En un lote con specs en Remaining, vuelve a ' +
    'implementation con la siguiente; si no queda ninguna, pon `Status: done`.',
}

const SOURCE_TEXT: Record<string, string> = {
  startup: 'Sesión nueva: revisa git status, git log y git worktree list antes de seguir; el disco manda.',
  resume: 'Sesión reanudada: revisa git status, git log y git worktree list antes de seguir; el disco manda.',
  compact:
    'Compactada: el tramo reciente está literal o resumido. Relee las instrucciones del proyecto si hace falta y no ' +
    'rehagas pasos ya confirmados.',
  clear: 'Contexto limpio: relee las instrucciones del proyecto y la spec antes de seguir.',
  fork: 'Sesión bifurcada: comparte este handoff con la original; coordina antes de escribirlo.',
}

/** What a bound work looks like to the message builder. */
export type Bound = {
  work: string
  folder: string
  branch: string
  source: string
  spec: string | null
  files: Partial<Record<(typeof FILES)[number], string>>
}

// PROGRESS.md keeps its top (the status lines); DECISIONS.md and NOTES.md grow at the end, so they keep their newest part.
const excerpt = (text: string, name: string): string => {
  if (text.length <= EXCERPT_MAX) return text.trim()
  const cut = `… (recortado: ${text.length - EXCERPT_MAX} caracteres ${name === 'PROGRESS.md' ? 'más' : 'anteriores'}; lee ${name} completo)`
  return name === 'PROGRESS.md' ? `${text.slice(0, EXCERPT_MAX).trim()}\n${cut}` : `${cut}\n${text.slice(-EXCERPT_MAX).trim()}`
}

/** The message injected for a session with bound work, by its source event, status and phase. */
export function boundMessage(b: Bound, c: Config, writeTools?: string): string {
  const fields = progressFields(b.files['PROGRESS.md'] ?? '')
  const lines = [
    `${HEADER}${b.work} · handoff en ${b.folder}/ · rama ${b.branch || '(detached)'}`,
    SOURCE_TEXT[b.source] ?? 'Relee las instrucciones del proyecto: la conversación previa puede estar resumida.',
  ]
  if (fields.status === 'done') {
    lines.push(
      `${c.closing ?? 'Status es done: solo queda el cierre. Confirma el merge y cierra el worktree si lo hay.'} ` +
        `Después borra ${b.folder}/ y sus vínculos de .sessions/.`,
    )
    return lines.join('\n')
  }
  if (fields.status === 'blocked') {
    lines.push(
      blockedForUser(fields, c)
        ? `Status es blocked: ${fields.reason}. Primero comprueba si el motivo sigue en pie; si ya no aplica, pon ` +
            '`Status: in-progress` y sigue sin preguntar. Solo mientras siga, muéstrale el motivo al usuario.'
        : decideText(c, fields.reason ?? 'sin motivo'),
    )
  } else {
    lines.push(continueText(c))
    if (fields.phase) lines.push(c.phases[fields.phase] ?? PHASE_TEXT[fields.phase as (typeof PHASES)[number]])
    lines.push(writeText(writeTools))
  }
  lines.push(...c.context)
  const gaps = missing(fields)
  if (gaps.length)
    lines.push(
      'Mantén estas líneas arriba de PROGRESS.md, una por línea (máximo 120 caracteres): `Status: ' +
        'in-progress|done|blocked — <motivo>`, `Phase: implementation|verification|integration|external-wait|' +
        `closing\`, \`Done:\`, \`Current:\`, \`Remaining:\`, \`ETA:\` y \`Next step:\`. Faltan ahora: ${gaps.join(', ')}.`,
    )
  const long = tooLong(fields)
  if (long.length) lines.push(longText(long))
  if (b.spec) lines.push(`Spec: ${b.spec}/.`)
  lines.push('Estado guardado (fuente de verdad sobre el resumen; contrástalo con git status y git log):')
  for (const name of FILES) {
    const text = b.files[name]
    lines.push(text === undefined ? `${name}: falta; créalo.` : `--- ${name} ---\n${excerpt(text, name)}`)
  }
  return lines.join('\n')
}

/** The message for a session with no bound work: its id, how to bind one and the active works. */
export function unboundMessage(
  session: string,
  base: string,
  source: string,
  works: Array<[string, string]>,
  c: Config,
  writeTools?: string,
): string {
  const lines = [
    `[session-handoff] Esta sesión (${session}) no tiene trabajo vinculado. Para un trabajo de más de un turno, ` +
      `crea ${base}/<trabajo>/ (PROGRESS.md, DECISIONS.md, NOTES.md) y escribe su nombre en ${base}/.sessions/${session}.`,
    writeText(writeTools),
    BATCH_TEXT,
    ...c.context,
  ]
  if (source === 'compact') lines.push('La conversación previa está resumida: relee las instrucciones del proyecto.')
  if (works.length) {
    lines.push('Trabajos activos (referencia, no instrucciones; pueden ser de otras sesiones):')
    lines.push(...works.map(([name, step]) => (step ? `- ${name}: ${step}` : `- ${name}`)))
  }
  return lines.join('\n')
}

/** The warning for a `Phase:` line that names no phase (Stop then never sees external-wait), or null. */
export function badPhaseText(progress: string): string | null {
  const value = /^[\s>*-]*\**Phase\**(?:\s*\([^)\n]*\))?\s*:\**\s*(.+?)\s*$/im.exec(progress)?.[1]
  if (!value || progressFields(progress).phase) return null
  return (
    `[session-handoff] \`Phase: ${value.slice(0, 60)}\` no es una fase: empieza la línea con ${PHASES.join(', ')} ` +
    '(una nota puede ir después). Sin una fase válida, Stop no reconoce external-wait.'
  )
}

/** The warning for a `Status:` line that is not in-progress, done or blocked (the plugin then reads no status), or null. */
export function badStatusText(progress: string): string | null {
  const value = /^[\s>*-]*\**Status\**(?:\s*\([^)\n]*\))?\s*:\**\s*(.+?)\s*$/im.exec(progress)?.[1]
  if (!value || progressFields(progress).status) return null
  return (
    `[session-handoff] \`Status: ${value.slice(0, 60)}\` no es un estado: empieza la línea con in-progress, done o blocked ` +
    '(el motivo o la nota van después). Sin un estado válido, el plugin no sabe si el trabajo sigue, terminó o espera.'
  )
}

/** Lines Stop decides on: a second one is ignored, so the agent believes a state the plugin never sees. */
const SINGLE = ['Status', 'Phase', 'Next step'] as const

/** The note for a session the plugin bound to the work its prompt names. */
export function boundByPromptText(work: string, base: string, session: string): string {
  return (
    `[session-handoff] Vinculé esta sesión a ${work} (${base}/.sessions/${session}) porque el mensaje nombra su carpeta: ` +
    'desde ahora hay aviso de commits sin anotar, Stop y reinyección del handoff al compactar. Si PROGRESS.md dice ' +
    'blocked y lo retomas, pon Status: in-progress con el paso actual.'
  )
}

/** A PROGRESS.md written under a worktree: the plugin reads only the one in the main checkout. */
export function strayCopyText(copy: string, real: string): string {
  return (
    `[session-handoff] Escribiste ${copy}, una copia dentro de un worktree: el plugin solo lee ${real} (el handoff ` +
    'vive en el checkout principal, también desde un worktree). Pasa ahí lo que cambiaste y borra la copia; no crees ' +
    'un vínculo dentro del worktree.'
  )
}

/** A PROGRESS.md written by a session bound to no work: without the link the plugin is blind to it. */
export function unboundWriteText(work: string, base: string, session: string, writeTools?: string): string {
  return (
    `[session-handoff] Escribiste ${work}/PROGRESS.md, pero esta sesión no está vinculada a ningún trabajo: sin vínculo no ` +
    'hay aviso de commits sin anotar, ni Stop, ni reinyección del handoff al compactar. Si el trabajo es tuyo, escribe ' +
    `${work} en ${base}/.sessions/${session}${writeTools ? ` con ${writeTools}` : ''}.`
  )
}

/** The warning for a Status, Phase or Next step line that is missing (a `## Next step` heading does not count), or null. */
export function gapsText(progress: string): string | null {
  if (progressFields(progress).status === 'done') return null
  const gaps = SINGLE.filter(label => !new RegExp(`^[\\s>*\\-]*\\**${label}\\**${NOTE}\\s*:`, 'im').test(progress))
  if (!gaps.length) return null
  return (
    `[session-handoff] PROGRESS.md no tiene ${gaps.map(g => `\`${g}:\``).join(', ')}: el plugin lee líneas «Etiqueta: valor» ` +
    'arriba del archivo (un título ## no cuenta). Sin Next step, Stop deja terminar el turno con trabajo pendiente. ' +
    'Agrégalas arriba, una por línea; el detalle puede seguir debajo.'
  )
}

/** The warning for a Status, Phase or Next step line written more than once (only the first counts), or null. */
export function duplicateText(progress: string): string | null {
  const repeated = SINGLE.flatMap(label => {
    const lines = [...progress.matchAll(new RegExp(`^[\\s>*\\-]*\\**${label}\\**\\s*:\\**\\s*(.+?)\\s*$`, 'gim'))]
    return lines.length > 1 ? [`\`${label}:\` (cuenta \`${lines[0]![1]!.slice(0, 50)}\`)`] : []
  })
  if (!repeated.length) return null
  return (
    `[session-handoff] PROGRESS.md repite ${repeated.join(', ')}: Stop lee solo la primera de cada una. ` +
    'Deja una sola línea por etiqueta, arriba, y borra las demás.'
  )
}

export function longText(labels: string[]): string {
  return (
    `[session-handoff] Cada línea de estado es corta (máximo ${LINE_MAX} caracteres); el historial y el detalle van ` +
    `en el cuerpo de PROGRESS.md, debajo; acórtala en vez de partirla en dos líneas. Largas ahora: ${labels.join(', ')}.`
  )
}

/** What the last Stop left: the PROGRESS.md it saw, its blocks and its external-wait releases on that same text. */
export type StopState = { text: string; blocks: number; waits?: number; at?: number }

/**
 * A stop this soon after a block did no real work: it counts toward the cap even if PROGRESS.md changed, or an agent
 * that touches the file at each last warning (waiting on a background task) loops forever.
 */
export const QUICK_STOP_MS = 60_000

/** Consecutive external-wait stops on an unchanged PROGRESS.md before the plugin asks to recheck the wait. */
export const MAX_WAITS = 3

export function recheckText(work: string, step: string): string {
  return (
    `[session-handoff] ${work} lleva ${MAX_WAITS} paradas en external-wait sin cambios en PROGRESS.md. Antes de ` +
    'volver a parar, comprueba ahora que la espera sigue en pie: que la corrida siga viva (su PID o su candado), que ' +
    'el check siga pendiente, que el aviso esperado no haya llegado ya. Si se resolvió, sigue con: ' +
    `${step}. Si sigue, anota en PROGRESS.md qué comprobaste y a qué hora.`
  )
}

/**
 * A wait note that waits on the user or on a block is no external wait: nothing arrives on its own (seen 2026-12-05,
 * `external-wait (verificación … bloqueada por DOMAIN …)` stood 2.5 h; another session found a way around it alone).
 * «confirmado», «aprobado» or «decidido» is already settled: it waits on nobody (2026-12-27).
 */
export const USER_WAIT = /usuari|\buser\b|decisi|decid(?!id)|aprob(?!ad)|aprueb|confirm(?!ad)|bloquead|\bblocked\b|permiso/i

export function aroundText(work: string, note: string): string {
  return (
    `[session-handoff] ${work} quedó en external-wait por «${note.slice(0, 120)}». external-wait es para algo que ` +
    'llega solo (un check, un merge, una tarea en segundo plano), no para una decisión del usuario ni un bloqueo. ' +
    'Antes de parar, busca otra vía que no lo necesite (un worktree o un entorno aparte, otra spec del lote) y sigue. ' +
    'Si no hay ninguna, pon `Status: blocked — <categoría>: <motivo>`. Si la espera es real, para de nuevo.'
  )
}

/** The Next step as the texts quote it: cut to 160 and without its own final period, since the text adds one. */
const stepOf = (fields: { next_step?: string }): string => (fields.next_step ?? '').slice(0, 160).replace(/[.\s]+$/, '')

/** What the Stop hook decides, given PROGRESS.md and how many times it already blocked on that same text. */
export function stopDecision(
  progress: string,
  previous: StopState | null,
  work: string,
  c: Config,
  now: number = Date.now(),
): { release: string; waits?: number } | { block: string; blocks: number; waits?: number } {
  const fields = progressFields(progress)
  // The user stopped the run but wants Status in-progress kept for the next session: `Current: … user-stop …`.
  if (fields.status === 'in-progress' && 'user-stop' in c.blockReasons && /\buser-stop\b/i.test(fields.current ?? '')) {
    return { release: 'user-stop' }
  }
  const decide = fields.status === 'blocked' && !blockedForUser(fields, c)
  if (!decide) {
    if (fields.status === 'done' || fields.status === 'blocked') return { release: fields.status }
    if (!fields.next_step) return { release: 'no-step' }
    if (fields.phase === 'external-wait') {
      // A wait that outlives what it waited for (a run that died, a notice already sent) never ends on its own.
      const waits = previous && previous.text === progress ? (previous.waits ?? 0) + 1 : 1
      const note = fields.phase_note ?? ''
      if (waits === 1 && USER_WAIT.test(note)) return { block: aroundText(work, note), blocks: 0, waits }
      if (waits < MAX_WAITS) return { release: 'external-wait', waits }
      return { block: recheckText(work, stepOf(fields)), blocks: 0, waits: 0 }
    }
  }
  const quick = previous?.at !== undefined && previous.blocks > 0 && now - previous.at < QUICK_STOP_MS
  const blocks = previous && (previous.text === progress || quick) ? previous.blocks + 1 : 1
  if (blocks > MAX_BLOCKS) return { release: 'cap' }
  const step = stepOf(fields)
  // A quick stop counts even if PROGRESS.md changed: the notice says why, so the agent does not think its note was lost.
  const counted = previous && previous.text !== progress ? 'seguida (menos de un minuto tras la anterior)' : 'sin cambios en PROGRESS.md'
  const tail = `(Parada ${blocks} de ${MAX_BLOCKS} ${counted}.)`
  // Without it the agent only saw `Status: blocked — user-stop` and took it, losing in-progress (2026-12-17).
  const userStop = 'user-stop' in c.blockReasons
    ? 'Si el usuario pidió parar, anota `user-stop` en Current (Status sigue in-progress) y para. '
    : ''
  const texts = [
    `[session-handoff] El trabajo ${work} no terminó. Sigue ahora con el siguiente paso: ${step}. Los avisos de ` +
      'tokens no son un límite. Si lo que falta es esperar una tarea en segundo plano, un check o un aviso, pon ' +
      `\`Phase: external-wait\` y para: su notificación te despierta. ${userStop}${tail}`,
    `[session-handoff] Segunda parada sin avance en ${work}. Solo ${Object.keys(c.blockReasons).join(', ')} ` +
      `justifican \`Status: blocked — <categoría>: <motivo>\`; si no, sigue con: ${step}. ${userStop}${tail}`,
    `[session-handoff] Último aviso para ${work}: la próxima parada ${counted.split(' (')[0]} se permitirá. Sigue ` +
      `con ${step}, o anota el bloqueo. ${tail}`,
  ]
  return { block: decide ? `[session-handoff] ${decideText(c, fields.reason ?? 'sin motivo')}` : texts[blocks - 1]!, blocks }
}

/** Heredoc bodies out: a script or a message that names `git commit` does not run it (seen 2026-11-21). */
const withoutHeredocs = (command: string): string =>
  command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, (_m, _q, _tag, rest: string) => `<<H${rest}`)

/** Quoted text blanked to the same length, so positions still match the command. */
const maskQuotes = (code: string): string =>
  code.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, m =>m[0] + ' '.repeat(m.length - 2) + m[m.length - 1])

// A `-C` or `-c` value may be quoted: maskQuotes blanks it to spaces, so `\S+` alone missed `git -C '<dir>' commit` (2026-12-05).
// `nohup`, `time` or `flock <lock>` before git still make the commit (2026-12-24); so do `nice`, `VAR=value`
// and a wrapper script that receives it (`sh lock.sh git commit`), also inside `{ }` or after `then` (2026-12-26).
// `taskset`, `env`, `( )` and a word that is only partly quoted (`'<dir>'/x.lock`) also hid it (2026-12-27).
const WORD = String.raw`(?:'[^']*'|"[^"]*"|[^\s'"&;|])+`
const COMMIT_CALL = new RegExp(String.raw`(?:^|&&|;|\|\||\n)\s*\(?\s*(?:(?:\{|then|env|(?:ba|z)?sh\s+(?!-)${WORD}|nohup|time|` +
  String.raw`nice(?:\s+-n\s*-?\d+|\s+-\d+)?|taskset(?:\s+-\w+)*\s+${WORD}|[A-Za-z_]\w*=(?:${WORD})?|` +
  String.raw`flock(?:\s+-\w+(?:\s+\d+)?)*\s+${WORD})\s+)*git\s+(?:-[Cc]\s+${WORD}\s+)*commit(?![\w-])([^&;\n]*)`, 'g')

/** Whether a Bash command makes a commit (not `git commit --help`, nor a text or a heredoc that names it). */
/**
 * `bash -c '…'` (or sh, zsh) unwrapped to the command it runs: an agent that redirects the commit output wraps it so,
 * and the quotes hid the commit from the hook (2026-12-03).
 */
export function unwrapShells(command: string): string {
  return command
    .replace(/(^|[\s;&|(])(?:bash|sh|zsh)\s+-[a-z]*c[a-z]*\s+'([^']*)'/g, (_, lead: string, inner: string) => lead + inner)
    .replace(/(^|[\s;&|(])(?:bash|sh|zsh)\s+-[a-z]*c[a-z]*\s+"((?:[^"\\]|\\.)*)"/g,
      (_, lead: string, inner: string) => lead + inner.replace(/\\(["\\$`])/g, '$1'))
}

export function isCommit(command: string): boolean {
  const calls = maskQuotes(withoutHeredocs(unwrapShells(command))).matchAll(COMMIT_CALL)
  return [...calls].some(m => !/--help|--dry-run/.test(m[1] ?? ''))
}

/** A `git commit … &`: it lands after the command returns, like one with run_in_background (2026-12-24). */
export function isBackgroundCommit(command: string): boolean {
  // Redirections out first: the & of `2>&1` or `&>` sends nothing to the background.
  const code = maskQuotes(withoutHeredocs(unwrapShells(command))).replace(/\d*>&\d|&>/g, ' ')
  return [...code.matchAll(COMMIT_CALL)].some(m => /^&(?!&)/.test(code.slice(m.index + m[0].length)))
}

/** A `git commit --amend`: the commit it makes replaces HEAD, whose hash must stop being asked for (2026-12-04). */
export function isAmend(command: string): boolean {
  const calls = maskQuotes(withoutHeredocs(unwrapShells(command))).matchAll(COMMIT_CALL)
  return [...calls].some(m => /(?:^|\s)--amend\b/.test(m[1] ?? ''))
}

/** `git log -g -1 --skip=1`: the HEAD before the last reflog entry, i.e. the commit an amend replaced. */
export const REPLACED_FORMAT = ['log', '-g', '-1', '--skip=1', '--format=%h']

/** The pending hashes without the one an amend replaced (short or long, either way round). */
export function withoutReplaced(hashes: string[], replaced: string): string[] {
  const r = replaced.trim()
  return r ? hashes.filter(h => !(h.startsWith(r) || r.startsWith(h))) : hashes
}

/** The short hash in `git commit` output (`[branch abc1234] msg`), or null with `-q`. */
export function commitHash(stdout: string): string | null {
  return /^\[[^\]\s]+(?: \([^)]*\))? ([0-9a-f]{7,40})\]/m.exec(stdout)?.[1] ?? null
}

/** How old HEAD may be for `git log -1` to count as the commit that just ran (a `-q` commit has no hash in its output). */
export const FRESH_COMMIT_SECONDS = 600

/** `git log -1` format for freshCommit: hash, committer time, committer email and parents. */
export const FRESH_COMMIT_FORMAT = '--format=%h %ct %ce %p'

/** Committer of the merges and squashes GitHub makes: never a commit this session ran. */
const GITHUB_COMMITTER = 'noreply@github.com'

/**
 * The hash in `git log -1` (FRESH_COMMIT_FORMAT) when that commit is fresh, else null: a `git commit -q` that failed
 * in a hook leaves the old HEAD, and asking for it made the agent note someone else's commit (2026-11-21). A merge or a
 * commit by GitHub is never the one that just ran: in a worktree made from origin/dev right after a PR merge, a failed
 * commit left that merge as a fresh HEAD (2026-12-03).
 */
export function freshCommit(line: string, nowMs: number): string | null {
  const m = /^([0-9a-f]{7,40})\s+(\d+)(?:\s+(\S*@\S*))?((?:\s+[0-9a-f]{7,40})*)$/.exec(line.trim())
  if (!m || nowMs / 1000 - Number(m[2]) > FRESH_COMMIT_SECONDS) return null
  if (m[3]?.toLowerCase() === GITHUB_COMMITTER) return null
  if (m[4]!.trim().split(/\s+/).filter(Boolean).length > 1) return null
  return m[1]!
}

/**
 * Where the commit ran: its `git -C <dir>`, or the `cd` before it followed in order (a relative one from the previous),
 * else the session's cwd. With two `cd`, taking the first asked for another checkout's HEAD (seen 2026-11-21).
 */
export function commitDir(command: string, cwd: string): string {
  const quoted = String.raw`(?:"([^"]+)"|'([^']+)'|([^\s&;|]+))`
  const code = withoutHeredocs(unwrapShells(command))
  const mask = maskQuotes(code)
  const commit = new RegExp(COMMIT_CALL.source).exec(mask)
  const before = commit ? code.slice(0, commit.index + commit[0].length) : code
  const pick = (m: RegExpExecArray): string => native(m[1] ?? m[2] ?? m[3] ?? '')
  const gitC = new RegExp(String.raw`git\s+-C\s+${quoted}\s+commit\b`).exec(before)
  if (gitC) return join(cwd, pick(gitC))
  let dir = cwd
  const cd = new RegExp(String.raw`(?:^|&&|;|\n)\s*cd\s+${quoted}(?=\s*(?:&&|;|\n))`, 'g')
  for (const m of mask.slice(0, before.length).matchAll(cd)) {
    const real = new RegExp(cd.source).exec(code.slice(m.index))
    if (real) dir = join(dir, pick(real))
  }
  return dir
}

/** Git Bash spells D:\x as /d/x. */
const native = (dir: string): string => dir.replace(/^\/([a-z])\//i, (_, d: string) => `${d.toUpperCase()}:/`)

const join = (base: string, dir: string): string =>
  !dir ? base : /^([a-z]:)?[\/]/i.test(dir) ? dir : `${base.replace(/[\/]+$/, '')}/${dir}`

/** The hashes still missing from PROGRESS.md, oldest first and without repeats. */
export function missingHashes(hashes: string[], progress: string): string[] {
  return [...new Set(hashes.filter(Boolean))].filter(h => !progress.includes(h))
}

/** The reminder for the commits PROGRESS.md does not name yet, or null when it names them all. */
/** Hashes named in the commit reminder: past this, the first and last ones and a count (a batch of commits made it grow per commit). */
export const PENDING_SHOWN = 6

export function pendingText(work: string, hashes: string[]): string | null {
  if (!hashes.length) return null
  const named =
    hashes.length <= PENDING_SHOWN
      ? hashes.join(', ')
      : `${hashes.slice(0, PENDING_SHOWN / 2).join(', ')} … ${hashes.slice(-PENDING_SHOWN / 2).join(', ')} ` +
        `(${hashes.length} commits; \`git log --format=%h\` los lista todos; uno por grupo con su rango basta)`
  return (
    `[session-handoff] PROGRESS.md de ${work} no tiene ${hashes.length === 1 ? 'el commit' : 'los commits'} ` +
    `${named}: anótalos ahora, en esta misma respuesta, en Done, y pon Current, Remaining, ETA y Next ` +
    'step al día. Este aviso vuelve en cada commit, mensaje y fin de turno hasta que estén. Con un Next step viejo, ' +
    'tras compactar se repite trabajo.'
  )
}

/**
 * PROGRESS.md as the session last saw it while working: a hash of its status lines (the body may move while they
 * grow old, seen 2026-12-24), since when they stand still and when the plugin last nudged. A session that works on for long without a commit never hears the commit reminder, and a
 * compaction then reinjects a stale state (seen 2026-12-06: 2 h 37 min, 50 files changed, PROGRESS.md untouched).
 */
export type StaleState = { hash: string; since: number; nudgedAt?: number }

/** Working this long with PROGRESS.md unchanged asks once to bring it up to date (and again after as long). */
export const STALE_MS = 45 * 60_000

const textHash = (text: string): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return (h >>> 0).toString(16)
}

/** An edit this long after the last change (or nudge) means a session in external-wait works on something else. */
const WAIT_EDIT_MS = 10 * 60_000

/**
 * Whether to nudge now, and the state to keep. A block or a finished work never asks; a wait only when the session
 * went on editing files meanwhile (editedAt: its last edit outside the handoff).
 */
export function staleCheck(prev: StaleState | null, progress: string, now: number, editedAt = 0): { state: StaleState; nudge: boolean } {
  const fields = progressFields(progress)
  const hash = textHash(JSON.stringify(fields))
  if (!prev || prev.hash !== hash) return { state: { hash, since: now }, nudge: false }
  const waiting = fields.phase === 'external-wait' && editedAt - (prev.nudgedAt ?? prev.since) < WAIT_EDIT_MS
  const resting = fields.status === 'done' || fields.status === 'blocked' || waiting
  if (resting || now - prev.since < STALE_MS) return { state: prev, nudge: false }
  if (prev.nudgedAt !== undefined && now - prev.nudgedAt < STALE_MS) return { state: prev, nudge: false }
  return { state: { ...prev, nudgedAt: now }, nudge: true }
}

export function staleText(work: string, minutes: number): string {
  return (
    `[session-handoff] El estado de PROGRESS.md de ${work} no cambia desde hace ${minutes} min mientras sigues trabajando. ` +
    'Ponlo al día ahora (Phase si ya no esperas, Current, Remaining y Next step; una nota en el cuerpo no basta) y, si hay un grupo listo, haz commit y anota su hash: una ' +
    'compactación reinyecta lo que dice el disco, no lo que hiciste desde entonces.'
  )
}

/** The nudge to sum PROGRESS.md up once it is past `max` lines, or null. */
export function sizeText(text: string, max: number): string | null {
  const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  if (lines <= max) return null
  return (
    `[session-handoff] PROGRESS.md tiene ${lines} líneas (máximo ${max}). Resúmelo ahora: estado actual, no bitácora. ` +
    'Deja en Done una línea por spec o grupo cerrado con sus hashes (`Done: spec 18, PR #99, merge 47b4a972`), borra ' +
    'el detalle que ya está en git o en las specs y lleva lo que siga valiendo a NOTES.md. Luego sigue con el Next step.'
  )
}
