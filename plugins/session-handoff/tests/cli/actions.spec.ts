// @ts-nocheck — corre en Bun (bun:test, node:fs), no en el motor de mods que tipa `claude plugin validate`
// Acciones y emisión para Codex y Antigravity (spec 001 · 04 §3.2). Corre con: bun test tests/cli
// (los tests de register.tsx usan claude-code/testing y corren con `claude plugin test .`).
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import * as actions from '../../hooks/actions'
import { emit, handle, patchPaths } from '../../hooks/hosts'
import type { Io } from '../../hooks/store'

const ROOT = '/r'
const SESSION = 's1'
const NOW_S = 1_700_000_000
const PENDING = 'Status: in-progress\nPhase: implementation\nNext step: commit group 2\n'

function memoryIo(files: Record<string, string>, git: Record<string, string> = {}, mtimes: Record<string, number> = {}): Io {
  return {
    read: async p => files[p] ?? null,
    write: async (p, t) => {
      files[p] = t
    },
    list: async dir => {
      const names = new Map<string, string>()
      for (const p of Object.keys(files)) {
        if (!p.startsWith(`${dir}/`)) continue
        const rest = p.slice(dir.length + 1).split('/')
        names.set(rest[0]!, rest.length > 1 ? 'dir' : 'file')
      }
      if (!names.size) throw new Error(`ENOENT ${dir}`)
      return [...names].map(([name, kind]) => ({ name, kind, mtimeMs: mtimes[`${dir}/${name}`] }))
    },
    git: async (cwd, args) => git[`${cwd}::${args.join(' ')}`] ?? git[args.join(' ')] ?? (args[0] === 'rev-parse' && args[1] === '--show-toplevel' ? ROOT : ''),
  }
}

function boundWorld(progress = PENDING, extra: Record<string, string> = {}): Record<string, string> {
  return {
    [`${ROOT}/tmp/handoff/012-x/PROGRESS.md`]: progress,
    [`${ROOT}/tmp/handoff/.sessions/${SESSION}`]: '012-x\n',
    ...extra,
  }
}

const ctx = (io: Io, host: 'codex' | 'antigravity' = 'codex') => ({ io, host, session: SESSION, cwd: ROOT })

describe('stop', () => {
  test('blocks while the next step is pending, answers a duplicated Stop the same, and releases after the cap', async () => {
    const io = memoryIo(boundWorld())
    const first = await actions.stop({ ...ctx(io), active: false, turn: 't1', now: 1_000_000 })
    expect(first).toContain('[session-handoff] El trabajo 012-x no terminó')
    expect(await actions.stop({ ...ctx(io), active: false, turn: 't1', now: 1_000_000 })).toBe(first)
    expect(await actions.stop({ ...ctx(io), active: false, turn: 't2', now: 2_000_000 })).toContain('Segunda parada')
    expect(await actions.stop({ ...ctx(io), active: false, turn: 't3', now: 3_000_000 })).toContain('Último aviso')
    expect(await actions.stop({ ...ctx(io), active: false, turn: 't4', now: 4_000_000 })).toBeNull()
  })

  test('un Stop continuado en el mismo turno de Codex vuelve a leer PROGRESS.md y libera en external-wait', async () => {
    const files = boundWorld(PENDING)
    const io = memoryIo(files)
    const first = await actions.stop({ ...ctx(io), active: false, turn: 't1', now: 1_000_000 })
    expect(first).toContain('no terminó')
    // El agente pone external-wait; Codex vuelve a parar dentro del mismo turno (mismo turn_id)
    const progressKey = Object.keys(files).find(k => k.endsWith('/PROGRESS.md'))!
    files[progressKey] = 'Status: in-progress\nPhase: external-wait (CUA)\nNext step: revisar merge\n'
    expect(await actions.stop({ ...ctx(io), active: false, turn: 't1', now: 1_060_000 })).toBeNull()
  })

  test('un Stop continuado del mismo turno sin cambios en PROGRESS.md llega al tope', async () => {
    const io = memoryIo(boundWorld())
    expect(await actions.stop({ ...ctx(io), active: false, turn: 't1', now: 1_000_000 })).toContain('no terminó')
    expect(await actions.stop({ ...ctx(io), active: false, turn: 't1', now: 1_060_000 })).toContain('Segunda parada')
    expect(await actions.stop({ ...ctx(io), active: false, turn: 't1', now: 1_120_000 })).toContain('Último aviso')
    expect(await actions.stop({ ...ctx(io), active: false, turn: 't1', now: 1_180_000 })).toBeNull()
  })

  test('done or unbound releases', async () => {
    expect(await actions.stop({ ...ctx(memoryIo(boundWorld('Status: done\n'))), active: false, turn: 't' })).toBeNull()
    expect(await actions.stop({ ...ctx(memoryIo({})), active: false, turn: 't' })).toBeNull()
  })

  test('a newer session that took the work releases this one', async () => {
    const files = boundWorld(PENDING, { [`${ROOT}/tmp/handoff/.sessions/s2`]: '012-x\n' })
    const mtimes = { [`${ROOT}/tmp/handoff/.sessions/${SESSION}`]: 1, [`${ROOT}/tmp/handoff/.sessions/s2`]: 2 }
    expect(await actions.stop({ ...ctx(memoryIo(files, {}, mtimes)), active: false, turn: 't' })).toBeNull()
  })

  test('antigravity: the commits since the session started are asked for at Stop', async () => {
    const io = memoryIo(boundWorld(), { 'rev-parse HEAD': 'base1', 'log --first-parent --no-merges --format=%h base1..HEAD': 'abc1234' })
    await actions.sessionStart({ ...ctx(io, 'antigravity'), source: 'startup' })
    const text = await actions.stop({ ...ctx(io, 'antigravity'), active: false, turn: '' })
    expect(text).toContain('abc1234')
  })
})

describe('commits, prompt and PROGRESS.md', () => {
  test('a -q commit that failed in a hook does not ask for the old HEAD', async () => {
    const io = memoryIo(boundWorld(), { 'log -1 --format=%h %ct %ce %p': '9883811 1700000000 dev@example.com a1b2c3d', 'log -1 --format=%h': '9883811' })
    const text = await actions.postTool({ ...ctx(io), now: 1_700_000_900_000,
      event: { tool: 'shell', command: 'git commit -q -m x', output: 'error: pre-commit failed' } }) // fmt: skip
    expect(text ?? '').not.toContain('9883811')
  })

  test('a -q commit that worked asks for its fresh hash', async () => {
    const io = memoryIo(boundWorld(), { 'log -1 --format=%h %ct %ce %p': 'abc1234 1700000000 dev@example.com a1b2c3d' })
    const text = await actions.postTool({ ...ctx(io), now: 1_700_000_030_000,
      event: { tool: 'shell', command: 'git commit -q -m x', output: '' } }) // fmt: skip
    expect(text).toContain('abc1234')
  })

  test('a commit inside bash -c with its output redirected asks for its fresh hash', async () => {
    // Traza real (WSL, 2026-12-03): bash -c 'cd <wt> && git commit -F … > log 2>&1; echo rc=$?' → stdout "rc=0".
    const io = memoryIo(boundWorld(), { 'log -1 --format=%h %ct %ce %p': '5bc0b14 1700000000 dev@example.com 0ce36ac' })
    const text = await actions.postTool({ ...ctx(io), now: 1_700_000_005_000,
      event: { tool: 'shell', command: "bash -c 'cd /wt && git commit -F m.txt > log 2>&1; echo rc=$?'", output: 'rc=0' } }) // fmt: skip
    expect(text).toContain('5bc0b14')
  })

  test('a commit behind flock asks for its fresh hash; one sent to the background with & does not ask for the old HEAD', async () => {
    const io = memoryIo(boundWorld(), { 'log -1 --format=%h %ct %ce %p': `ff9c4ca ${NOW_S} dev@example.com a1b2c3d` })
    const run = (command: string) => actions.postTool({ ...ctx(io), now: NOW_S * 1000, event: { tool: 'shell', command, output: '' } })
    expect((await run('nohup git commit -F m.txt > c.log 2>&1 &')) ?? '').not.toContain('ff9c4ca')
    expect(await run("flock '/w/cola.lock' git commit -q -F m.txt")).toContain('ff9c4ca')
  })

  test('a commit after a cd separated by ; asks for its fresh hash in that worktree', async () => {
    // Traza real (WSL, 2026-12-03): bash -c 'cd <wt> ; git add … ; git commit -q -F … > log 2>&1; git log --oneline -1'.
    const io = memoryIo(boundWorld(), { 'log -1 --format=%h %ct %ce %p': 'ff9c4ca 1700000000 dev@example.com 7477a18' })
    const text = await actions.postTool({ ...ctx(io), now: 1_700_000_008_000,
      event: { tool: 'shell', command: "bash -c 'cd /wt ; git add -- a.ts ; git commit -q -F c.txt > l.log 2>&1; git log --oneline -1'", output: 'ff9c4ca fix: x' } }) // fmt: skip
    expect(text).toContain('ff9c4ca')
  })

  test('a --amend drops the hash it replaced and asks only for the new one', async () => {
    // Traza real (WSL, 2026-12-04): 6c18c10 → --amend → fb94b99; el aviso seguía pidiendo 6c18c10.
    const io = memoryIo(boundWorld(), {
      'log -1 --format=%h %ct %ce %p': 'fb94b99 1700000000 dev@example.com 7695aec',
      'log -g -1 --skip=1 --format=%h': '6c18c10',
    })
    await actions.postTool({ ...ctx(io), now: 1_700_000_000_000,
      event: { tool: 'shell', command: 'git commit -m x', output: '[feat 6c18c10] x' } }) // fmt: skip
    const text = await actions.postTool({ ...ctx(io), now: 1_700_000_005_000,
      event: { tool: 'shell', command: "bash -c 'cd /wt ; git commit --amend -q -F m.txt > l 2>&1'", output: '' } }) // fmt: skip
    expect(text).toContain('fb94b99')
    expect(text).not.toContain('6c18c10')
  })

  test('a commit that a rebase left out of every ref stops being asked for', async () => {
    // Traza real (WSL, 2026-12-23): un fixup (0eeb799) fundido con autosquash; el aviso seguía pidiendo 0eeb799.
    const git: Record<string, string> = {}
    const io = memoryIo(boundWorld(), git)
    const commit = (sha: string) =>
      actions.postTool({ ...ctx(io), event: { tool: 'shell', command: 'git commit -m x', output: `[feat ${sha}] x` } })
    expect(await commit('0eeb799')).toContain('0eeb799')
    git['rev-list 0eeb799 3952050 --not --all'] = '0eeb79900c1d5f0b3a2e4d6c8b7a9f1e2d3c4b5a'
    const text = await commit('3952050')
    expect(text).toContain('3952050')
    expect(text).not.toContain('0eeb799')
    expect(await actions.prompt(ctx(io))).not.toContain('0eeb799')
  })

  test('a commit that failed in a worktree fresh from origin/dev does not ask for the PR merge GitHub made', async () => {
    // Traza real (WSL, 2026-12-03): salida redirigida, EXIT=1, HEAD = merge del PR de hace 4 min.
    const io = memoryIo(boundWorld(), { 'log -1 --format=%h %ct %ce %p': '8284ad6 1700000000 noreply@github.com 87a5694 c95c85c' })
    const text = await actions.postTool({ ...ctx(io), now: 1_700_000_240_000,
      event: { tool: 'shell', command: 'git commit -F msg.txt > log 2>&1; echo EXIT=$?', output: 'EXIT=1' } }) // fmt: skip
    expect(text ?? '').not.toContain('8284ad6')
  })
  test('a commit asks for its hash until PROGRESS.md names it', async () => {
    const files = boundWorld()
    const io = memoryIo(files)
    const text = await actions.postTool({ ...ctx(io), event: { tool: 'shell', command: 'git commit -m x', output: '[main abc1234] x\n 1 file changed' } })
    expect(text).toContain('abc1234')
    expect(await actions.prompt(ctx(io))).toContain('abc1234')
    files[`${ROOT}/tmp/handoff/012-x/PROGRESS.md`] = `${PENDING}Done: abc1234\n`
    expect(await actions.prompt(ctx(io))).toBeNull()
  })

  test('a PROGRESS.md written through apply_patch with a long status line is named', async () => {
    const files = boundWorld(`${PENDING}Current: ${'x'.repeat(200)}\n`)
    const text = await actions.postTool({ ...ctx(memoryIo(files)), event: { tool: 'write', paths: ['tmp/handoff/012-x/PROGRESS.md'] } })
    expect(text).toContain('Current')
  })

  test('a PROGRESS.md written outside the cwd checkout is checked against its own link', async () => {
    const path = '/otro/tmp/handoff/vigilancia/PROGRESS.md'
    const files: Record<string, string> = { [path]: PENDING }
    const io = memoryIo(files, { '/otro::rev-parse --show-toplevel': '/otro' })
    const write = () => actions.postTool({ ...ctx(io), event: { tool: 'write', paths: [path] } })
    expect(await write()).toContain(`/otro/tmp/handoff/.sessions/${SESSION}`)
    files[`/otro/tmp/handoff/.sessions/${SESSION}`] = 'vigilancia\n'
    expect(await write()).toBeNull()
  })

  test('a PROGRESS.md written under a worktree is a copy: the notice points to the main checkout', async () => {
    const wt = `${ROOT}-wt`
    const files = boundWorld()
    const io = memoryIo(files, {
      [`${wt}::rev-parse --show-toplevel`]: wt,
      [`${wt}::rev-parse --path-format=absolute --git-common-dir`]: `${ROOT}/.git`,
    })
    const text = await actions.postTool({ ...ctx(io), event: { tool: 'write', paths: [`${wt}/tmp/handoff/012-x/PROGRESS.md`] } })
    expect(text).toContain(`${ROOT}/tmp/handoff/012-x/PROGRESS.md`)
    expect(text).not.toContain('.sessions')
  })

  test('patch paths', () => {
    expect(patchPaths('*** Begin Patch\n*** Add File: a.md\n+x\n*** Update File: b.md\n*** Move to: c.md\n*** End Patch'))
      .toEqual(['a.md', 'b.md', 'c.md'])
  })
})

describe('question tool and session start', () => {
  test('the question is denied while a spec runs', async () => {
    const io = memoryIo(boundWorld(PENDING, { [`${ROOT}/docs/specs/012-x/README.md`]: '# spec' }))
    expect(await actions.askQuestion(ctx(io))).toContain('Con una spec en ejecución')
    expect(await actions.askQuestion(ctx(memoryIo(boundWorld())))).toBeNull()
  })

  test('codex gets a compact handoff when the whole one does not fit', async () => {
    const io = memoryIo(boundWorld(PENDING, { [`${ROOT}/tmp/handoff/012-x/NOTES.md`]: 'n'.repeat(20_000) }))
    const text = (await actions.sessionStart({ ...ctx(io), source: 'startup' }))!
    expect(text.length).toBeLessThanOrEqual(actions.CODEX_BUDGET)
    expect(text).toContain('Lee ahora')
  })

  test('the write tools are named per host', async () => {
    const io = memoryIo(boundWorld())
    expect(await actions.sessionStart({ ...ctx(io), source: 'startup' })).toContain('apply_patch')
    expect(await actions.sessionStart({ ...ctx(io, 'antigravity'), source: 'startup' })).toContain('write_file o edit_file')
  })

  test('antigravity reminds on every invocation after the first, within its budget', async () => {
    const io = memoryIo(boundWorld())
    expect(await actions.reminder({ ...ctx(io, 'antigravity'), invocation: 0 })).toBeNull()
    const text = (await actions.reminder({ ...ctx(io, 'antigravity'), invocation: 3 }))!
    expect(text).toContain('commit group 2')
    expect(text.length).toBeLessThanOrEqual(actions.REMINDER_MAX)
  })
})

describe('emission contracts (H-01)', () => {
  test('codex', () => {
    expect(JSON.parse(emit('codex', 'stop', null))).toEqual({})
    expect(Object.keys(JSON.parse(emit('codex', 'stop', 'x')))).toEqual(['decision', 'reason'])
    expect(emit('codex', 'prompt', null)).toBe('')
    expect(Object.keys(JSON.parse(emit('codex', 'post-tool', 'x')).hookSpecificOutput)).toEqual(['hookEventName', 'additionalContext'])
    expect(JSON.parse(emit('codex', 'ask-question', 'x')).hookSpecificOutput.permissionDecision).toBe('deny')
  })

  test('antigravity', () => {
    expect(JSON.parse(emit('antigravity', 'stop', 'x'))).toEqual({ decision: 'continue', reason: 'x' })
    expect(JSON.parse(emit('antigravity', 'ask-question', null))).toEqual({ decision: 'allow' })
    expect(JSON.parse(emit('antigravity', 'session-start', 'x'))).toEqual({ injectSteps: [{ systemMessage: 'x' }] })
  })
})

describe('real fixtures', () => {
  const dir = path.join(import.meta.dir, '..', 'fixtures')
  const cases: Array<[string, 'codex' | 'antigravity', string]> = []
  for (const host of ['codex', 'antigravity'] as const) {
    for (const os of readdirSync(path.join(dir, host))) {
      for (const version of readdirSync(path.join(dir, host, os))) {
        for (const file of readdirSync(path.join(dir, host, os, version))) cases.push([path.join(dir, host, os, version, file), host, file])
      }
    }
  }
  const eventOf = (file: string) =>
    file.startsWith('SessionStart') ? 'session-start' : file.startsWith('Stop') ? 'stop' : file.startsWith('UserPromptSubmit')
      ? 'prompt' : file.startsWith('PostToolUse') ? 'post-tool' : file.startsWith('PreInvocation') ? 'pre-invocation' : 'ask-question' // fmt: skip

  for (const [file, host, name] of cases) {
    test(`${host} ${name}`, async () => {
      const raw = JSON.parse(readFileSync(file, 'utf8')).stdin
      const out = await handle(host, eventOf(name) as never, raw, memoryIo({}))
      if (out) expect(() => JSON.parse(out)).not.toThrow()
      if (host === 'codex' && name.startsWith('Stop')) expect(out).not.toBe('')
    })
  }
})

describe('límite de uso (Codex)', () => {
  const ROLLOUT = '/codex/sessions/rollout-1.jsonl'
  const event = (primary: number, resets = 1_795_543_805) =>
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: {
      primary: { used_percent: primary, window_minutes: 300, resets_at: resets },
      secondary: { used_percent: 31, window_minutes: 10080, resets_at: 1_796_040_520 } } } }) // fmt: skip
  const withTail = (files: Record<string, string>): Io => ({ ...memoryIo(files), tail: async p => files[p] ?? null })
  const codex = (io: Io) => ({ ...ctx(io), transcript: ROLLOUT, now: 1_795_540_000_000 })
  const shell = { tool: 'shell' as const, command: 'ls', output: '' }

  test('avisa una vez al 90 % y al 98 % pide el cierre sin prometer compactar; Stop retiene una vez y suelta', async () => {
    const files = boundWorld(PENDING, { [ROLLOUT]: event(91) })
    const io = withTail(files)
    expect(await actions.postTool({ ...codex(io), event: shell })).toContain('Límite de 5 horas al 91 %')
    expect(await actions.postTool({ ...codex(io), event: shell })).toBeNull()
    files[ROLLOUT] += `\n${event(98)}\n`
    const told = await actions.postTool({ ...codex(io), event: shell })
    expect(told).toContain('Límite de 5 horas al 98 %')
    expect(told).toContain('PROGRESS.md de 012-x')
    expect(told).toContain('El usuario retoma')
    expect(told).not.toContain('El plugin compacta')
    const held = await actions.stop({ ...codex(io), active: false, turn: 't1' })
    expect(held).toContain('no cambió desde el aviso')
    // The pending Next step does not hold the turn: the limit lets it end.
    expect(await actions.stop({ ...codex(io), active: false, turn: 't2', now: 1_795_540_100_000 })).toBeNull()
    expect(files[`${ROOT}/tmp/handoff/.log/events.jsonl`]).toContain('"reason":"usage-limit"')
  })

  test('sin handoff, al 98 % el primer Stop pide crearlo y el siguiente suelta', async () => {
    const files: Record<string, string> = { [ROLLOUT]: event(99) }
    const io = withTail(files)
    expect(await actions.stop({ ...codex(io), active: false, turn: 't1' })).toContain(`.sessions/${SESSION}`)
    expect(await actions.stop({ ...codex(io), active: false, turn: 't2', now: 1_795_540_100_000 })).toBeNull()
  })

  test('tras el reinicio del límite el Stop vuelve a pedir el Next step', async () => {
    const files = boundWorld(PENDING, { [ROLLOUT]: event(98) })
    const io = withTail(files)
    await actions.postTool({ ...codex(io), event: shell })
    files[ROLLOUT] += `\n${event(2, 1_795_561_805)}\n`
    expect(await actions.stop({ ...codex(io), active: false, turn: 't1' })).toContain('no terminó')
  })

  test('sin transcript_path (Antigravity) no hay aviso de límite', async () => {
    const io = withTail(boundWorld(PENDING, { [ROLLOUT]: event(99) }))
    expect(await actions.postTool({ ...ctx(io, 'antigravity'), event: shell })).toBeNull()
  })

  test('handle de Codex lee transcript_path del stdin', async () => {
    const files = boundWorld(PENDING, { [ROLLOUT]: event(99) })
    const out = await handle('codex', 'post-tool', { session_id: SESSION, cwd: ROOT, transcript_path: ROLLOUT,
      tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: '' }, withTail(files)) // fmt: skip
    expect(JSON.parse(out).hookSpecificOutput.additionalContext).toContain('Límite de 5 horas al 99 %')
  })
})
