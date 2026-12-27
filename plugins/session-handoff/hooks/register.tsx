import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionMessage } from 'claude-code'

import type { LimitReading, LimitWindow, LimitWrap, Meter, WorkStatus } from '../types'
import { askDeniedText, strayCopyText, badPhaseText, boundByPromptText, badStatusText, gapsText, unboundWriteText, blockedForUser, boundMessage, commitDir, commitHash, duplicateText, isAmend, REPLACED_FORMAT, withoutReplaced, isBackgroundCommit, isCommit, longText,
  pendingText, progressFields, sizeText, type StaleState, staleCheck, staleText, stopDecision, tooLong, unboundMessage } from './handoff' // fmt: skip
import { addReadings, agentsAdvice, hottest, levelOf, limitName, minutesLeft, pace, resetIn, resumeAt, resumeText, span,
  warnText, windowKey, wrapText } from './limits' // fmt: skip
import { addTurn, type Cell, cells, contextTone, emptyMeter, testCounts } from './metrics'
import { bandText, keepsMessage, spinnerWord, STATUS_COLOR } from './status'
import { activeWorks, bindNamed, boundOf, configOf, currentWork, handoffDir, headCommit, type Io, logEvent, type Place, placeOf, placeOfProgress, strayCopyOf, unnoted,
  progressOf, specOf, statusOf, takenOverBy } from './store' // fmt: skip
import { keepTail, slim } from './tail'

// ponytail: chars/4 ≈ tokens; ~20k tokens kept verbatim. Thinking and nested rules ride along unseen.
const TAIL_BUDGET = 80_000
// Newest messages handed back whole, with their thinking; the older ones are rebuilt without it.
const WHOLE = 4
const MARKER =
  '[session-handoff] Conversation compacted without a summary. The session handoff comes separately ' +
  '(SessionStart compact) and wins over what follows; check it against git status and git log. ' +
  'What follows are the newest messages, unsummarized. If the work is not finished, continue now ' +
  'with the next step: budget or token warnings are not a limit.'
const ACK = 'Understood.'
const HANDOFF_PATH = /(?:^|\/)tmp\/handoff\//
const PROGRESS_PATH = /(?:^|\/)tmp\/handoff\/[^/]+\/PROGRESS\.md$/

const status = atom({ plugin: 'session-handoff', key: 'status' } as const, null)
const isHidden = atom({ plugin: 'session-handoff', key: 'isHidden' } as const, false)
const contextPercent = atom({ plugin: 'session-handoff', key: 'contextPercent' } as const, null)
const lastStop = atom({ plugin: 'session-handoff', key: 'lastStop' } as const, null)
// Where the session is bound: its cwd may move to another repo.
const home = atom({ plugin: 'session-handoff', key: 'home' } as const, null as { session: string; store: string } | null)
const pendingCommits = atom({ plugin: 'session-handoff', key: 'pendingCommits' } as const, [] as string[])
// PROGRESS.md standing still while the session works (hooks/handoff.ts staleCheck), and when it was last looked at.
const staleProgress = atom({ plugin: 'session-handoff', key: 'staleProgress' } as const, null as StaleState | null)
const staleLookedAt = atom({ plugin: 'session-handoff', key: 'staleLookedAt' } as const, 0)
// The main session's last edit outside the handoff: it tells a wait from work under a stale external-wait.
const editedAt = atom({ plugin: 'session-handoff', key: 'editedAt' } as const, 0)
// Looking costs a few git calls: once a minute at most.
const STALE_LOOK_MS = 60_000
// A commit launched in a background Bash has not run when PostToolUse fires: where and at which HEAD it started.
const backgroundCommits = atom({ plugin: 'session-handoff', key: 'backgroundCommits' } as const,
  [] as { dir: string; base: string }[]) // fmt: skip
const BACKGROUND_KEPT = 5
const meterState = atom({ plugin: 'session-handoff', key: 'meter' } as const, null)
const isCompact = atom({ plugin: 'session-handoff', key: 'isCompact' } as const, false)
const limitReadings = atom({ plugin: 'session-handoff', key: 'limitReadings' } as const, [] as LimitReading[])
const limitWarned = atom({ plugin: 'session-handoff', key: 'limitWarned' } as const, [] as string[])
const limitWrap = atom({ plugin: 'session-handoff', key: 'limitWrap' } as const, null as LimitWrap | null)

// The resume timer lives in the module: a reload starts it over from limitWrap.resumeAt (session.start).
let resumeTimer: { cancel: () => void } | null = null
// Attempts and wait between them: $.session.compact rejects while the turn that just ended is still closing.
const COMPACT_TRIES = 6
const COMPACT_RETRY_MS = 3_000

// The meter is kept in $.store too, so a resumed session keeps its turns, tokens and tests.
const METER_KEY = 'meter/'
const METERS_KEPT = 20

/** The session's meter: the one in state, else the one stored for it, else a fresh one. */
async function meterOf($: EngineInterface): Promise<Meter> {
  const session = await $.session.id()
  const current = await read($, meterState)
  if (current?.session === session) return current
  const stored = (await $.store.get(METER_KEY + session).catch(() => undefined)) as Meter | undefined
  if (stored?.session === session) return { ...emptyMeter(session, stored.startedAt), ...stored }
  const startedAt = (await $.session.usage().catch(() => null))?.startedAt ?? (await $.clock.now())
  return emptyMeter(session, startedAt)
}

/** Applies `fn` to the session's meter. A broken meter must not break the session. */
async function bump($: EngineInterface, fn: (m: Meter) => Meter): Promise<void> {
  try {
    const base = await meterOf($)
    await update($, meterState, m => fn(m?.session === base.session ? m : base))
  } catch {
    // The rows stay as they were.
  }
}

/** Writes the meter to $.store, keeping the newest sessions only. */
async function saveMeter($: EngineInterface): Promise<void> {
  try {
    const meter = await read($, meterState)
    if (!meter) return
    await $.store.set(METER_KEY + meter.session, meter)
    const keys = (await $.store.keys()).filter(k => k.startsWith(METER_KEY))
    for (const old of keys.slice(0, Math.max(0, keys.length - METERS_KEPT))) await $.store.delete(old)
  } catch {
    // Only a resume would miss it.
  }
}

/** The engine's disk and git as the store's Io. */
/**
 * The user's config path, resolved once through the shell (the mod has no environment of its own): the same rule as
 * Synapse and the CLI. Git Bash on Windows answers /c/Users/...: the engine reads C:/Users/...
 */
let userConfigPath: Promise<string | null> | null = null
const USER_CONFIG_SH = 'printf %s "${AGENT_PLUGINS_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/agent-plugins/config.json}"'

function userConfigOf($: EngineInterface): Promise<string | null> {
  userConfigPath ??= $.process
    .run(['sh', '-c', USER_CONFIG_SH])
    .then(r => (r.exitCode === 0 && r.stdout.trim() ? r.stdout.trim().replace(/^\/([a-zA-Z])\//, '$1:/') : null))
    .catch(() => null)
  return userConfigPath
}

function ioOf($: EngineInterface): Io {
  return {
    userConfig: () => userConfigOf($),
    read: path => $.fs.read(path).then(t => t as string, () => null),
    write: (path, text) => $.fs.write(path, text),
    list: path => $.fs.list(path),
    git: async (cwd, args) => {
      const run = await $.process.run(['git', ...args], { cwd }).catch(() => null)
      return run?.exitCode === 0 ? run.stdout.trim() : ''
    },
  }
}

/**
 * The place of the cwd; when the session has no work there, the one where it is bound. The shell may move to another
 * repo (a scratch clone) or to a worktree already removed, and the handoff must not get lost (away: true).
 */
async function here($: EngineInterface, cwd?: string): Promise<{ io: Io; place: Place; session: string; away: boolean }> {
  const io = ioOf($)
  const place = await placeOf(io, cwd || (await $.session.cwd()))
  const session = await $.session.id()
  const known = await read($, home)
  if (await currentWork(io, place, session)) {
    if (known?.session !== session || known.store !== place.store) await update($, home, () => ({ session, store: place.store }))
    return { io, place, session, away: false }
  }
  if (known?.session !== session || known.store === place.store) return { io, place, session, away: false }
  const bound: Place = { root: known.store, store: known.store, branch: '' }
  const away = (await currentWork(io, bound, session)) !== null
  return { io, place: away ? bound : place, session, away }
}

/** The text SessionStart injects: the bound work's handoff, or how to bind one. */
async function messageFor(io: Io, place: Place, session: string, source: string): Promise<string> {
  const config = await configOf(io, place.root)
  const work = await currentWork(io, place, session)
  if (work) return boundMessage(await boundOf(io, place, work, source, config), config)
  return session ? unboundMessage(session, handoffDir(place.store), source, await activeWorks(io, place), config) : ''
}

/** Rereads the bound work's status lines into the state the band and spinner draw. */
async function refresh($: EngineInterface): Promise<void> {
  try {
    const { io, place, session } = await here($)
    const next: WorkStatus | null = await statusOf(io, place, session)
    await update($, status, () => next)
  } catch {
    // A broken status line must not break the session: the band just stays as it was.
  }
}

/** The bound work and the commits of this session its PROGRESS.md does not name yet (the state is pruned). */
async function pending($: EngineInterface, session: string, add: string[] = [], replaced = '') {
  const { io, place } = await here($)
  const work = await currentWork(io, place, session)
  if (!work) return null
  const landed = await landedCommits($, io)
  const known = withoutReplaced([...(await read($, pendingCommits)), ...(await storedPending($, session))], replaced)
  const missing = await unnoted(io, place.root, [...known, ...landed, ...add], await progressOf(io, place, work))
  await update($, pendingCommits, () => missing)
  await keepPending($, session, missing)
  return { io, place, work, missing }
}

// The hashes still missing are kept in $.store too: /reload-plugins and --resume start the state empty.
const PENDING_KEY = 'pending/'

async function storedPending($: EngineInterface, session: string): Promise<string[]> {
  const stored = await $.store.get(PENDING_KEY + session).catch(() => undefined)
  return Array.isArray(stored) ? stored.filter((h): h is string => typeof h === 'string') : []
}

async function keepPending($: EngineInterface, session: string, hashes: string[]): Promise<void> {
  try {
    if (hashes.length) await $.store.set(PENDING_KEY + session, hashes)
    else if ((await storedPending($, session)).length) await $.store.delete(PENDING_KEY + session)
  } catch {
    // Only a reload would miss them.
  }
}

/**
 * The commits background Bash commits have made since they started. Only the branch's own commits count (first
 * parent, no merges), so a merge of dev brings in nobody else's; a commit that has not landed yet keeps waiting.
 */
async function landedCommits($: EngineInterface, io: Io): Promise<string[]> {
  const watched = await read($, backgroundCommits)
  if (!watched.length) return []
  const landed: string[] = []
  const waiting: typeof watched = []
  for (const w of watched) {
    const own = await io.git(w.dir, ['log', '--first-parent', '--no-merges', '--format=%h', `${w.base}..HEAD`])
    const hashes = own.split('\n').map(h => h.trim()).filter(Boolean).reverse()
    if (hashes.length) landed.push(...hashes)
    else waiting.push(w)
  }
  await update($, backgroundCommits, () => waiting)
  return landed
}

/** The bound work's PROGRESS.md unchanged for STALE_MS while the session works: the nudge to bring it up to date. */
async function staleNote($: EngineInterface, session: string): Promise<string | null> {
  const now = await $.clock.now()
  if (now - (await read($, staleLookedAt)) < STALE_LOOK_MS) return null
  await update($, staleLookedAt, () => now)
  const { io, place } = await here($)
  const work = await currentWork(io, place, session)
  if (!work) return null
  const progress = await progressOf(io, place, work)
  if (!progress) return null
  const prev = await read($, staleProgress)
  const { state, nudge } = staleCheck(prev, progress, now, await read($, editedAt))
  await update($, staleProgress, () => state)
  if (!nudge) return null
  await logEvent(io, place.store, { event: 'progress.stale', session, work })
  return staleText(work, Math.round((now - state.since) / 60_000))
}

/** After a `git commit` in Bash, asks for every hash PROGRESS.md of the bound work still lacks, this one included. */
async function afterCommit<R extends { block?: string }>(
  $: EngineInterface,
  e: { tool_input?: unknown; tool_response?: unknown; session_id: string; cwd?: string; duration_ms?: number },
  result: R,
): Promise<R> {
  const command = (e.tool_input as { command?: unknown } | undefined)?.command
  const response = e.tool_response as { stdout?: unknown; stderr?: unknown; backgroundTaskId?: unknown } | undefined
  const stdout = response?.stdout
  if (typeof command === 'string') await recordTests($, command, [stdout, response?.stderr])
  if (result.block || typeof command !== 'string' || !isCommit(command)) return result
  const cwd = e.cwd || (await $.session.cwd())
  // A commit made from another repo's cwd is not this work's.
  if ((await here($, cwd)).away) return result
  // backgroundTaskId: launched there, or moved there when it outlived its timeout (a slow pre-commit hook, 2026-12-26).
  if ((e.tool_input as { run_in_background?: unknown }).run_in_background === true || response?.backgroundTaskId ||
    isBackgroundCommit(command)) {
    // `git log -1` now would name the HEAD before the commit: the next hook reads what it made.
    const dir = commitDir(command, cwd)
    const base = await ioOf($).git(dir, ['rev-parse', 'HEAD'])
    if (base) await update($, backgroundCommits, w => [...w, { dir, base }].slice(-BACKGROUND_KEPT))
    return result
  }
  const now = await $.clock.now().catch(() => Date.now())
  // The commit is as old as the command: what ran after it (23 min of tests, 2026-12-27) must not make it stale.
  const started = now - (e.duration_ms ?? 0)
  const dir = commitDir(command, cwd)
  const sha = commitHash(typeof stdout === 'string' ? stdout : '') ??
    (await headCommit(ioOf($), dir, started))
  const replaced = isAmend(command) ? await ioOf($).git(dir, REPLACED_FORMAT) : ''
  const state = await pending($, e.session_id, sha ? [sha] : [], replaced)
  const text = state && pendingText(state.work, state.missing)
  if (!state || !text) return result
  await logEvent(state.io, state.place.store, { event: 'commit.remind', session: e.session_id, work: state.work })
  return { ...result, block: text }
}

/** A test command's counts become the meter's last run, and the edits since it start over. */
async function recordTests($: EngineInterface, command: string, outputs: unknown[]): Promise<void> {
  const counts = testCounts(command, outputs.filter(o => typeof o === 'string').join('\n'))
  if (!counts) return
  // A meter that fails must not cost the commit reminder its hook.
  const at = await $.clock.now().catch(() => 0)
  await bump($, m => ({ ...m, tests: { ...counts, at }, editsSinceTests: 0 }))
}

/** The rate-limit windows as plain data the meter keeps. */
const limitsOf = (windows: readonly { kind: string; percentUsed: number; resetsAt?: string }[]) =>
  windows.map(({ kind, percentUsed, resetsAt }) => (resetsAt ? { kind, percentUsed, resetsAt } : { kind, percentUsed }))

/** A status line written too long is named right away, not at the next reinjection; a commit asks for its hash. */
async function afterTool<R extends { block?: string }>(
  $: EngineInterface,
  e: { tool_name: string; tool_input?: unknown; tool_response?: unknown; session_id: string; cwd?: string; agent_id?: string; duration_ms?: number },
  result: R,
): Promise<R> {
  if (e.tool_name === 'Bash') return afterCommit($, e, result)
  const input = e.tool_input as { file_path?: unknown } | undefined
  const path = typeof input?.file_path === 'string' ? input.file_path.replace(/\\/g, '/') : ''
  const isEdit = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(e.tool_name)
  if (isEdit && path && !HANDOFF_PATH.test(path)) {
    await bump($, m => ({ ...m, editsSinceTests: m.editsSinceTests + 1 }))
    if (e.agent_id === undefined) {
      const now = await $.clock.now()
      await update($, editedAt, () => now)
    }
  }
  if (!['Write', 'Edit'].includes(e.tool_name) || !PROGRESS_PATH.test(path)) return result
  await refresh($)
  await pending($, e.session_id)
  const text = await $.fs.read(path).then(t => t as string, () => '')
  const long = tooLong(progressFields(text))
  const { io, place: cwdPlace } = await here($)
  const real = await strayCopyOf(io, path, cwdPlace)
  if (real) return { ...result, block: strayCopyText(path, real) }
  const place = placeOfProgress(path, cwdPlace)
  const size = sizeText(text, (await configOf(io, place.root)).progressMaxLines)
  const work = /(?:^|\/)tmp\/handoff\/([^/]+)\/PROGRESS\.md$/.exec(path)?.[1] ?? ''
  const unbound = (await currentWork(io, place, e.session_id)) ? null : unboundWriteText(work, handoffDir(place.store), e.session_id, 'Write')
  const notes = [unbound, long.length ? longText(long) : null, badStatusText(text), gapsText(text), badPhaseText(text), duplicateText(text), size]
    .filter(Boolean).join('\n') // fmt: skip
  return notes ? { ...result, block: notes } : result
}

const built = (role: SessionMessage['role'], text: string): SessionMessage => ({ role, text, toolUses: [] })

/**
 * Each rate-limit reading: the pace is kept, a window at warnPercent is warned once, one at wrapPercent starts the
 * wrap-up (hooks/limits.ts), and a wrapped window that is no longer at the limit (it reset) ends it.
 */
async function watchLimits($: EngineInterface, windows: readonly LimitWindow[]): Promise<void> {
  if (!windows.length) return
  try {
    const now = await $.clock.now()
    const history = addReadings(await read($, limitReadings), windows, now)
    await update($, limitReadings, () => history)
    const { io, place, session } = await here($)
    const c = (await configOf(io, place.root)).usageLimit
    const wrap = await read($, limitWrap)
    if (wrap && !windows.some(w => windowKey(w) === wrap.key && levelOf(w, c) === 'wrap')) {
      await update($, limitWrap, () => null)
      await logEvent(io, place.store, { event: 'limit.clear', session, key: wrap.key })
    }
    const top = hottest(windows)
    const level = levelOf(top, c)
    if (!top || level === 'ok') return
    const key = windowKey(top)
    if (!(await read($, limitWarned)).includes(key)) {
      await update($, limitWarned, keys => [...keys, key].slice(-10))
      $.ui.toast(warnText(top, now).replace('[session-handoff] ', `${$.plugin.name}: `))
      await logEvent(io, place.store, { event: 'limit.warn', session, key, percent: top.percentUsed })
    }
    if (level !== 'wrap' || (await read($, limitWrap))?.key === key) return
    const work = await currentWork(io, place, session)
    const progress = work ? await progressOf(io, place, work) : null
    await update($, limitWrap, () => ({ key, window: top, at: now, work, progress, told: false, stopHeld: false,
      compacted: false, resumeAt: null })) // fmt: skip
    await logEvent(io, place.store, { event: 'limit.wrap', session, key, percent: top.percentUsed, work })
  } catch {
    // A reading that fails must not break the session: the next one tries again.
  }
}

/** The wrap-up text, the first time it is asked for in this wrap; null afterwards or without a wrap. */
async function wrapNote($: EngineInterface): Promise<string | null> {
  const wrap = await read($, limitWrap)
  if (!wrap || wrap.told) return null
  const { io, place, session } = await here($)
  const c = (await configOf(io, place.root)).usageLimit
  const now = await $.clock.now()
  const window = wrap.window
  const minutes = minutesLeft(window, pace(await read($, limitReadings), window, now))
  const agents = (await $.agent.list().catch(() => []))
    .filter(a => a.kind === 'local_agent' && a.taskStatus === 'running')
    .map(a => ({ id: a.id, description: a.description }))
  const advice = agentsAdvice(minutes, agents, c)
  const work = await currentWork(io, place, session)
  await update($, limitWrap, w => (w ? { ...w, told: true, work: work ?? w.work } : w))
  await logEvent(io, place.store, { event: 'limit.told', session, key: wrap.key, agents: agents.length, advice,
    minutes: minutes === null ? null : Math.round(minutes) }) // fmt: skip
  return wrapText({ window, now, minutes, work, base: handoffDir(place.store), session, agents, advice,
    resumeAt: resumeAt(window, now, c), compacts: true }) // fmt: skip
}

/**
 * The Stop of a wrapped session: the wrap-up text if the model has not read it, one hold while PROGRESS.md (or the
 * missing handoff) is as it was when the wrap began, then release: the turn ends and the session compacts.
 */
async function wrapStop($: EngineInterface, e: { session_id: string; cwd?: string }): Promise<string | null | 'release'> {
  const wrap = await read($, limitWrap)
  if (!wrap) return null
  const note = await wrapNote($)
  const { io, place } = await here($, e.cwd)
  if (note) {
    await update($, limitWrap, w => (w ? { ...w, stopHeld: true } : w))
    return note
  }
  const work = await currentWork(io, place, e.session_id)
  const unchanged = work ? (await progressOf(io, place, work)) === wrap.progress && wrap.work === work : true
  if (!wrap.stopHeld && unchanged) {
    await update($, limitWrap, w => (w ? { ...w, stopHeld: true } : w))
    await logEvent(io, place.store, { event: 'limit.hold', session: e.session_id, work })
    return work
      ? `[session-handoff] Límite de uso: PROGRESS.md de ${work} no cambió desde el aviso. Deja Done, Current y un ` +
          'Next step que sirva de prompt para retomar en frío, y termina el turno sin empezar otro paso.'
      : `[session-handoff] Límite de uso: crea el handoff de esta sesión (${handoffDir(place.store)}/<trabajo>/ y ` +
          `.sessions/${e.session_id}) con el Next step para retomar, y termina el turno.`
  }
  await logEvent(io, place.store, { event: 'stop.release', session: e.session_id, reason: 'usage-limit' })
  return 'release'
}

/** After the wrapped turn: compaction from the handoff (no model call), then the resume. */
async function compactForLimit($: EngineInterface): Promise<void> {
  const { io, place, session } = await here($)
  const work = await currentWork(io, place, session)
  if (!work) {
    $.ui.toast(`${$.plugin.name}: límite de uso sin handoff vinculado; la sesión no se compacta`)
    await logEvent(io, place.store, { event: 'limit.compact', session, result: 'no-handoff' })
    return
  }
  for (let attempt = 1; attempt <= COMPACT_TRIES; attempt++) {
    const done = await $.session.compact().then(r => r, () => null)
    if (done) {
      const skipped = 'skip' in done && done.skip !== undefined
      await logEvent(io, place.store, { event: 'limit.compact', session, work, attempt, result: skipped ? 'skip' : 'ok' })
      if (skipped) return
      await update($, limitWrap, w => (w ? { ...w, compacted: true, work } : w))
      await armResume($)
      return
    }
    await $.clock.sleep(COMPACT_RETRY_MS)
  }
  await logEvent(io, place.store, { event: 'limit.compact', session, work, result: 'busy' })
}

/** A reset close enough resumes on its own a minute after it; a far one leaves the prompt in the prompt box. */
async function armResume($: EngineInterface): Promise<void> {
  const wrap = await read($, limitWrap)
  if (!wrap) return
  const { io, place, session } = await here($)
  const c = (await configOf(io, place.root)).usageLimit
  const now = await $.clock.now()
  const at = resumeAt(wrap.window, now, c)
  const text = resumeText(wrap.work)
  resumeTimer?.cancel()
  resumeTimer = null
  await update($, limitWrap, w => (w ? { ...w, resumeAt: at } : w))
  const reset = resetIn(wrap.window, now)
  const when = reset === null ? '' : ` en ${span(reset)}`
  if (at === null) {
    await $.prompt.fill({ text }).catch(() => undefined)
    $.ui.toast(`${$.plugin.name}: límite ${limitName(wrap.window.kind)}: se reinicia${when}; el prompt para retomar quedó en la caja`)
    await logEvent(io, place.store, { event: 'limit.prompt', session, key: wrap.key })
    return
  }
  resumeTimer = $.clock.after(Math.max(1_000, at - now), () => void resume($, text))
  $.ui.toast(`${$.plugin.name}: sesión compactada; retoma sola${when}, tras el reinicio del límite`)
  await logEvent(io, place.store, { event: 'limit.resume.armed', session, key: wrap.key, at })
}

async function resume($: EngineInterface, text: string): Promise<void> {
  resumeTimer = null
  const wrap = await read($, limitWrap)
  if (wrap && wrap.resumeAt === null) return
  await update($, limitWrap, () => null)
  const { io, place, session } = await here($).catch(() => ({ io: null, place: null, session: '' }))
  if (io && place) await logEvent(io, place.store, { event: 'limit.resume', session })
  await $.prompt.submit({ text }).catch(() => undefined)
}

/**
 * The session handoff on disk (tmp/handoff/<work>/): injected at every session start, resume and compaction;
 * the turn may not end while the work has a next step; compaction keeps the newest messages instead of a model
 * summary; and the work's status shows in the spinner and in a band above the prompt.
 */
export const register: Register = on => {
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    // A subagent that compacts is not the bound session: the main handoff only misleads it (2026-12-16).
    if ((e as { agent_id?: string }).agent_id !== undefined) return result
    const { io, place } = await here($, e.cwd)
    const text = await messageFor(io, place, e.session_id, e.source)
    await refresh($)
    if (!text) return result
    await logEvent(io, place.store, { event: 'inject', session: e.session_id, source: e.source, chars: text.length })
    return { ...result, additionalContext: [...(result.additionalContext ?? []), text] }
  })

  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    if (result.block) return result
    const { io, place } = await here($, e.cwd)
    const work = await currentWork(io, place, e.session_id)
    if (!work) {
      // At the usage limit an unbound session is asked for a handoff once: without one it cannot compact.
      const limit = await wrapStop($, e)
      return typeof limit === 'string' && limit !== 'release' ? { ...result, block: limit } : result
    }
    const unnoted = e.stop_hook_active ? null : await pending($, e.session_id)
    const reminder = unnoted && pendingText(unnoted.work, unnoted.missing)
    if (reminder) {
      await bump($, m => ({ ...m, stopBlocks: m.stopBlocks + 1 }))
      await logEvent(io, place.store, { event: 'stop.commits', session: e.session_id, work })
      return { ...result, block: reminder }
    }
    // At the usage limit the turn ends once PROGRESS.md is left for the next session: the Next step waits.
    const limit = await wrapStop($, e)
    if (limit === 'release') return result
    if (limit) {
      await bump($, m => ({ ...m, stopBlocks: m.stopBlocks + 1 }))
      return { ...result, block: limit }
    }
    const owner = await takenOverBy(io, place, e.session_id, work)
    if (owner) {
      await logEvent(io, place.store, { event: 'stop.release', session: e.session_id, reason: 'handed-off', owner })
      return result
    }
    const config = await configOf(io, place.root)
    const progress = await progressOf(io, place, work)
    const now = Date.now()
    const decision = stopDecision(progress, await read($, lastStop), work, config, now)
    if ('release' in decision) {
      await update($, lastStop, () => (decision.waits ? { text: progress, blocks: 0, waits: decision.waits } : null))
      if (decision.release === 'cap') await bump($, m => ({ ...m, stopCaps: m.stopCaps + 1 }))
      await logEvent(io, place.store, { event: 'stop.release', session: e.session_id, reason: decision.release })
      return result
    }
    await update($, lastStop, () => ({ text: progress, blocks: decision.blocks, waits: decision.waits, at: now }))
    await bump($, m => ({ ...m, stopBlocks: m.stopBlocks + 1 }))
    const event = decision.waits === 0 ? 'stop.recheck' : 'stop.block'
    await logEvent(io, place.store, { event, session: e.session_id, blocks: decision.blocks, work })
    return { ...result, block: decision.block }
  })

  // While a spec runs, the user is asked only for one of the project's block reasons.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const { io, place, session } = await here($)
    const work = await currentWork(io, place, session)
    if (!work) return next(e)
    const config = await configOf(io, place.root)
    if (!(await specOf(io, place, work, config))) return next(e)
    if (blockedForUser(progressFields(await progressOf(io, place, work)), config)) return next(e)
    await logEvent(io, place.store, { event: 'ask.deny', session, work })
    return { deny: askDeniedText(config) }
  })

  // A status line too long or a commit's hash (afterTool), and at the usage limit the wrap-up.
  on('classic.PostToolUse', async ($, e, next) => {
    const out = await afterTool($, e, await next(e))
    // The wrap-up reaches the model at its next tool, not only at the end of a long turn.
    const note = e.agent_id === undefined ? await wrapNote($).catch(() => null) : null
    const stale = e.agent_id === undefined && !out.block && !note ? await staleNote($, e.session_id).catch(() => null) : null
    const notes = [out.block, note, stale].filter(Boolean).join('\n')
    return notes ? { ...out, block: notes } : out
  })

  on('session.compact', async ($, e, next) => {
    if (e.trigger === 'precompute') return { skip: `${$.plugin.name}: compacts on demand from the handoff` }
    if (e.agentId === undefined) await bump($, m => ({ ...m, compactions: m.compactions + 1 }))
    const { io, place, session } = await here($)
    const base = { trigger: e.trigger, total: e.messages.length, session }
    const fallback = async (reason: string) => {
      await logEvent(io, place.store, { event: 'compact.fallback', reason, ...base })
      return next(e)
    }
    if (e.agentId !== undefined) return fallback('subagent')
    if (!(await currentWork(io, place, session))) return fallback('no-handoff')
    const tail = keepTail(e.messages, TAIL_BUDGET, WHOLE)
    if (!tail) return fallback('tail-too-big')
    const kept = slim(tail, WHOLE)
    const whole = kept.filter(m => m.handle !== undefined).length
    await logEvent(io, place.store, { event: 'compact.kept', kept: kept.length, whole, ...base })
    $.ui.toast(`${$.plugin.name}: ${kept.length} of ${e.messages.length} messages kept (${whole} whole), no summary`)
    // Roles must alternate: an assistant-led tail follows the marker directly.
    const ack = kept[0]?.role === 'assistant' ? [] : [built('assistant', ACK)]
    return { messages: [built('user', MARKER), ...ack, ...kept] }
  })

  // An interruption (the user, a cron) must not make a commit's hash slip from PROGRESS.md.
  on('classic.UserPromptSubmit', async ($, e, next) => {
    const result = await next(e)
    // A prompt that names a work's folder binds the session to it: without the link the plugin is blind (2026-12-14).
    const { io, place } = await here($)
    const named = await bindNamed(io, place, e.session_id, e.prompt ?? '').catch(() => null)
    if (named) await logEvent(io, place.store, { event: 'bind.prompt', session: e.session_id, work: named })
    const bindText = named && boundByPromptText(named, handoffDir(place.store), e.session_id)
    const state = await pending($, e.session_id)
    const text = state && pendingText(state.work, state.missing)
    const note = await wrapNote($).catch(() => null)
    const added = [bindText, text, note].filter((t): t is string => Boolean(t))
    return added.length ? { ...result, additionalContext: [...(result.additionalContext ?? []), ...added] } : result
  })

  on('session.start', async ($, e, next) => {
    await refresh($)
    const usage = await $.session.usage().catch(() => null)
    await bump($, m => ({ ...m, costUsd: usage?.cost?.usd ?? m.costUsd, limits: usage ? limitsOf(usage.rateLimits) : m.limits }))
    if (usage) await watchLimits($, limitsOf(usage.rateLimits))
    // A reload loses the resume timer: it starts again from the wrap kept in the state.
    const wrap = await read($, limitWrap).catch(() => null)
    if (wrap?.compacted && wrap.resumeAt !== null && !resumeTimer) await armResume($).catch(() => undefined)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      // Any turn of the main loop (the user, the engine's own resume, a notification) replaces the plugin's resume.
      resumeTimer?.cancel()
      resumeTimer = null
      const usd = (await $.session.usage().catch(() => null))?.cost?.usd ?? null
      await bump($, m => ({ ...m, costAtTurnStart: usd ?? m.costUsd }))
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    await refresh($)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const main = e.agentId === undefined
    const usd = main ? ((await $.session.usage().catch(() => null))?.cost?.usd ?? null) : null
    await bump($, m => {
      const added = addTurn(m, e.usage, e.durationMs, main)
      if (!main || usd === null) return added
      const start = m.costAtTurnStart
      return { ...added, costUsd: usd, lastTurnUsd: start === null ? null : usd - start, costAtTurnStart: null }
    })
    if (main) await saveMeter($)
    await refresh($)
    const wrap = main ? await read($, limitWrap).catch(() => null) : null
    // The wrapped turn ended: compact once it has closed, or (already compacted) arm the resume again.
    if (wrap && !wrap.compacted) $.clock.after(2_000, () => void compactForLimit($).catch(() => undefined))
    else if (wrap?.compacted) await armResume($).catch(() => undefined)
    return next(e)
  })

  // The engine measures after each response; the band redraws only when the whole percent moves.
  on('session.measure', async ($, e, next) => {
    const percent = e.context.percent ?? null
    if ((await read($, contextPercent)) !== percent) await update($, contextPercent, () => percent)
    if (e.changed.includes('cost') || e.changed.includes('rateLimits')) {
      const cost = e.cost
      await bump($, m => ({ ...m, costUsd: cost?.usd ?? m.costUsd, hasUnknownPrice: cost?.hasUnknownPrice ?? m.hasUnknownPrice,
        limits: limitsOf(e.rateLimits) })) // fmt: skip
      if (e.changed.includes('rateLimits')) await watchLimits($, limitsOf(e.rateLimits))
    }
    return next(e)
  })

  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    const current = await read($, status)
    const word = current && !keepsMessage(e.props.message) ? spinnerWord(current) : null
    return next(word ? ({ ...e, props: { ...e.props, word, message: null } } as typeof e) : e)
  })

  // Above the prompt: the metrics row between rules, then the work's status line with its buttons.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isHidden))) return next(e)
    const current = await read($, status)
    const percent = await read($, contextPercent)
    const meter = await read($, meterState)
    const head = bandText(current, null)
    const hasMeter = meter !== null && (meter.turns > 0 || meter.costUsd !== null)
    if (head === null && percent === null && !hasMeter) return next(e)
    const compact = await read($, isCompact)
    const { Box, Button, Text } = $.ui.resolve(e)
    const columns = Math.max(20, e.props.bodyColumns)
    const work = { isBound: current !== null, pending: (await read($, pendingCommits)).length }
    const row: Cell[] = meter && hasMeter && !compact ? cells(meter, await $.clock.now(), work) : []
    // Every column as wide as the widest, so the row lines up and wraps whole columns on a narrow terminal.
    const widest = Math.max(0, ...row.map(c => Math.max(c.label.length, c.value.length, c.sub.length)))
    const width = Math.min(columns, widest + 3)
    const rule = '─'.repeat(Math.min(columns, 240))
    const tone = contextTone(percent)
    const metrics = row.length > 0 && (
      <Box key="metrics" flexDirection="column">
        <Text dimColor wrap="truncate-end">{rule}</Text>
        <Box flexDirection="row" flexWrap="wrap">
          {row.map(cell => (
            <Box key={cell.key} flexDirection="column" width={width}>
              <Text dimColor wrap="truncate-end">{cell.label}</Text>
              <Text bold wrap="truncate-end" color={cell.tone ?? 'text'}>{cell.value}</Text>
              {cell.subTone ? (
                <Text wrap="truncate-end" color={cell.subTone}>{cell.sub}</Text>
              ) : (
                <Text dimColor wrap="truncate-end">{cell.sub}</Text>
              )}
            </Box>
          ))}
        </Box>
        <Text dimColor wrap="truncate-end">{rule}</Text>
      </Box>
    )
    return (
      <Box flexDirection="column">
        {metrics}
        <Box flexDirection="row">
          <Text bold wrap="truncate-end" color={STATUS_COLOR[current?.status ?? ''] ?? 'text'}>
            ● {head ?? ''}
          </Text>
          {percent !== null &&
            (tone ? (
              <Text bold wrap="truncate-end" color={tone}>{head ? ' · ' : ''}ctx {percent}%</Text>
            ) : (
              <Text dimColor wrap="truncate-end">{head ? ' · ' : ''}ctx {percent}%</Text>
            ))}
          <Text> </Text>
          {hasMeter && (
            <Button key="compact" label={compact ? 'More' : 'Less'} onPress={() => update($, isCompact, v => !v)} />
          )}
          {hasMeter && <Text> </Text>}
          <Button key="hide" label="Hide" onPress={() => update($, isHidden, () => true)} />
        </Box>
      </Box>
    )
  })
}
