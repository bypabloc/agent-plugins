/**
 * The handoff on disk: which work a session is bound to, its files, its spec and the main checkout that holds
 * tmp/handoff/ (shared by every worktree). Everything outside goes through `Io`, so tests use an in-memory disk.
 */

import type { WorkStatus } from '../types'
import { type Bound, type Config, configLayer, FILES, FRESH_COMMIT_FORMAT, freshCommit, mergeConfig, parseConfig, progressFields, VERSION } from './handoff'

/** What the store needs from the engine: `$.fs` and `$.process` in a session, a map in a test. */
export type Io = {
  read: (path: string) => Promise<string | null>
  write: (path: string, text: string) => Promise<void>
  list: (path: string) => Promise<Array<{ name: string; kind: string; mtimeMs?: number }>>
  git: (cwd: string, args: string[]) => Promise<string>
  /** The user's config file of the monorepo plugins (~/.config/agent-plugins/config.json); absent where unknown. */
  userConfig?: () => Promise<string | null>
  /** The last `bytes` of a file (Codex's rollout grows to hundreds of MB); absent where the host has no such read. */
  tail?: (path: string, bytes: number) => Promise<string | null>
}

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SPEC_NUMBER = /(?:^|\/)(\d{2,3}(?:\.\d+)?)-/

/** Where one checkout stands: its root, the main checkout (store of tmp/handoff/) and its branch. */
export type Place = { root: string; store: string; branch: string }

const clean = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')

/** The session's checkout, the main one (parent of the common `.git`, also from a worktree) and the branch. */
export async function placeOf(io: Io, cwd: string): Promise<Place> {
  const root = clean((await io.git(cwd, ['rev-parse', '--show-toplevel'])) || cwd)
  const common = clean(await io.git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
  const store = common.endsWith('/.git') ? common.slice(0, -'/.git'.length) : root
  return { root, store, branch: await io.git(root, ['branch', '--show-current']) }
}

export const handoffDir = (store: string): string => `${store}/tmp/handoff`

/**
 * The checkout a written PROGRESS.md belongs to: the agent may write the handoff of a project other than its cwd's,
 * and the link that counts is the one in that project's tmp/handoff/.sessions/.
 */
export const placeOfProgress = (path: string, place: Place): Place => {
  const store = /^(.*)\/tmp\/handoff\/[^/]+\/PROGRESS\.md$/.exec(path)?.[1]
  return store === undefined || store === place.store ? place : { root: store, store, branch: '' }
}

/**
 * The real PROGRESS.md for one written under a worktree's own tmp/handoff/ (a copy the plugin never reads), or null.
 * Seen 2026-12-20: an agent wrote the copy and the unbound warning asked it to bind inside the worktree.
 */
export async function strayCopyOf(io: Io, path: string, place: Place): Promise<string | null> {
  const m = /^(.*)\/tmp\/handoff\/([^/]+)\/PROGRESS\.md$/.exec(path)
  if (!m || m[1] === place.store) return null
  const owner = await placeOf(io, m[1]!)
  return owner.store === m[1] ? null : `${handoffDir(owner.store)}/${m[2]}/PROGRESS.md`
}

/** The config files of the monorepo plugins in the project: the versioned one and the local, unversioned one. */
export const PROJECT_CONFIG_FILE = '.agent-plugins.json'
export const LOCAL_CONFIG_FILE = '.agent-plugins.local.json'
const SECTION = 'session-handoff'

/** The user's config file, as Synapse finds it (common.user_config_path); hosts pass their environment and home. */
export function userConfigFrom(env: Record<string, string | undefined>, home: string): string {
  if (env.AGENT_PLUGINS_CONFIG) return env.AGENT_PLUGINS_CONFIG
  const base = (env.XDG_CONFIG_HOME || `${home.replace(/[\\/]+$/, '')}/.config`).replace(/[\\/]+$/, '')
  return `${base}/agent-plugins/config.json`
}

/**
 * The config, in layers from low to high: the user's file, the project's legacy `.claude/session-handoff.json`, the
 * project's `.agent-plugins.json` and its `.agent-plugins.local.json` (each one's "session-handoff" section). The
 * plugin's code knows no project: what is proper to each one lives in these files (decision of 2026-12-06).
 */
export async function configOf(io: Io, root: string): Promise<Config> {
  const user = io.userConfig ? await io.userConfig().catch(() => null) : null
  const layers = [
    user ? configLayer(await io.read(user), SECTION) : null,
    configLayer(await io.read(`${root}/.claude/session-handoff.json`)),
    configLayer(await io.read(`${root}/${PROJECT_CONFIG_FILE}`), SECTION),
    configLayer(await io.read(`${root}/${LOCAL_CONFIG_FILE}`), SECTION),
  ]
  const merged = layers.reduce<unknown>((low, layer) => (layer ? mergeConfig(low, layer) : low), {})
  return parseConfig(JSON.stringify(merged))
}

const dirs = async (io: Io, path: string): Promise<string[]> =>
  (await io.list(path).catch(() => [])).filter(e => e.kind === 'dir').map(e => e.name).sort()

/** The session's work: its link in .sessions/, or else the folder whose number matches the branch's. */
export async function currentWork(io: Io, place: Place, session: string): Promise<string | null> {
  const base = handoffDir(place.store)
  const works = await dirs(io, base)
  if (SAFE.test(session)) {
    const linked = (await io.read(`${base}/.sessions/${session}`))?.trim()
    if (linked && SAFE.test(linked) && works.includes(linked)) return linked
  }
  const number = SPEC_NUMBER.exec(place.branch)?.[1]
  return (number && works.find(w => w.startsWith(`${number}-`))) || null
}

/**
 * Binds an unbound session to the one open work its prompt names by folder (`tmp/handoff/<work>/`), and returns it.
 * Null when the session already has a work, or the prompt names none, several, or a work whose Status is done.
 */
export async function bindNamed(io: Io, place: Place, session: string, prompt: string): Promise<string | null> {
  if (!SAFE.test(session) || (await currentWork(io, place, session))) return null
  const base = handoffDir(place.store)
  const works = await dirs(io, base)
  // A peer session's message or a subagent's report is not the user naming a work: it would bind a watcher and take
  // the work over.
  const own = prompt.replace(/<(cross-session-message|task-notification)\b[\s\S]*?<\/\1>/g, '')
  const named = [...new Set([...own.matchAll(/tmp\/handoff\/([A-Za-z0-9][A-Za-z0-9._-]*)\//g)].map(m => m[1]!))]
    .filter(w => works.includes(w)) // fmt: skip
  if (named.length !== 1) return null
  const work = named[0]!
  if (/^[\s>*-]*\**Status\**\s*:\**\s*done\b/im.test(await progressOf(io, place, work))) return null
  await io.write(`${base}/.sessions/${session}`, `${work}\n`)
  return work
}

/**
 * The session that bound itself to the same work after this one, or null. The newest link owns the work: the
 * older session is not pushed to go on, or two agents edit the same tree.
 */
export async function takenOverBy(io: Io, place: Place, session: string, work: string): Promise<string | null> {
  const dir = `${handoffDir(place.store)}/.sessions`
  const links = await io.list(dir).catch(() => [])
  const mine = links.find(l => l.name === session)?.mtimeMs
  if (mine === undefined) return null
  for (const link of links) {
    if (link.name === session || link.kind !== 'file' || (link.mtimeMs ?? 0) <= mine) continue
    if ((await io.read(`${dir}/${link.name}`))?.trim() === work) return link.name
  }
  return null
}

/** The spec folder whose number matches the work's or the branch's, relative to the root. */
export async function specOf(io: Io, place: Place, work: string, config: Config): Promise<string | null> {
  const number = SPEC_NUMBER.exec(work)?.[1] ?? SPEC_NUMBER.exec(place.branch)?.[1]
  if (!number) return null
  const specs = `${place.root}/${config.specsDir}`
  for (const name of await dirs(io, specs)) {
    if (name.startsWith(`${number}-`)) return `${config.specsDir}/${name}`
    for (const inner of await dirs(io, `${specs}/${name}`))
      if (inner.startsWith(`${number}-`)) return `${config.specsDir}/${name}/${inner}`
  }
  return null
}

export const progressOf = async (io: Io, place: Place, work: string): Promise<string> =>
  (await io.read(`${handoffDir(place.store)}/${work}/PROGRESS.md`)) ?? ''

/** What the message builder needs about a bound work. */
export async function boundOf(io: Io, place: Place, work: string, source: string, config: Config): Promise<Bound> {
  const folder = `${handoffDir(place.store)}/${work}`
  const files: Bound['files'] = {}
  for (const name of FILES) {
    const text = await io.read(`${folder}/${name}`)
    if (text !== null) files[name] = text
  }
  return { work, folder, branch: place.branch, source, spec: await specOf(io, place, work, config), files }
}

/** Works with a folder in tmp/handoff/ and the next step of each. */
export async function activeWorks(io: Io, place: Place): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = []
  for (const name of await dirs(io, handoffDir(place.store))) {
    if (name.startsWith('.')) continue
    out.push([name, (progressFields(await progressOf(io, place, name)).next_step ?? '').slice(0, 160)])
  }
  return out
}

/** The band's state: the bound work's status lines, or null. */
export async function statusOf(io: Io, place: Place, session: string): Promise<WorkStatus | null> {
  const work = await currentWork(io, place, session)
  return work ? { work, ...progressFields(await progressOf(io, place, work)) } : null
}

/** Rereads of a log that looks cut: another session is writing it, and the host's write is not atomic. */
const LOG_REREADS = 5

/** Appends one event to tmp/handoff/.log/events.jsonl; never throws (the log is evidence, not a gate). */
export async function logEvent(io: Io, store: string, event: Record<string, unknown>): Promise<void> {
  // ponytail: rewrites the whole file; keeps the newest ~512 KB. A real append if the log ever matters more.
  try {
    const path = `${handoffDir(store)}/.log/events.jsonl`
    let before = await io.read(path)
    // Rewriting a partial read lost two days of events (2026-12-26): a whole log ends in a newline.
    for (let i = 0; i < LOG_REREADS && before !== null && !before.endsWith('\n'); i++) before = await io.read(path)
    before = before && !before.endsWith('\n') ? `${before}\n` : (before ?? '')
    const line = `${JSON.stringify({ ts: new Date().toISOString().slice(0, 19) + 'Z', v: VERSION, ...event })}\n`
    const kept = before.length > 512_000 ? before.slice(before.indexOf('\n', before.length - 256_000) + 1) : before
    await io.write(path, kept + line)
  } catch {
    // a disk error must not break a hook
  }
}

/** What last moved HEAD, when it was not a commit: the HEAD it left is not the one that just ran (2026-12-26). */
const BROUGHT_HEAD = /^(?:merge|pull|checkout|reset|clone)\b/

/** The hash of HEAD when the `git commit` that just ran in `dir` made it, else null (freshCommit, and the reflog). */
export async function headCommit(io: Io, dir: string, nowMs: number): Promise<string | null> {
  const sha = freshCommit(await io.git(dir, ['log', '-1', FRESH_COMMIT_FORMAT]), nowMs)
  return sha && BROUGHT_HEAD.test(await io.git(dir, ['log', '-g', '-1', '--format=%gs'])) ? null : sha
}

/**
 * The hashes PROGRESS.md still lacks, counting a range `A..B` written in it as noting every commit git lists in it
 * (the commit reminder asks for one line per group with its range). A hash that a rebase left out of every ref and
 * worktree HEAD is not asked for (2026-12-23); when git cannot tell (an unknown hash), it still is.
 */
export async function unnoted(io: Io, root: string, hashes: string[], progress: string): Promise<string[]> {
  const missing = [...new Set(hashes.filter(Boolean))].filter(h => !progress.includes(h))
  const ranges = [...progress.matchAll(/\b([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})\b/g)]
  if (!missing.length) return missing
  const listed = (await io.git(root, ['rev-list', ...missing, '--not', '--all'])).split(/\s+/).filter(Boolean)
  for (const [, from, to] of ranges) listed.push(...(await io.git(root, ['rev-list', `${from}..${to}`])).split(/\s+/).filter(Boolean))
  return missing.filter(h => !listed.some(full => full.startsWith(h) || h.startsWith(full)))
}
