/**
 * The subscription's usage limits (five_hour, seven_day, spend_limit): when to warn, when to wrap up the turn, how
 * long the quota lasts at the current pace and when to resume. Pure: register.tsx and actions.ts do the I/O.
 *
 * Why (2026-11-28): two sessions hit the 5-hour limit with ~240k and ~355k tokens of context and no compaction; the
 * first answer after the reset wrote 341k tokens to the prompt cache again. Wrapping up before the limit and
 * compacting from the handoff (no model call) leaves a short session to resume.
 */
import type { LimitReading, LimitWindow } from '../types'

/** `usageLimit` of `.claude/session-handoff.json`, resolved. */
export type LimitConfig = {
  /** From this percent on, one visible warning per window. */
  warnPercent: number
  /** From this percent on, the turn wraps up: PROGRESS.md for the next session, then compaction. */
  wrapPercent: number
  /** A reset this close (in hours) resumes on its own; a farther one leaves the prompt for the user. */
  resumeMaxHours: number
  /** Below this many minutes of quota left, running subagents are stopped instead of awaited. */
  stopAgentsMinutes: number
  /** false: never submit the resume prompt; it is only left in the prompt box. */
  autoResume: boolean
}

export const DEFAULT_LIMIT: LimitConfig = {
  warnPercent: 90,
  wrapPercent: 98,
  resumeMaxHours: 5,
  stopAgentsMinutes: 5,
  autoResume: true,
}

/** Reads `usageLimit` from the raw config: each field of the wrong type or out of range keeps its default. */
export function parseLimitConfig(raw: unknown): LimitConfig {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const num = (v: unknown, d: number, min: number, max: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : d
  const warn = num(o.warnPercent, DEFAULT_LIMIT.warnPercent, 1, 100)
  const wrap = num(o.wrapPercent, DEFAULT_LIMIT.wrapPercent, 1, 100)
  return {
    warnPercent: Math.min(warn, wrap),
    wrapPercent: wrap,
    resumeMaxHours: num(o.resumeMaxHours, DEFAULT_LIMIT.resumeMaxHours, 0, 24 * 31),
    stopAgentsMinutes: num(o.stopAgentsMinutes, DEFAULT_LIMIT.stopAgentsMinutes, 0, 600),
    autoResume: typeof o.autoResume === 'boolean' ? o.autoResume : DEFAULT_LIMIT.autoResume,
  }
}

/** One reading of a window, kept to measure the pace. */
export type Reading = LimitReading

/** Readings kept per session: enough for the pace of the last half hour. */
export const READINGS_KEPT = 40
const PACE_WINDOW_MS = 30 * 60_000

/** A window's identity: the same kind after its reset is a new window. */
export const windowKey = (w: { kind: string; resetsAt?: string }): string => `${w.kind}@${w.resetsAt ?? ''}`

/** The window closest to its limit, or null when none reports a reading. */
export function hottest(windows: readonly LimitWindow[]): LimitWindow | null {
  return [...windows].sort((a, b) => b.percentUsed - a.percentUsed)[0] ?? null
}

export type Level = 'ok' | 'warn' | 'wrap'

export function levelOf(w: LimitWindow | null, c: LimitConfig): Level {
  if (!w) return 'ok'
  if (w.percentUsed >= c.wrapPercent) return 'wrap'
  return w.percentUsed >= c.warnPercent ? 'warn' : 'ok'
}

/** The readings with the new ones added: the newest READINGS_KEPT. */
export function addReadings(history: readonly Reading[], windows: readonly LimitWindow[], at: number): Reading[] {
  return [...history, ...windows.map(w => ({ at, ...w }))].slice(-READINGS_KEPT)
}

/** Percent points per minute the window gained over the last half hour, or null without two readings apart. */
export function pace(history: readonly Reading[], w: LimitWindow, now: number): number | null {
  const same = history.filter(r => windowKey(r) === windowKey(w) && now - r.at <= PACE_WINDOW_MS)
  const first = same[0]
  const last = same.at(-1)
  if (!first || !last || last.at - first.at < 60_000) return null
  const rate = (last.percentUsed - first.percentUsed) / ((last.at - first.at) / 60_000)
  return rate > 0 ? rate : null
}

/** Minutes until the window reaches 100 % at the current pace, or null when the pace is unknown. */
export function minutesLeft(w: LimitWindow, rate: number | null): number | null {
  if (rate === null) return null
  return Math.max(0, (100 - w.percentUsed) / rate)
}

/** Milliseconds until the window resets, or null without `resetsAt`. */
export function resetIn(w: LimitWindow, now: number): number | null {
  const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN
  return Number.isFinite(at) ? Math.max(0, at - now) : null
}

/** `2h 5m`, `3d 4h`, `12m`. */
export function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  const d = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  if (d) return `${d}d ${h}h`
  if (h) return `${h}h ${m % 60}m`
  return `${m}m`
}

const NAME: Record<string, string> = { five_hour: 'de 5 horas', seven_day: 'semanal', spend_limit: 'de gasto' }
export const limitName = (kind: string): string => NAME[kind] ?? kind

/** When to submit the resume prompt (a minute after the reset), or null: too far, unknown or turned off. */
export function resumeAt(w: LimitWindow, now: number, c: LimitConfig): number | null {
  const wait = resetIn(w, now)
  if (!c.autoResume || wait === null || wait > c.resumeMaxHours * 3_600_000) return null
  return now + wait + 60_000
}

/** A subagent still running when the turn must wrap up. */
export type RunningAgent = { id: string; description: string }

/** Stop the subagents when the quota left at this pace is shorter than the config allows; else wait for them. */
export function agentsAdvice(minutes: number | null, agents: readonly RunningAgent[], c: LimitConfig): 'stop' | 'wait' | null {
  if (!agents.length) return null
  return minutes !== null && minutes < c.stopAgentsMinutes ? 'stop' : 'wait'
}

/** The toast and context line at warnPercent. */
export function warnText(w: LimitWindow, now: number): string {
  const reset = resetIn(w, now)
  return `[session-handoff] Límite ${limitName(w.kind)} al ${w.percentUsed} %${reset === null ? '' : ` · se reinicia en ${span(reset)}`}.`
}

export type WrapInput = {
  window: LimitWindow
  now: number
  minutes: number | null
  /** The bound work, or null: then the text asks to create the handoff first. */
  work: string | null
  /** Where the handoff lives (`<store>/tmp/handoff`) and the session, to bind a new one. */
  base: string
  session: string
  agents: readonly RunningAgent[]
  advice: 'stop' | 'wait' | null
  /** When the plugin submits the resume prompt itself (Claude Code), or null: the user resumes. */
  resumeAt: number | null
  /** false where the host compacts on its own (Codex): the text does not promise a compaction. */
  compacts: boolean
}

/** What the model reads at wrapPercent: write the handoff for the next session and end the turn. */
export function wrapText(i: WrapInput): string {
  const reset = resetIn(i.window, i.now)
  const lines = [
    `[session-handoff] Límite ${limitName(i.window.kind)} al ${i.window.percentUsed} %` +
      (i.minutes === null ? '' : ` (unos ${Math.max(1, Math.round(i.minutes))} min de cuota a este ritmo)`) +
      (reset === null ? '' : `; se reinicia en ${span(reset)}`) +
      '. Cierra el trabajo AHORA para que la próxima sesión retome barata:',
  ]
  if (i.work)
    lines.push(
      `1. Actualiza PROGRESS.md de ${i.work}: Done con los hashes, Current, Remaining y un Next step concreto, que ` +
        'sirva de prompt para retomar en frío (archivo, comando o test exacto). Anota en NOTES.md lo que no cabe.',
    )
  else
    lines.push(
      `1. Esta sesión no tiene handoff: crea ${i.base}/<trabajo>/ (PROGRESS.md con Status, Phase, Done, Current, ` +
        `Remaining, ETA y Next step; DECISIONS.md; NOTES.md) y escribe su nombre en ${i.base}/.sessions/${i.session}. ` +
        'Sin handoff la sesión no se compacta y retomar cuesta todo el contexto.',
    )
  const list = i.agents.map(a => `${a.description || 'sin descripción'} (${a.id})`).join(', ')
  if (i.advice === 'stop')
    lines.push(
      `2. Subagentes en curso: ${list}. La cuota no alcanza para esperarlos: detenlos con TaskStop y anota en ` +
        'NOTES.md qué hacía cada uno, para relanzarlos al retomar.',
    )
  else if (i.advice === 'wait')
    lines.push(
      `2. Subagentes en curso: ${list}. La cuota alcanza para esperarlos: pon \`Phase: external-wait\`, cierra el ` +
        'turno y anota su resultado en PROGRESS.md cuando lleguen sus avisos.',
    )
  const resume = i.resumeAt !== null
    ? `retoma sola en ${span(i.resumeAt - i.now)}, tras el reinicio.`
    : 'el usuario retoma cuando se reinicie el límite.'
  lines.push(
    `${i.advice ? 3 : 2}. Termina el turno sin empezar otro paso. ` +
      (i.compacts
        ? `El plugin compacta la sesión desde el handoff (sin resumen del modelo) al cerrar el turno; ${resume}`
        : resume.charAt(0).toUpperCase() + resume.slice(1)),
  )
  return lines.join('\n')
}

/** The prompt that resumes the work after the reset. */
export function resumeText(work: string | null): string {
  return work
    ? `El límite de uso se reinició. Retoma ${work} desde el Next step de su PROGRESS.md; contrástalo antes con git status y git log.`
    : 'El límite de uso se reinició. Retoma el trabajo desde su handoff; contrástalo antes con git status y git log.'
}

/** Codex's rollout: the last `rate_limits` of a `token_count` event as windows (300 min → five_hour, 10080 → seven_day). */
export function codexWindows(rollout: string): LimitWindow[] {
  const at = rollout.lastIndexOf('"rate_limits"')
  if (at < 0) return []
  const start = rollout.lastIndexOf('\n', at) + 1
  const end = rollout.indexOf('\n', at)
  let limits: Record<string, unknown> | undefined
  try {
    const line = JSON.parse(rollout.slice(start, end < 0 ? undefined : end)) as { payload?: { rate_limits?: unknown } }
    limits = line.payload?.rate_limits as Record<string, unknown> | undefined
  } catch {
    return []
  }
  if (!limits || typeof limits !== 'object') return []
  const out: LimitWindow[] = []
  for (const key of ['primary', 'secondary']) {
    const w = limits[key] as { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown } | null | undefined
    if (!w || typeof w.used_percent !== 'number') continue
    const minutes = typeof w.window_minutes === 'number' ? w.window_minutes : 0
    const kind = minutes === 300 ? 'five_hour' : minutes === 10080 ? 'seven_day' : `${minutes}_minutes`
    const resetsAt = typeof w.resets_at === 'number' ? new Date(w.resets_at * 1000).toISOString() : undefined
    out.push(resetsAt ? { kind, percentUsed: w.used_percent, resetsAt } : { kind, percentUsed: w.used_percent })
  }
  return out
}
