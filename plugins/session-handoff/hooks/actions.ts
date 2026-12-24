/**
 * What register.tsx does on each event, for the hosts without Claude Code's mod API (spec 001 · 03 §6): Codex and
 * Antigravity through cli.ts, OpenCode in process. Same core, same texts; state in a file instead of atoms. No
 * metrics or UI here. register.tsx stays as it is (D-07).
 */
import {
  askDeniedText, strayCopyText, badPhaseText, badStatusText, boundByPromptText, gapsText, unboundWriteText, blockedForUser, boundMessage, commitDir, commitHash, freshCommit, FRESH_COMMIT_FORMAT, isAmend, REPLACED_FORMAT, withoutReplaced, isBackgroundCommit, isCommit, longText,
  pendingText, progressFields, sizeText, stopDecision, tooLong, unboundMessage,
} from './handoff' // fmt: skip
import { codexWindows, hottest, levelOf, warnText, windowKey, wrapText } from './limits'
import { loadState, saveState, type SessionState } from './state'
import {
  activeWorks, bindNamed, boundOf, configOf, currentWork, handoffDir, type Io, logEvent, type Place, placeOf, placeOfProgress, progressOf, strayCopyOf,
  specOf, takenOverBy, unnoted,
} from './store' // fmt: skip
import { type Host, TERMS } from './terms'

export const PROGRESS_PATH = /(?:^|\/)tmp\/handoff\/[^/]+\/PROGRESS\.md$/
/** Codex trims additionalContext to ~2500 tokens and spills the rest to a temp file: the handoff stays within budget. */
export const CODEX_BUDGET = 8000
/** Antigravity's per-invocation reminder: an ephemeral message, so repeating it does not pile up tokens. */
export const REMINDER_MAX = 600

type Ctx = { io: Io; host: Host; session: string; cwd: string; now?: number; transcript?: string }

/** How much of Codex's rollout is read for its last `rate_limits`: a token_count event comes after every response. */
export const ROLLOUT_TAIL = 512 * 1024
type Here = { place: Place; state: SessionState }

async function here(c: Ctx): Promise<Here> {
  const place = await placeOf(c.io, c.cwd)
  return { place, state: await loadState(c.io, place.store, c.session, c.host) }
}

const writeTools = (host: Host): string => TERMS[host].writeTools

/** The handoff message of a session start (or a reinjection), within the host's budget. */
export async function sessionStart(c: Ctx & { source: string }): Promise<string | null> {
  const { place, state } = await here(c)
  if (c.source === 'startup' || state.headAtStart === null) {
    state.headAtStart = (await c.io.git(place.root, ['rev-parse', 'HEAD'])) || null
  }
  if (c.source === 'startup' || c.source === 'clear') state.lastStop = null
  await saveState(c.io, place.store, state, c.now)
  const text = await messageFor(c, place, c.source)
  if (!text) return null
  const compact = c.host === 'codex' && text.length > CODEX_BUDGET
  const out = compact ? await compactMessage(c, place) : text
  await logEvent(c.io, place.store, { event: compact ? 'inject.compact' : 'inject', host: c.host, session: c.session,
    source: c.source, chars: out.length }) // fmt: skip
  return out
}

export async function messageFor(c: Ctx, place: Place, source: string): Promise<string> {
  const config = await configOf(c.io, place.root)
  const work = await currentWork(c.io, place, c.session)
  if (work) return boundMessage(await boundOf(c.io, place, work, source, config), config, writeTools(c.host))
  return c.session
    ? unboundMessage(c.session, handoffDir(place.store), source, await activeWorks(c.io, place), config, writeTools(c.host))
    : ''
}

/** Status lines, next step and where to read the rest: what fits when the whole handoff does not. */
async function compactMessage(c: Ctx, place: Place): Promise<string> {
  const work = (await currentWork(c.io, place, c.session)) ?? ''
  const folder = `${handoffDir(place.store)}/${work}`
  const progress = await progressOf(c.io, place, work)
  const status = progress.split('\n').filter(l => /^(Status|Phase|Done|Current|Remaining|ETA|Next step):/.test(l))
  return [
    `[session-handoff] Trabajo ${work} · handoff en ${folder}/ (resumido: el completo no cabe en el contexto de Codex).`,
    ...status,
    `Lee ahora ${folder}/PROGRESS.md, DECISIONS.md y NOTES.md con tu herramienta de lectura antes de seguir; el disco manda.`,
  ].join('\n')
}

/** The commits of the session that PROGRESS.md does not name yet, after adding `extra`; updates the state. */
async function missingCommits(c: Ctx, h: Here, work: string, extra: string[]): Promise<string[]> {
  const missing = await unnoted(c.io, h.place.root, [...h.state.pendingCommits, ...extra], await progressOf(c.io, h.place, work))
  h.state.pendingCommits = missing
  await saveState(c.io, h.place.store, h.state, c.now)
  return missing
}

/**
 * Codex's usage limits, read from the end of its rollout (`transcript_path`): a warning at warnPercent and, at
 * wrapPercent, the wrap-up text, each once per window. Codex compacts on its own and a hook cannot resume it: the
 * text asks for the Next step and the user resumes. Null on other hosts or without a reading.
 */
async function limitNote(c: Ctx, h: Here): Promise<string | null> {
  if (c.host !== 'codex' || !c.transcript || !c.io.tail) return null
  const top = hottest(codexWindows((await c.io.tail(c.transcript, ROLLOUT_TAIL).catch(() => null)) ?? ''))
  const config = (await configOf(c.io, h.place.root)).usageLimit
  const level = levelOf(top, config)
  if (h.state.limitWrap && (!top || windowKey(top) !== h.state.limitWrap.key || level !== 'wrap')) h.state.limitWrap = null
  if (!top || level === 'ok') return null
  const key = windowKey(top)
  const now = c.now ?? Date.now()
  if (level === 'wrap' && !h.state.limitWrap) {
    const work = await currentWork(c.io, h.place, c.session)
    h.state.limitWrap = { key, progress: work ? await progressOf(c.io, h.place, work) : null, told: false, held: false }
    await logEvent(c.io, h.place.store, { event: 'limit.wrap', host: c.host, session: c.session, key, percent: top.percentUsed })
  }
  const wrap = h.state.limitWrap
  if (wrap && !wrap.told) {
    wrap.told = true
    if (!h.state.limitWarned.includes(key)) h.state.limitWarned = [...h.state.limitWarned, key].slice(-10)
    await saveState(c.io, h.place.store, h.state, c.now)
    await logEvent(c.io, h.place.store, { event: 'limit.told', host: c.host, session: c.session, key })
    return wrapText({ window: top, now, minutes: null, work: await currentWork(c.io, h.place, c.session),
      base: handoffDir(h.place.store), session: c.session, agents: [], advice: null, resumeAt: null, compacts: false }) // fmt: skip
  }
  if (h.state.limitWarned.includes(key)) {
    await saveState(c.io, h.place.store, h.state, c.now)
    return null
  }
  h.state.limitWarned = [...h.state.limitWarned, key].slice(-10)
  await saveState(c.io, h.place.store, h.state, c.now)
  await logEvent(c.io, h.place.store, { event: 'limit.warn', host: c.host, session: c.session, key, percent: top.percentUsed })
  return warnText(top, now)
}

const joined = (...texts: Array<string | null>): string | null => texts.filter(Boolean).join('\n') || null

/** UserPromptSubmit: the hashes still missing, so an interruption does not lose them; in Codex, the usage limit. */
export async function prompt(c: Ctx & { prompt?: string }): Promise<string | null> {
  const h = await here(c)
  const note = await limitNote(c, h)
  const named = await bindNamed(c.io, h.place, c.session, c.prompt ?? '')
  if (named) await logEvent(c.io, h.place.store, { event: 'bind.prompt', host: c.host, session: c.session, work: named })
  const bindText = named && boundByPromptText(named, handoffDir(h.place.store), c.session)
  const work = await currentWork(c.io, h.place, c.session)
  if (!work) return joined(bindText, note)
  return joined(bindText, pendingText(work, await missingCommits(c, h, work, [])), note)
}

export type PostTool = { tool: 'shell'; command: string; output: string } | { tool: 'write'; paths: string[] }

/** After a tool: a commit asks for its hash; a PROGRESS.md written too long or with a bad phase is named now. */
export async function postTool(c: Ctx & { event: PostTool }): Promise<string | null> {
  const h = await here(c)
  const note = await limitNote(c, h)
  return joined(await afterTool(c, h), note)
}

async function afterTool(c: Ctx & { event: PostTool }, h: Here): Promise<string | null> {
  const work = await currentWork(c.io, h.place, c.session)
  if (c.event.tool === 'shell') {
    if (!work || !isCommit(c.event.command)) return null
    const dir = commitDir(c.event.command, c.cwd)
    // In the background, HEAD is still the commit before it.
    const sha = commitHash(c.event.output) ?? (isBackgroundCommit(c.event.command) ? null :
      freshCommit(await c.io.git(dir, ['log', '-1', FRESH_COMMIT_FORMAT]), c.now ?? Date.now()))
    if (isAmend(c.event.command)) h.state.pendingCommits = withoutReplaced(h.state.pendingCommits, await c.io.git(dir, REPLACED_FORMAT))
    const text = pendingText(work, await missingCommits(c, h, work, sha ? [sha] : []))
    if (text) await logEvent(c.io, h.place.store, { event: 'commit.remind', host: c.host, session: c.session, work })
    return text
  }
  const progress = c.event.paths.map(p => p.replace(/\\/g, '/')).find(p => PROGRESS_PATH.test(p))
  if (!progress) return null
  const path = absolute(progress, c.cwd)
  const real = await strayCopyOf(c.io, path, h.place)
  if (real) return strayCopyText(path, real)
  const place = placeOfProgress(path, h.place)
  const name = /(?:^|\/)tmp\/handoff\/([^/]+)\/PROGRESS\.md$/.exec(progress)?.[1] ?? ''
  const max = (await configOf(c.io, place.root)).progressMaxLines
  const linked = place === h.place ? work : await currentWork(c.io, place, c.session)
  const unbound = linked ? null : unboundWriteText(name, handoffDir(place.store), c.session, writeTools(c.host))
  return joined(unbound, progressNotes((await c.io.read(path)) ?? '', max))
}

const absolute = (p: string, cwd: string): string => (/^([A-Za-z]:)?\//.test(p) ? p : `${cwd.replace(/\\/g, '/')}/${p}`)

function progressNotes(text: string, max: number): string | null {
  const long = tooLong(progressFields(text))
  return [long.length ? longText(long) : null, badStatusText(text), gapsText(text), badPhaseText(text), sizeText(text, max)].filter(Boolean).join('\n') || null
}

/** The question tool while a spec runs: denied unless PROGRESS.md carries one of the project's block reasons. */
export async function askQuestion(c: Ctx): Promise<string | null> {
  const { place } = await here(c)
  const work = await currentWork(c.io, place, c.session)
  if (!work) return null
  const config = await configOf(c.io, place.root)
  if (!(await specOf(c.io, place, work, config))) return null
  if (blockedForUser(progressFields(await progressOf(c.io, place, work)), config)) return null
  await logEvent(c.io, place.store, { event: 'ask.deny', host: c.host, session: c.session, work })
  return askDeniedText(config)
}

/** A Stop that repeats within this window (Codex may deliver it twice) gets the same answer as the one before. */
const DUPLICATE_STOP_MS = 2_000

/**
 * The end of the turn: the same order as register.tsx (commit reminders, a newer session that took the work, then
 * stopDecision). A duplicated Stop answers the same. A later Stop of the same `turn` is evaluated again: after a block
 * Codex continues the turn with the same turn_id, and replaying the saved block would never release (external-wait)
 * nor reach the cap. Antigravity has no PostToolUse output, so the session's commits (since headAtStart) and the
 * PROGRESS.md checks are done here.
 */
export async function stop(c: Ctx & { active: boolean; turn: string }): Promise<string | null> {
  const h = await here(c)
  const now = c.now ?? Date.now()
  const duplicate = h.state.lastStopAt !== null && now - h.state.lastStopAt < DUPLICATE_STOP_MS
  if (c.turn && h.state.lastStopTurn === c.turn && duplicate) return h.state.lastStopOutcome
  const answer = await stopAnswer(c, h)
  h.state.lastStopTurn = c.turn || null
  h.state.lastStopOutcome = answer
  h.state.lastStopAt = now
  await saveState(c.io, h.place.store, h.state, c.now)
  return answer
}

/**
 * Codex at the usage limit: the wrap-up text if the model has not read it, one hold while PROGRESS.md (or the missing
 * handoff) is as it was, then release: the Next step waits for the next session.
 */
async function limitStop(c: Ctx, h: Here, work: string | null): Promise<string | null | 'release'> {
  const note = await limitNote(c, h)
  const wrap = h.state.limitWrap
  if (!wrap) return note
  if (note) {
    wrap.held = true
    return note
  }
  const unchanged = work ? (await progressOf(c.io, h.place, work)) === wrap.progress : true
  if (!wrap.held && unchanged) {
    wrap.held = true
    await logEvent(c.io, h.place.store, { event: 'limit.hold', host: c.host, session: c.session, work })
    return work
      ? `[session-handoff] Límite de uso: PROGRESS.md de ${work} no cambió desde el aviso. Deja Done, Current y un ` +
          'Next step que sirva de prompt para retomar en frío, y termina el turno sin empezar otro paso.'
      : `[session-handoff] Límite de uso: crea el handoff de esta sesión (${handoffDir(h.place.store)}/<trabajo>/ y ` +
          `.sessions/${c.session}) con el Next step para retomar, y termina el turno.`
  }
  await logEvent(c.io, h.place.store, { event: 'stop.release', host: c.host, session: c.session, reason: 'usage-limit' })
  return 'release'
}

async function stopAnswer(c: Ctx & { active: boolean }, h: Here): Promise<string | null> {
  const work = await currentWork(c.io, h.place, c.session)
  if (!work) {
    const limit = await limitStop(c, h, null)
    return limit === 'release' ? null : limit
  }
  const progress = await progressOf(c.io, h.place, work)
  let notes: string | null = null
  let landed: string[] = []
  if (c.host === 'antigravity') {
    notes = progressNotes(progress, (await configOf(c.io, h.place.root)).progressMaxLines)
    if (h.state.headAtStart) {
      const log = await c.io.git(h.place.root, ['log', '--first-parent', '--no-merges', '--format=%h', `${h.state.headAtStart}..HEAD`])
      landed = log.split('\n').map(s => s.trim()).filter(Boolean).reverse()
    }
  }
  const reminder = c.active ? null : pendingText(work, await missingCommits(c, h, work, landed))
  if (reminder || notes) {
    await logEvent(c.io, h.place.store, { event: 'stop.commits', host: c.host, session: c.session, work })
    return [notes, reminder].filter(Boolean).join('\n')
  }
  const limit = await limitStop(c, h, work)
  if (limit === 'release') return null
  if (limit) return limit
  const owner = await takenOverBy(c.io, h.place, c.session, work)
  if (owner) {
    await logEvent(c.io, h.place.store, { event: 'stop.release', host: c.host, session: c.session, reason: 'handed-off', owner })
    return null
  }
  const config = await configOf(c.io, h.place.root)
  const now = c.now ?? Date.now()
  const decision = stopDecision(progress, h.state.lastStop, work, config, now)
  if ('release' in decision) {
    h.state.lastStop = decision.waits ? { text: progress, blocks: 0, waits: decision.waits } : null
    await logEvent(c.io, h.place.store, { event: 'stop.release', host: c.host, session: c.session, reason: decision.release })
    return null
  }
  h.state.lastStop = { text: progress, blocks: decision.blocks, waits: decision.waits, at: now }
  const event = decision.waits === 0 ? 'stop.recheck' : 'stop.block'
  await logEvent(c.io, h.place.store, { event, host: c.host, session: c.session, blocks: decision.blocks, work })
  return decision.block
}

/** Antigravity's PreInvocation: a short status reminder on every invocation after the first (covers compaction). */
export async function reminder(c: Ctx & { invocation: number }): Promise<string | null> {
  if (c.invocation <= 0) return null
  const h = await here(c)
  const work = await currentWork(c.io, h.place, c.session)
  if (!work) return null
  const f = progressFields(await progressOf(c.io, h.place, work))
  const pending = pendingText(work, await unnoted(c.io, h.place.root, h.state.pendingCommits, await progressOf(c.io, h.place, work)))
  const text = [`[session-handoff] Trabajo ${work}: Status ${f.status ?? '?'} · Phase ${f.phase ?? '?'} · Next step: ` +
    `${f.next_step ?? '?'} (${handoffDir(h.place.store)}/${work}/PROGRESS.md).`, pending].filter(Boolean).join(' ') // fmt: skip
  return text.slice(0, REMINDER_MAX)
}
