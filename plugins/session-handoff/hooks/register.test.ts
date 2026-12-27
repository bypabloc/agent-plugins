import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

// Claude Code 2.1.358 rejects a colon in fs.write paths on Linux and macOS, so the root has no drive letter.
const ROOT = '/r'
const SESSION = 's1'
const PENDING = 'Status: in-progress\nPhase: implementation\nNext step: commit group 2\n'

/** Answers the engine's disk, git and session from memory, beneath the plugin. */
function world(on: On, files: Record<string, string>, git: Record<string, string> = {},
  mtimes: Record<string, number> = {}, cwd: () => string = () => ROOT): void { // fmt: skip
  // The engine hands the paths over as the OS writes them: on Windows, with backslashes and a drive (`D:\r\...`).
  const at = (path: string): string => {
    const slashed = path.replace(/\\/g, '/')
    return slashed.slice(Math.max(0, slashed.indexOf(ROOT)))
  }
  on('fs.read', (_, e) => {
    const text = files[at(e.path)]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('fs.write', (_, e) => {
    files[at(e.path)] = e.text
    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    const dir = at(e.path)
    const names = new Set<string>()
    for (const p of Object.keys(files)) if (p.startsWith(`${dir}/`)) names.add(p.slice(dir.length + 1).split('/')[0]!)
    const kind = (name: string) => (files[`${dir}/${name}`] === undefined ? 'dir' : 'file') as 'dir' | 'file'
    const mtime = (name: string) => mtimes[`${dir}/${name}`] ?? 0
    return { value: [...names].map(name => ({ name, kind: kind(name), size: 0, mtimeMs: mtime(name), isLink: false })) }
  })
  on('process.run', (_, e) => {
    const out: Record<string, string> = {
      'rev-parse --show-toplevel': ROOT,
      'rev-parse --path-format=absolute --git-common-dir': `${ROOT}/.git`,
      'branch --show-current': 'feature/012-x',
      'log -1 --format=%h': 'b0c1d2e',
      'log -1 --format=%h %ct %ce %p': `b0c1d2e ${Math.floor(Date.now() / 1000)} dev@example.com a1b2c3d`,
    }
    const key = e.argv.slice(1).join(' ')
    const stdout = git[`${at(String((e as { init?: { cwd?: string } }).init?.cwd ?? ''))}::${key}`] ?? git[key] ?? out[key]
    const code = stdout === undefined ? 1 : 0
    return { value: { exitCode: code, stdout: stdout ?? '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.id', () => ({ value: SESSION }))
  on('session.cwd', () => ({ value: cwd() }))
  // What the engine answers beneath every plugin: nothing to add, and a tool that ran.
  on('classic.SessionStart', () => ({}))
  on('classic.Stop', () => ({}))
  on('classic.UserPromptSubmit', () => ({}))
  on('classic.PostToolUse', () => ({}))
  on('tool.call', () => ({ result: { answers: {} } }) as never)
}

const bound = (extra: Record<string, string> = {}): Record<string, string> => ({
  [`${ROOT}/tmp/handoff/012-x/PROGRESS.md`]: PENDING,
  [`${ROOT}/tmp/handoff/.sessions/${SESSION}`]: '012-x',
  ...extra,
})

test('SessionStart injects the bound handoff with the project context', async ($, on) => {
  world(on, bound({ [`${ROOT}/.claude/session-handoff.json`]: '{"context": ["Un modelo a la vez en la GPU."]}' }))
  const result = await $.classic.SessionStart({ source: 'compact', cwd: ROOT, session_id: SESSION })
  const text = (result.additionalContext ?? []).join('\n')
  expect(text).toContain('[session-handoff] Trabajo 012-x')
  expect(text).toContain('Un modelo a la vez en la GPU.')
  expect(text).toContain('--- PROGRESS.md ---')
})

test('a subagent that compacts does not get the main session handoff', async ($, on) => {
  // Seen 2026-12-16: a workflow agent compacted and got the whole 29-65 handoff (19.9k) with the main Next step.
  world(on, bound())
  const sub = await $.classic.SessionStart({ source: 'compact', cwd: ROOT, session_id: SESSION, agent_id: 'a1' } as never)
  expect((sub.additionalContext ?? []).join('\n')).not.toContain('[session-handoff] Trabajo 012-x')
  const main = await $.classic.SessionStart({ source: 'compact', cwd: ROOT, session_id: SESSION })
  expect((main.additionalContext ?? []).join('\n')).toContain('[session-handoff] Trabajo 012-x')
})

test('SessionStart without bound work gives the session id to bind one', async ($, on) => {
  world(on, {})
  const result = await $.classic.SessionStart({ source: 'startup', cwd: ROOT, session_id: SESSION })
  expect((result.additionalContext ?? []).join('\n')).toContain(`${ROOT}/tmp/handoff/.sessions/${SESSION}`)
})

test('a bound session whose cwd moves to another repo keeps its handoff', async ($, on) => {
  // Seen 2026-12-26: the shell had moved to a scratch clone; the compaction found no work there and fell back.
  const clone = '/tmp/clone'
  let cwd = ROOT
  const files = bound()
  world(on, files, { [`${clone}::rev-parse --show-toplevel`]: clone,
    [`${clone}::rev-parse --path-format=absolute --git-common-dir`]: `${clone}/.git` }, {}, () => cwd) // fmt: skip
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'summary', toolUses: [] }] }) as never)
  await $.classic.SessionStart({ source: 'startup', cwd: ROOT, session_id: SESSION })
  cwd = clone
  const messages = [{ role: 'user', text: 'go on', toolUses: [] }, { role: 'assistant', text: 'ok', toolUses: [] }]
  const compacted = await $.session.compact({ trigger: 'auto', messages } as never)
  expect(JSON.stringify(compacted)).toContain('Conversation compacted without a summary')
  const started = await $.classic.SessionStart({ source: 'compact', cwd: clone, session_id: SESSION })
  expect((started.additionalContext ?? []).join('\n')).toContain('[session-handoff] Trabajo 012-x')
  // A commit in the other repo is not one of this work's.
  const commit = await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' },
    tool_response: { stdout: '[main 1a2b3c4] x' }, tool_use_id: 't1', session_id: SESSION, cwd: clone }) // fmt: skip
  expect(commit.block).toBeUndefined()
  expect((await $.classic.Stop({ stop_hook_active: false, cwd: clone, session_id: SESSION })).block).toContain('commit group 2')
  expect(files[`${clone}/tmp/handoff/.log/events.jsonl`]).toBeUndefined()
})

test('Stop blocks while the next step is pending and lets go once done', async ($, on) => {
  const files = bound()
  world(on, files)
  expect((await $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })).block).toContain('commit group 2')
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = 'Status: done\nNext step: none'
  expect((await $.classic.Stop({ stop_hook_active: true, cwd: ROOT, session_id: SESSION })).block).toBeUndefined()
  expect(files[`${ROOT}/tmp/handoff/.log/events.jsonl`]).toContain('"stop.release"')
})

test('a session whose work another session bound later is not pushed to go on: the newer one took it over', async ($, on) => {
  const sessions = `${ROOT}/tmp/handoff/.sessions`
  const files = bound({ [`${sessions}/s2`]: '012-x', [`${sessions}/s3`]: 'otro' })
  world(on, files, {}, { [`${sessions}/${SESSION}`]: 1_000, [`${sessions}/s2`]: 2_000, [`${sessions}/s3`]: 3_000 })
  expect((await $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })).block).toBeUndefined()
  expect(files[`${ROOT}/tmp/handoff/.log/events.jsonl`]).toContain('"reason":"handed-off"')
})

test('a session bound after the other one on the same work is still pushed to go on', async ($, on) => {
  const sessions = `${ROOT}/tmp/handoff/.sessions`
  world(on, bound({ [`${sessions}/s2`]: '012-x' }), {}, { [`${sessions}/${SESSION}`]: 2_000, [`${sessions}/s2`]: 1_000 })
  expect((await $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })).block).toContain('012-x')
})

test('touching PROGRESS.md between quick stops does not reset the cap', async ($, on) => {
  const path = `${ROOT}/tmp/handoff/012-x/PROGRESS.md`
  const files = bound()
  world(on, files)
  const stop = () => $.classic.Stop({ stop_hook_active: true, cwd: ROOT, session_id: SESSION })
  for (let i = 1; i <= 3; i++) {
    expect((await stop()).block).toContain('012-x')
    files[path] = `${PENDING}Current: still waiting ${i}\n`
  }
  expect((await stop()).block).toBeUndefined()
  expect(files[`${ROOT}/tmp/handoff/.log/events.jsonl`]).toContain('"reason":"cap"')
})

test('a stale external-wait is released twice, then the third Stop asks to recheck the wait', async ($, on) => {
  const files = bound({ [`${ROOT}/tmp/handoff/012-x/PROGRESS.md`]: 'Status: in-progress\nPhase: external-wait\nNext step: CI\n' })
  world(on, files)
  const stop = () => $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })
  expect((await stop()).block).toBeUndefined()
  expect((await stop()).block).toBeUndefined()
  expect((await stop()).block).toContain('comprueba ahora')
  expect(files[`${ROOT}/tmp/handoff/.log/events.jsonl`]).toContain('"stop.recheck"')
  expect((await stop()).block).toBeUndefined()
})

test('with a spec running, AskUserQuestion is denied unless a user block reason is set', async ($, on) => {
  const files = bound({ [`${ROOT}/docs/specs/012-x/README.md`]: '#' })
  world(on, files)
  const options = [{ label: 'a', description: 'a' }, { label: 'b', description: 'b' }]
  const ask = { tool: 'AskUserQuestion' as const, questions: [{ question: '¿Cuál?', header: 'x', multiSelect: false, options }] }
  const denied = await $.tool.call(ask)
  expect(denied.deny).toContain('Con una spec en ejecución')
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = 'Status: blocked — cost: cloud GPU\nNext step: wait'
  expect((await $.tool.call(ask)).deny).toBeUndefined()
})

test('a PROGRESS.md written with a phase that is not one is named right away', async ($, on) => {
  const path = `${ROOT}/tmp/handoff/012-x/PROGRESS.md`
  const files = bound({ [path]: 'Status: in-progress\nPhase: api-record tras merge de dev\nNext step: y' })
  world(on, files)
  const write = () => $.classic.PostToolUse({ tool_name: 'Edit', tool_input: { file_path: path }, tool_response: {},
    tool_use_id: 't1', session_id: SESSION }) // fmt: skip
  expect((await write()).block).toContain('no es una fase')
  files[path] = 'Status: in-progress\nPhase: external-wait (api-record)\nNext step: y'
  expect((await write()).block).toBeUndefined()
})

test('a second Phase line is named right away: Stop reads only the first one', async ($, on) => {
  const path = `${ROOT}/tmp/handoff/012-x/PROGRESS.md`
  const two = 'Status: in-progress\nPhase: implementation (grupo 4)\nNext step: y\n\n' +
    'Phase: external-wait (gate en segundo plano)\n\n## Espera\n- gate'
  const files = bound({ [path]: two })
  world(on, files)
  const write = () => $.classic.PostToolUse({ tool_name: 'Edit', tool_input: { file_path: path }, tool_response: {},
    tool_use_id: 't7', session_id: SESSION }) // fmt: skip
  const warned = (await write()).block ?? ''
  expect(warned).toContain('Phase')
  expect(warned).toContain('implementation')
  files[path] = 'Status: in-progress\nPhase: external-wait (gate en segundo plano)\nNext step: y\n\n## Espera\n- gate'
  expect((await write()).block).toBeUndefined()
})

test('a PROGRESS.md written with a long status line is named right away', async ($, on) => {
  const path = `${ROOT}/tmp/handoff/012-x/PROGRESS.md`
  world(on, bound({ [path]: `Status: in-progress\nCurrent: ${'x'.repeat(130)}\nNext step: y` }))
  const result = await $.classic.PostToolUse({ tool_name: 'Write', tool_input: { file_path: path }, tool_response: {},
    tool_use_id: 't1', session_id: SESSION }) // fmt: skip
  expect(result.block).toContain('Current')
})

test('a git commit in Bash asks for its hash in PROGRESS.md until it is there', async ($, on) => {
  const files = bound()
  world(on, files)
  const commit = (stdout: string) =>
    $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, tool_response: { stdout },
      tool_use_id: 't2', session_id: SESSION }) // fmt: skip
  expect((await commit('[feature/012-x 70ff3be] feat: y')).block).toContain('70ff3be')
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = `${PENDING}Done: grupo 1 (70ff3be)\n`
  expect((await commit('[feature/012-x 70ff3be] feat: y')).block).toBeUndefined()
})

test('a -q commit that failed in a hook does not ask for the old HEAD', async ($, on) => {
  // Seen 2026-11-21 in a project with Claude Code: the pre-commit hook failed, and the reminder asked for dev's HEAD 9883811
  world(on, bound(), { 'log -1 --format=%h %ct %ce %p': '9883811 1700000000 dev@example.com a1b2c3d', 'log -1 --format=%h': '9883811' })
  const failed = await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'git commit -q -m x' },
    tool_response: { stdout: 'error: script "loose-texts" exited with code 1' }, tool_use_id: 't9', session_id: SESSION }) // fmt: skip
  expect(failed.block ?? '').not.toContain('9883811')
  expect((await $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })).block ?? '').not.toContain('9883811')
})

test('a commit that failed right after a fast-forward does not ask for the HEAD the merge brought', async ($, on) => {
  // Seen 2026-12-26: HEAD was another branch's commit, rebased 5 min before, and the pre-commit hook failed.
  const git = { 'log -g -1 --format=%gs': 'merge a441e6d0: Fast-forward' }
  world(on, bound(), git)
  const failed = await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: "sh -c 'git commit -F m.txt 2>&1 | tail -15'" },
    tool_response: { stdout: 'error: script "check" exited with code 1' }, tool_use_id: 't9', session_id: SESSION }) // fmt: skip
  expect(failed.block ?? '').not.toContain('b0c1d2e')
  git['log -g -1 --format=%gs'] = 'commit: x'
  const made = await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'git commit -q -m x' },
    tool_response: { stdout: '' }, tool_use_id: 't10', session_id: SESSION }) // fmt: skip
  expect(made.block).toContain('b0c1d2e')
})

test('a commit in a command that then ran for long is asked for; an old HEAD is not', async ($, on) => {
  // Seen 2026-12-27: `git commit … > log; <tests>` took 1367 s, and the commit from its start was never asked for.
  const git: Record<string, string> = {}
  world(on, bound(), git)
  const run = async (headAgeSeconds: number) => {
    git['log -1 --format=%h %ct %ce %p'] = `55041bc ${Math.floor(Date.now() / 1000) - headAgeSeconds} dev@example.com a1b2c3d`
    return (await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'git commit -F m.txt > log 2>&1; bun test' },
      tool_response: { stdout: '' }, tool_use_id: 't11', session_id: SESSION, duration_ms: 1_367_000 } as never)).block // fmt: skip
  }
  expect((await run(3600)) ?? '').not.toContain('55041bc') // the commit failed: HEAD is from before the command
  expect(await run(1360)).toContain('55041bc')
})

test('a hash left out survives an interruption: the next prompt and the Stop ask for it', async ($, on) => {
  const files = bound()
  world(on, files)
  const quiet = await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'cd /d/r && git commit -q -m x' },
    tool_response: { stdout: '' }, tool_use_id: 't3', session_id: SESSION }) // fmt: skip
  expect(quiet.block).toContain('b0c1d2e')
  const prompt = await $.classic.UserPromptSubmit({ prompt: 'reporte', session_id: SESSION, cwd: ROOT })
  expect((prompt.additionalContext ?? []).join('\n')).toContain('b0c1d2e')
  expect((await $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })).block).toContain('b0c1d2e')
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = `${PENDING}Done: grupo 1 (b0c1d2e)\n`
  const after = await $.classic.UserPromptSubmit({ prompt: 'sigue', session_id: SESSION, cwd: ROOT })
  expect((after.additionalContext ?? []).join('\n')).not.toContain('b0c1d2e')
})

test('a hash left out survives /reload-plugins: the store keeps it once the state is gone', async ($, on) => {
  const files = bound()
  world(on, files)
  const kept = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: kept.get(e.key) }))
  on('store.set', (_, e) => (kept.set(e.key, e.value), { value: undefined }))
  on('store.keys', () => ({ value: [...kept.keys()] }))
  on('store.delete', (_, e) => (kept.delete(e.key), { value: undefined }))
  // What a reload does: the plugin's state starts empty again.
  let reloaded = false
  on('state.get', (_, e, next) => {
    if (reloaded && e.key === 'pendingCommits') return (reloaded = false), { value: [] as string[] } as never
    return next(e)
  })
  const commit = await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'git commit -m e2e' },
    tool_response: { stdout: '[feature/012-x 72cfd25] test: e2e' }, tool_use_id: 't6', session_id: SESSION }) // fmt: skip
  expect(commit.block).toContain('72cfd25')
  reloaded = true
  const prompt = await $.classic.UserPromptSubmit({ prompt: 'continue', session_id: SESSION, cwd: ROOT })
  expect((prompt.additionalContext ?? []).join('\n')).toContain('72cfd25')
  expect((await $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })).block).toContain('72cfd25')
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = `${PENDING}Done: e2e (72cfd25)\n`
  await $.classic.UserPromptSubmit({ prompt: 'sigue', session_id: SESSION, cwd: ROOT })
  expect([...kept.keys()].filter(k => k.startsWith('pending/'))).toEqual([])
})

test('a git commit in a background Bash asks for its own hash once it lands, not the old HEAD', async ($, on) => {
  const files = bound()
  const git: Record<string, string> = { 'rev-parse HEAD': 'a0a0a0a0' }
  world(on, files, git)
  const launch = await $.classic.PostToolUse({ tool_name: 'Bash',
    tool_input: { command: 'git commit -m docs', run_in_background: true }, tool_response: {}, tool_use_id: 't5',
    session_id: SESSION }) // fmt: skip
  expect(launch.block).toBeUndefined()
  const stop = () => $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })
  expect((await stop()).block ?? '').not.toContain('b0c1d2e')
  // The merge of dev and its commits stay out: only the branch's own commits since the launch count.
  git['log --first-parent --no-merges --format=%h a0a0a0a0..HEAD'] = '9dcf124'
  expect((await stop()).block).toContain('9dcf124')
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = `${PENDING}Done: docs (9dcf124)\n`
  const after = await $.classic.UserPromptSubmit({ prompt: 'sigue', session_id: SESSION, cwd: ROOT })
  expect((after.additionalContext ?? []).join('\n')).not.toContain('9dcf124')
})

test('a git commit sent to the background with & asks for its own hash once it lands', async ($, on) => {
  // Seen 2026-12-24: `nohup git commit … &` got no reminder, and PROGRESS.md went 48 min without the hash
  const git: Record<string, string> = { 'rev-parse HEAD': 'a0a0a0a0' }
  world(on, bound(), git)
  const launch = await $.classic.PostToolUse({ tool_name: 'Bash',
    tool_input: { command: 'nohup git commit -F m.txt > c.log 2>&1 &' }, tool_response: { stdout: '' }, tool_use_id: 't8',
    session_id: SESSION }) // fmt: skip
  expect(launch.block).toBeUndefined()
  git['log --first-parent --no-merges --format=%h a0a0a0a0..HEAD'] = '9dcf124'
  expect((await $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })).block).toContain('9dcf124')
})

test('a git commit past its timeout, moved to the background, asks for its own hash once it lands', async ($, on) => {
  // Seen 2026-12-26: a 13 min pre-commit hook outlived the Bash timeout, and the commit got no reminder.
  const git: Record<string, string> = { 'rev-parse HEAD': 'a0a0a0a0' }
  world(on, bound(), git)
  const launch = await $.classic.PostToolUse({ tool_name: 'Bash',
    tool_input: { command: 'git commit -m fix', timeout: 590_000 },
    tool_response: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1', timedOutAfterMs: 590_000 },
    tool_use_id: 't9', session_id: SESSION }) // fmt: skip
  expect(launch.block).toBeUndefined()
  git['log --first-parent --no-merges --format=%h a0a0a0a0..HEAD'] = '9dcf124'
  expect((await $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })).block).toContain('9dcf124')
})

const BAND = {
  plugin: 'session-handoff',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 19 }, view: {} },
} as const // fmt: skip

test('a test run and a finished turn draw the metrics row above the status line', async ($, on) => {
  const files = bound()
  world(on, files)
  let usd = 1.25
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000 }, rateLimits: [], cost: { usd } } }) as never)
  const kept = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: kept.get(e.key) }))
  on('store.set', (_, e) => (kept.set(e.key, e.value), { value: undefined }))
  on('store.keys', () => ({ value: [...kept.keys()] }))
  on('store.delete', (_, e) => (kept.delete(e.key), { value: undefined }))
  on('clock.now', () => ({ value: 5_000 }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.turn.start({ text: 'sigue', turnId: 't1' })
  await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'bun test' },
    tool_response: { stdout: '', stderr: ' 54 pass\n 0 fail\n' }, tool_use_id: 't4', session_id: SESSION }) // fmt: skip
  usd = 2
  const usage = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 8000, cache_creation_input_tokens: 500,
    model: 'claude-opus-5-5' } // fmt: skip
  await $.turn.complete({ answer: 'ok', durationMs: 90_000, isAborted: false, turnId: 't1', reason: 'answer', usage })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /passed/ }))?.text).toBe('54 passed')
    expect((await ui.find({ type: 'Text', text: /^last / }))?.text).toBe('last $0.75 · ⌀ $2.00')
    expect((await ui.find({ type: 'Text', text: /turn/ }))?.text).toBe('1 turn · ↓ 500')
    await ui.press({ key: 'compact' })
    expect(await ui.find({ type: 'Text', text: /passed/ })).toBeUndefined()
    await ui.press({ key: 'compact' })
    await ui.unmount()
  }
})

const HOUR = 3_600_000
const T0 = Date.UTC(2026, 10, 28, 22, 0)
const iso = (ms: number): string => new Date(ms).toISOString()
const measure = (percentUsed: number, resetsAt: number, kind = 'five_hour') => ({ context: { window: 200_000 },
  rateLimits: [{ kind, percentUsed, resetsAt: iso(resetsAt) }], changed: ['rateLimits' as const] }) // fmt: skip

/** The engine beneath a session at its usage limit: toasts, compactions, prompts, subagents and a mocked clock. */
function limitWorld(on: Parameters<typeof world>[0], files: Record<string, string>, agents: unknown[] = []) {
  world(on, files)
  const seen = { toasts: [] as string[], compactions: 0, submitted: [] as string[], filled: [] as string[] }
  const clock = mock.clock(on, { now: T0 })
  mock.store(on)
  on('session.usage', () => ({ value: { startedAt: T0, context: { window: 200_000 }, rateLimits: [] } }) as never)
  on('agent.list', () => ({ value: agents }) as never)
  on('ui.toast', (_, e) => (seen.toasts.push(String((e as { text?: unknown }).text ?? e)), { value: undefined }) as never)
  on('session.compact', () => ((seen.compactions += 1), { messages: [{ role: 'user', text: 'kept', toolUses: [] }] }) as never)
  on('prompt.submit', (_, e) => (seen.submitted.push(e.text), { text: e.text }) as never)
  on('prompt.fill', (_, e) => (seen.filled.push(e.text), { isFilled: true }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  return { seen, clock }
}

const read = (session = SESSION) => ({ tool_name: 'Read', tool_input: { file_path: `${ROOT}/src/a.ts` }, tool_response: {},
  tool_use_id: 'r1', session_id: session }) // fmt: skip
const endTurn = { answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't1', reason: 'answer' as const }

test('at 98 % of the 5-hour limit the turn wraps up, compacts from the handoff and resumes after the reset', async ($, on) => {
  const files = bound()
  const { seen, clock } = limitWorld(on, files)
  const reset = T0 + 2 * HOUR
  await $.session.measure(measure(91, reset))
  expect(seen.toasts.join('\n')).toContain('Límite de 5 horas al 91 %')
  await $.session.measure(measure(98, reset))
  const told = await $.classic.PostToolUse(read())
  expect(told.block).toContain('Límite de 5 horas al 98 %')
  expect(told.block).toContain('PROGRESS.md de 012-x')
  // Told once: the next tool goes on as usual.
  expect((await $.classic.PostToolUse(read())).block).toBeUndefined()
  const stop = () => $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })
  expect((await stop()).block).toContain('no cambió desde el aviso')
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = `${PENDING}Done: x\nCurrent: y\nRemaining: z\nETA: 1h\n`
  // The pending Next step does not hold the turn: the limit lets it end.
  expect((await stop()).block).toBeUndefined()
  await $.turn.start({ text: 'sigue', turnId: 't1' })
  await $.turn.complete(endTurn)
  await clock.advance(2_000)
  expect(seen.compactions).toBe(1)
  expect(seen.toasts.join('\n')).toContain('retoma sola en 2h')
  expect(seen.submitted).toEqual([])
  await clock.set(reset + 61_000)
  expect(seen.submitted.join('\n')).toContain('Retoma 012-x desde el Next step')
  const log = files[`${ROOT}/tmp/handoff/.log/events.jsonl`] ?? ''
  for (const event of ['limit.warn', 'limit.wrap', 'limit.told', 'limit.hold', 'limit.compact', 'limit.resume'])
    expect(log).toContain(`"${event}"`)
})

test('a weekly limit that resets in days compacts and leaves the resume prompt in the box, without submitting', async ($, on) => {
  const files = bound()
  const { seen, clock } = limitWorld(on, files)
  const reset = T0 + 72 * HOUR
  await $.session.measure(measure(99, reset, 'seven_day'))
  expect((await $.classic.UserPromptSubmit({ prompt: 'sigue', session_id: SESSION, cwd: ROOT })).additionalContext?.join('\n'))
    .toContain('Límite semanal al 99 %')
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = `${PENDING}Done: x\n`
  expect((await $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })).block).toBeUndefined()
  await $.turn.complete(endTurn)
  await clock.advance(2_000)
  expect(seen.compactions).toBe(1)
  expect(seen.filled.join('\n')).toContain('Retoma 012-x')
  expect(seen.toasts.join('\n')).toContain('el prompt para retomar quedó en la caja')
  await clock.set(reset + HOUR)
  expect(seen.submitted).toEqual([])
})

test('at the limit with subagents running and little quota left, the model is told to stop them', async ($, on) => {
  const agents = [{ id: 'a7', description: 'e2e smoke', type: 'general-purpose', status: 'running', kind: 'local_agent',
    taskStatus: 'running' }] // fmt: skip
  const { clock } = limitWorld(on, bound(), agents)
  const reset = T0 + HOUR
  await $.session.measure(measure(90, reset))
  await clock.advance(10 * 60_000)
  await $.session.measure(measure(98, reset))
  const told = await $.classic.PostToolUse(read())
  expect(told.block).toContain('unos 3 min de cuota')
  expect(told.block).toContain('TaskStop')
  expect(told.block).toContain('e2e smoke (a7)')
})

test('a session without a handoff at the limit is asked for one once and is not compacted', async ($, on) => {
  const files: Record<string, string> = {}
  const { seen, clock } = limitWorld(on, files)
  await $.session.measure(measure(98, T0 + HOUR))
  const stop = () => $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })
  // The wrap-up read at Stop is the one hold: it already asks for the handoff.
  expect((await stop()).block).toContain(`${ROOT}/tmp/handoff/.sessions/${SESSION}`)
  expect((await stop()).block).toBeUndefined()
  await $.turn.complete(endTurn)
  await clock.advance(2_000)
  expect(seen.compactions).toBe(0)
  expect(seen.toasts.join('\n')).toContain('sin handoff vinculado')
})

test('a turn the user starts before the reset cancels the plugin resume', async ($, on) => {
  const files = bound()
  const { seen, clock } = limitWorld(on, files)
  const reset = T0 + HOUR
  await $.session.measure(measure(98, reset))
  await $.classic.PostToolUse(read())
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = `${PENDING}Done: x\n`
  await $.classic.Stop({ stop_hook_active: false, cwd: ROOT, session_id: SESSION })
  await $.turn.complete(endTurn)
  await clock.advance(2_000)
  await $.turn.start({ text: 'yo sigo', turnId: 't2' })
  // The reset came: the next reading clears the wrap, so the turn's end arms nothing.
  await clock.set(reset + 30_000)
  await $.session.measure(measure(3, reset + 5 * HOUR))
  await $.turn.complete({ ...endTurn, turnId: 't2' })
  await clock.set(reset + 2 * HOUR)
  expect(seen.submitted).toEqual([])
  expect(seen.compactions).toBe(1)
})

test('trabajar 45 min con PROGRESS.md quieto trae un aviso para ponerlo al día, una sola vez por tramo', async ($, on) => {
  // Seen 2026-12-06: a session worked 2 h 37 min with 50 files changed and no commit; PROGRESS.md never changed.
  const files = bound()
  const { clock } = limitWorld(on, files)
  expect((await $.classic.PostToolUse(read())).block).toBeUndefined()
  await clock.advance(46 * 60_000)
  const told = await $.classic.PostToolUse(read())
  expect(told.block).toContain('PROGRESS.md de 012-x no cambia desde hace 46 min')
  await clock.advance(2 * 60_000)
  expect((await $.classic.PostToolUse(read())).block).toBeUndefined()
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = `${PENDING}Done: x\n`
  await clock.advance(2 * 60_000)
  expect((await $.classic.PostToolUse(read())).block).toBeUndefined()
})

test('una espera en la que la sesión sigue editando archivos también pide ponerse al día', async ($, on) => {
  // Seen 2026-12-26: Phase said external-wait for almost an hour while the session went on editing two specs.
  const files = bound({ [`${ROOT}/tmp/handoff/012-x/PROGRESS.md`]: 'Status: in-progress\nPhase: external-wait\nNext step: x\n' })
  const { clock } = limitWorld(on, files)
  const edit = (path: string) => $.classic.PostToolUse({ tool_name: 'Edit', tool_input: { file_path: path }, tool_response: {},
    session_id: SESSION, cwd: ROOT } as never) // fmt: skip
  await $.classic.PostToolUse(read())
  // A wait with no edits, or with one right after writing it, stays quiet.
  await edit(`${ROOT}/src/a.ts`)
  await clock.advance(46 * 60_000)
  expect((await $.classic.PostToolUse(read())).block).toBeUndefined()
  await edit(`${ROOT}/src/b.ts`)
  await clock.advance(2 * 60_000)
  expect((await $.classic.PostToolUse(read())).block).toContain('PROGRESS.md de 012-x no cambia desde hace 48 min')
  // Told once: with no more edits the wait is a wait again.
  await clock.advance(50 * 60_000)
  expect((await $.classic.PostToolUse(read())).block).toBeUndefined()
})

test('escribir un PROGRESS.md de más de 150 líneas trae el aviso de resumirlo', async ($, on) => {
  const path = `${ROOT}/tmp/handoff/012-x/PROGRESS.md`
  const files = bound({ [path]: `${PENDING}${'Done: hito\n'.repeat(200)}` })
  world(on, files)
  const result = await $.classic.PostToolUse({ tool_name: 'Edit', tool_input: { file_path: path }, tool_response: {},
    tool_use_id: 'e1', session_id: SESSION }) // fmt: skip
  expect(result.block).toContain('PROGRESS.md tiene 203 líneas (máximo 150)')
})

test('escribir un PROGRESS.md con Status: running lo nombra en el acto', async ($, on) => {
  const path = `${ROOT}/tmp/handoff/012-x/PROGRESS.md`
  const files = bound({ [path]: 'Status: running (sesión retomada).\nPhase: implementation\nNext step: y' })
  world(on, files)
  const write = () => $.classic.PostToolUse({ tool_name: 'Edit', tool_input: { file_path: path }, tool_response: {},
    tool_use_id: 't1', session_id: SESSION }) // fmt: skip
  expect((await write()).block).toContain('no es un estado')
  files[path] = 'Status: in-progress (sesión retomada).\nPhase: implementation\nNext step: y'
  expect((await write()).block).toBeUndefined()
})

test('escribir un PROGRESS.md con ## Next step en vez de la línea Next step: lo nombra en el acto', async ($, on) => {
  const path = `${ROOT}/tmp/handoff/012-x/PROGRESS.md`
  const files = bound({ [path]: 'Status: in-progress\n\n## Next step\ncorrer la suite' })
  world(on, files)
  const write = () => $.classic.PostToolUse({ tool_name: 'Edit', tool_input: { file_path: path }, tool_response: {},
    tool_use_id: 't1', session_id: SESSION }) // fmt: skip
  expect((await write()).block).toContain('`Next step:`')
  files[path] = 'Status: in-progress\nPhase: implementation\nNext step: correr la suite'
  expect((await write()).block).toBeUndefined()
})

test('una sesión sin vínculo que escribe un PROGRESS.md recibe cómo vincularse', async ($, on) => {
  const path = `${ROOT}/tmp/handoff/research-explorations/PROGRESS.md`
  const files: Record<string, string> = { [path]: 'Status: in-progress\nPhase: implementation\nNext step: oleada 2' }
  world(on, files)
  const write = () => $.classic.PostToolUse({ tool_name: 'Write', tool_input: { file_path: path }, tool_response: {},
    tool_use_id: 't1', session_id: SESSION }) // fmt: skip
  const told = (await write()).block
  expect(told).toContain('no está vinculada')
  expect(told).toContain(`.sessions/${SESSION}`)
  files[`${ROOT}/tmp/handoff/.sessions/${SESSION}`] = 'research-explorations'
  expect((await write()).block).toBeUndefined()
})

test('el vínculo de un PROGRESS.md escrito fuera del repo del cwd se busca en el repo del archivo', async ($, on) => {
  // Another checkout beside ROOT: `world` maps it the same way on Windows and on Linux.
  const other = `${ROOT}-otro`
  const path = `${other}/tmp/handoff/vigilancia/PROGRESS.md`
  const files: Record<string, string> = { [path]: 'Status: in-progress\nPhase: implementation\nNext step: corte' }
  world(on, files, {
    [`${other}::rev-parse --show-toplevel`]: other,
    [`${other}::rev-parse --path-format=absolute --git-common-dir`]: `${other}/.git`,
  })
  const write = () => $.classic.PostToolUse({ tool_name: 'Write', tool_input: { file_path: path }, tool_response: {},
    tool_use_id: 't1', session_id: SESSION }) // fmt: skip
  expect((await write()).block).toContain(`${other}/tmp/handoff/.sessions/${SESSION}`)
  files[`${other}/tmp/handoff/.sessions/${SESSION}`] = 'vigilancia'
  expect((await write()).block).toBeUndefined()
})

test('un PROGRESS.md escrito en un worktree es una copia: el aviso apunta al handoff del checkout principal', async ($, on) => {
  // Visto en una sesión de Claude Code en WSL: trabajaba en un worktree, escribió ahí tmp/handoff/<trabajo>/PROGRESS.md
  // y el aviso «no está vinculada» le pidió crear el vínculo dentro del worktree, partiendo el handoff en dos.
  const wt = `${ROOT}-wt`
  const path = `${wt}/tmp/handoff/012-x/PROGRESS.md`
  const files = bound()
  files[path] = PENDING
  world(on, files, { [`${wt}::rev-parse --show-toplevel`]: wt })
  const block = (await $.classic.PostToolUse({ tool_name: 'Write', tool_input: { file_path: path }, tool_response: {},
    tool_use_id: 't1', session_id: SESSION })).block // fmt: skip
  expect(block).toContain(`${ROOT}/tmp/handoff/012-x/PROGRESS.md`)
  expect(block).not.toContain(`${wt}/tmp/handoff/.sessions`)
})

test('un commit dentro de un rango A..B anotado en PROGRESS.md cuenta como anotado', async ($, on) => {
  // Visto en un proyecto con Claude Code en WSL: el aviso pide «uno por grupo con su rango», la sesión anotó
  // f6c55162..3364eedb y los commits del medio seguían pidiéndose en cada commit y fin de turno.
  const files = bound()
  world(on, files, { 'rev-list f6c55162..3364eedb': '3364eedb11\nae733640aa\n55ea92b7bb' })
  const commit = (stdout: string) =>
    $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, tool_response: { stdout },
      tool_use_id: 't2', session_id: SESSION }) // fmt: skip
  expect((await commit('[feature/012-x ae733640] fix: y')).block).toContain('ae733640')
  files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = `${PENDING}Done: cola F5: f6c55162..3364eedb\n`
  expect((await commit('[feature/012-x 55ea92b7] fix: z')).block).toBeUndefined()
  expect((await commit('[feature/012-x 9999aaaa] fix: fuera')).block).toContain('9999aaaa')
})
