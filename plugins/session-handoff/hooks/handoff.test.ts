import { expect, test } from 'claude-code/testing'
import { USER_WAIT, badStatusText, BATCH_TEXT, isBackgroundCommit, gapsText, unboundWriteText, blockedForUser, isAmend, withoutReplaced, boundMessage, commitDir, commitHash, freshCommit, DEFAULT_BLOCK_REASONS, isCommit,
  missingHashes, pendingText, HEADER, MAX_BLOCKS, MAX_WAITS, QUICK_STOP_MS, missing, parseConfig,
  progressFields, PROGRESS_MAX_LINES, sizeText, STALE_MS, staleCheck, stopDecision, tooLong, unboundMessage, WRITE_TEXT } from './handoff' // fmt: skip

const PENDING = 'Status: in-progress\nPhase: implementation\nNext step: commit group 2\n'
const defaults = parseConfig(null)

test('reads the status lines, bulleted or bold, and splits the status reason', () => {
  expect(progressFields('- **Status:** blocked — cost: cloud GPU\nPhase: nope\nNext step: x')).toEqual({
    status: 'blocked',
    reason: 'cost: cloud GPU',
    next_step: 'x',
  })
  expect(progressFields(PENDING).phase).toBe('implementation')
  expect(missing(progressFields(PENDING))).toEqual(['Done', 'Current', 'Remaining', 'ETA'])
})

test('a phase followed by a note is still that phase', () => {
  expect(progressFields('Phase: external-wait (reintento commit ciclo 3, PID 2499229)').phase).toBe('external-wait')
  expect(progressFields('Phase: Verification — batería 2').phase).toBe('verification')
  expect(progressFields('Phase: external-waiting').phase).toBeUndefined()
  const wait = 'Status: in-progress\nPhase: external-wait (commit en segundo plano)\nNext step: ciclo 4\n'
  expect(stopDecision(wait, null, 'w', defaults)).toEqual({ release: 'external-wait', waits: 1 })
})

test('the config falls back field by field to the defaults', () => {
  expect(defaults.blockReasons).toEqual(DEFAULT_BLOCK_REASONS)
  expect(defaults.specsDir).toBe('docs/specs')
  expect(parseConfig('not json').context).toEqual([])
  const c = parseConfig('{"blockReasons": {"taste": "solo el oído del usuario"}, "context": ["GPU: one model"], "specsDir": "plans/"}')
  expect(Object.keys(c.blockReasons)).toEqual(['taste'])
  expect(c.context).toEqual(['GPU: one model'])
  expect(c.specsDir).toBe('plans')
  expect(parseConfig('{"blockReasons": {"x": 3}}').blockReasons).toEqual(DEFAULT_BLOCK_REASONS)
})

test('only a block reason of the project lets the work stop', () => {
  const taste = parseConfig('{"blockReasons": {"taste": "elegir entre audios"}}')
  expect(blockedForUser({ status: 'blocked', reason: 'taste: pick a take' }, taste)).toBe(true)
  expect(blockedForUser({ status: 'blocked', reason: 'cost: money' }, taste)).toBe(false)
  expect(blockedForUser({ status: 'blocked', reason: 'cost: money' }, defaults)).toBe(true)
  expect(blockedForUser({ status: 'in-progress' }, defaults)).toBe(false)
})

test('a status line over 120 characters is named', () => {
  expect(tooLong({ status: 'in-progress', current: 'x'.repeat(130) })).toEqual(['Current'])
  expect(tooLong(progressFields(PENDING))).toEqual([])
})

test('a phase note counts toward the line: only the leading word is the phase, the whole line is measured', () => {
  const long = progressFields(`Phase: external-wait (revisión visual: ${'revisadas 36 de 47; '.repeat(8)})`)
  expect(long.phase).toBe('external-wait')
  expect(tooLong(long)).toEqual(['Phase'])
  expect(tooLong(progressFields('Phase: external-wait (reintento commit ciclo 3, PID 2499229)'))).toEqual([])
})

test('Stop blocks up to the cap while the next step is pending, then lets the turn end', () => {
  let previous: { text: string; blocks: number } | null = null
  for (let i = 1; i <= MAX_BLOCKS; i++) {
    const d = stopDecision(PENDING, previous, 'w', defaults)
    expect('block' in d && d.blocks).toBe(i)
    previous = { text: PENDING, blocks: i }
  }
  expect(stopDecision(PENDING, previous, 'w', defaults)).toEqual({ release: 'cap' })
  expect(stopDecision(`${PENDING}Done: more`, previous, 'w', defaults)).toHaveProperty('blocks', 1)
})

test('Stop lets the turn end on done, a user block, external-wait or no next step', () => {
  expect(stopDecision('Status: done\nNext step: x', null, 'w', defaults)).toEqual({ release: 'done' })
  expect(stopDecision('Status: blocked — credentials: token\nNext step: x', null, 'w', defaults)).toEqual({
    release: 'blocked',
  })
  expect(stopDecision('Status: in-progress\nPhase: external-wait\nNext step: CI', null, 'w', defaults)).toEqual({
    release: 'external-wait',
    waits: 1,
  })
  expect(stopDecision('Status: in-progress', null, 'w', defaults)).toEqual({ release: 'no-step' })
  const decide = stopDecision('Status: blocked — no sé qué módulo usar\nNext step: x', null, 'w', defaults)
  expect('block' in decide && decide.block).toContain('la elección es tuya')
})

test('a quick stop after a block counts toward the cap even if PROGRESS.md was touched', () => {
  const t0 = 1_000_000
  let previous: { text: string; blocks: number; at?: number } | null = null
  let text = PENDING
  for (let i = 1; i <= MAX_BLOCKS; i++) {
    const d = stopDecision(text, previous, 'w', defaults, t0 + i * 12_000)
    expect('block' in d && d.blocks).toBe(i)
    previous = { text, blocks: i, at: t0 + i * 12_000 }
    text = `${text}Current: touched ${i}\n`
  }
  expect(stopDecision(text, previous, 'w', defaults, t0 + 50_000)).toEqual({ release: 'cap' })
  const later = stopDecision(text, previous, 'w', defaults, t0 + 36_000 + QUICK_STOP_MS + 1)
  expect(later).toHaveProperty('blocks', 1)
  const first = stopDecision(PENDING, null, 'w', defaults)
  expect('block' in first && first.block).toContain('external-wait')
})

test('a quick stop counted after PROGRESS.md changed says so, not "sin cambios"', () => {
  // Seen 2026-12-16: the agent noted a hash and was told "Parada 3 de 3 sin cambios en PROGRESS.md".
  const t0 = 1_000_000
  const previous = { text: PENDING, blocks: 2, at: t0 }
  const d = stopDecision(`${PENDING}Done: x (abc1234)\n`, previous, 'w', defaults, t0 + 10_000)
  expect('block' in d && d.block).toContain('seguida')
  expect('block' in d && d.block).not.toContain('sin cambios')
  const same = stopDecision(PENDING, previous, 'w', defaults, t0 + 10_000)
  expect('block' in same && same.block).toContain('sin cambios en PROGRESS.md')
})

test('an external-wait that waits on the user or names a block asks once to find a way around it', () => {
  // Seen 2026-12-05: `Phase: external-wait (verificación en dev bloqueada por DOMAIN de test …)` sat 2.5 h; a new
  // session solved it alone in minutes with a separate worktree.
  // Seen 2026-12-27: a deploy already confirmed was pushed three times in 3 min as if it waited on the user
  for (const note of ['60433: deploy de 91f8f88c, confirmado 09:11', 'PR 187 aprobado, en merge', 'orden decidida; corre el lote']) {
    expect(USER_WAIT.test(note)).toBe(false)
  }
  for (const note of ['espera confirmación', 'falta que confirme', 'por aprobar', 'por decidir', 'que alguien lo apruebe']) {
    expect(USER_WAIT.test(note)).toBe(true)
  }
  for (const note of ['verificación en dev bloqueada por DOMAIN de test', 'el usuario revisa el artifact', 'espera decisión']) {
    const text = `Status: in-progress\nPhase: external-wait (${note})\nNext step: verificar en dev\n`
    const first = stopDecision(text, null, 'w', defaults)
    expect('block' in first && first.block).toContain('otra vía')
    expect(first).toHaveProperty('waits', 1)
    expect(stopDecision(text, { text, blocks: 0, waits: 1 }, 'w', defaults)).toEqual({ release: 'external-wait', waits: 2 })
  }
  for (const note of ['próximo ciclo ~15:42 UTC', 'siguiente ciclo de revisión', 'commit en segundo plano']) {
    const text = `Status: in-progress\nPhase: external-wait (${note})\nNext step: x\n`
    expect(stopDecision(text, null, 'w', defaults)).toEqual({ release: 'external-wait', waits: 1 })
  }
})

test('external-wait with PROGRESS.md unchanged asks once to recheck the wait, then lets it wait again', () => {
  const WAIT = 'Status: in-progress\nPhase: external-wait\nNext step: api-record\n'
  let previous: { text: string; blocks: number; waits?: number } | null = null
  for (let i = 1; i < MAX_WAITS; i++) {
    const d = stopDecision(WAIT, previous, 'w', defaults)
    expect(d).toEqual({ release: 'external-wait', waits: i })
    previous = { text: WAIT, blocks: 0, waits: i }
  }
  const recheck = stopDecision(WAIT, previous, 'w', defaults)
  expect('block' in recheck && recheck.block).toContain('comprueba ahora')
  expect(recheck).toHaveProperty('waits', 0)
  previous = { text: WAIT, blocks: 0, waits: 0 }
  expect(stopDecision(WAIT, previous, 'w', defaults)).toEqual({ release: 'external-wait', waits: 1 })
  const changed = stopDecision(`${WAIT}Done: checked 14:10`, { text: WAIT, blocks: 0, waits: MAX_WAITS - 1 }, 'w', defaults)
  expect(changed).toEqual({ release: 'external-wait', waits: 1 })
})

test('the bound message carries the files, the project context and the spec', () => {
  const c = parseConfig('{"context": ["Turno de la GPU: un modelo a la vez."]}')
  const text = boundMessage(
    { work: '012-x', folder: '/r/tmp/handoff/012-x', branch: 'feature/012-x', source: 'compact',
      spec: 'docs/specs/012-x', files: { 'PROGRESS.md': PENDING } }, // fmt: skip
    c,
  )
  expect(text.startsWith(`${HEADER}012-x`)).toBe(true)
  expect(text).toContain('Turno de la GPU')
  expect(text).toContain('Spec: docs/specs/012-x/.')
  expect(text).toContain('--- PROGRESS.md ---')
  expect(text).toContain('DECISIONS.md: falta')
  expect(text).toContain('Fase implementation')
})

test('a long DECISIONS.md or NOTES.md keeps its newest end; PROGRESS.md keeps its top', () => {
  // Seen 2026-12-12: a 14k DECISIONS.md written oldest first lost D-23..D-27 (the current spec's) after a compaction.
  const decisions = `# Decisiones\n${Array.from({ length: 80 }, (_, i) => `- **D-${i + 1}.** ${'x'.repeat(100)}`).join('\n')}\n`
  const progress = `${PENDING}${'- detalle\n'.repeat(900)}`
  const text = boundMessage(
    { work: 'w', folder: '/r/tmp/handoff/w', branch: 'b', source: 'compact', spec: null,
      files: { 'PROGRESS.md': progress, 'DECISIONS.md': decisions, 'NOTES.md': decisions } }, // fmt: skip
    defaults,
  )
  const part = (name: string) => text.split(`--- ${name} ---\n`)[1]!.split('\n--- ')[0]!
  expect(part('DECISIONS.md')).toContain('D-80.')
  expect(part('DECISIONS.md')).not.toContain('D-1.')
  expect(part('DECISIONS.md')).toContain('lee DECISIONS.md completo')
  expect(part('NOTES.md')).toContain('D-80.')
  expect(part('PROGRESS.md').startsWith('Status: in-progress')).toBe(true)
})

test('a next step that ends in a period is not followed by a second one', () => {
  // Seen 2026-12-14: «…luego PR a dev.. Los avisos de tokens…»
  const p = 'Status: in-progress\nPhase: implementation\nNext step: luego PR a dev.\n'
  const d = stopDecision(p, null, 'w', defaults)
  expect('block' in d && d.block).toContain('luego PR a dev. Los avisos')
  const r = stopDecision('Status: in-progress\nPhase: external-wait (ci)\nNext step: ver la CI.\n', { text: 'x', blocks: 0, waits: 0 }, 'w', defaults)
  expect(JSON.stringify(r)).not.toContain('..')
})

test('a stop the user asked for, named user-stop in Current, lets the turn end', () => {
  // Seen 2026-12-14: the user stopped the run and asked to keep Status in-progress; Stop pushed it on 6 times.
  const p = 'Status: in-progress\nPhase: verification\nCurrent: parado por user-stop (pedido del usuario)\nNext step: push\n'
  expect(stopDecision(p, null, 'w', defaults)).toEqual({ release: 'user-stop' })
  const other = parseConfig('{"blockReasons": {"cost": "dinero"}}')
  expect('block' in stopDecision(p, null, 'w', other)).toBe(true)
  expect('block' in stopDecision(p.replace('user-stop', 'el usuario'), null, 'w', defaults)).toBe(true)
})

test('the first two stop notices say how to keep in-progress after a user stop', () => {
  // Seen 2026-12-17: the user stopped a batch; the notices only offered `Status: blocked — user-stop`, the agent took
  // it and the user then had to ask for a prompt to set it back to in-progress.
  const first = stopDecision(PENDING, null, 'w', defaults)
  const second = stopDecision(PENDING, { text: PENDING, blocks: 1 }, 'w', defaults)
  for (const d of [first, second]) expect('block' in d && d.block).toContain('anota `user-stop` en Current')
  const other = parseConfig('{"blockReasons": {"cost": "dinero"}}')
  const plain = stopDecision(PENDING, null, 'w', other)
  expect('block' in plain && plain.block).not.toContain('user-stop')
})

test('a done work only gets the closing, the project one if it sets it', () => {
  const b = { work: 'w', folder: '/r/tmp/handoff/w', branch: 'b', source: 'startup', spec: null,
    files: { 'PROGRESS.md': 'Status: done' } } // fmt: skip
  expect(boundMessage(b, defaults)).toContain('solo queda el cierre')
  expect(boundMessage(b, parseConfig('{"closing": "Corre worktree close."}'))).toContain('Corre worktree close.')
  expect(boundMessage(b, defaults)).not.toContain('--- PROGRESS.md ---')
})

test('the unbound message gives the session id and lists the active works', () => {
  const text = unboundMessage('s1', '/r/tmp/handoff', 'compact', [['other', 'step 3']], defaults)
  expect(text).toContain('/r/tmp/handoff/.sessions/s1')
  expect(text).toContain('- other: step 3')
  expect(text).toContain('resumida')
})

test('a commit is detected in a compound command and its hash read from the output', () => {
  expect(isCommit('cd ../wt && git add -A && git commit -q -F - <<EOF')).toBe(true)
  expect(isCommit('git -C ../wt commit -m "x"')).toBe(true)
  expect([isCommit('git log -1'), isCommit('echo "git commit"'), isCommit('git commit --help')]).toEqual([false, false, false])
  // Seen 2026-11-21: a script whose text names a commit is not a commit
  expect(isCommit("python - <<'EOF'\nrun('cd /d/a && git commit -q -m y')\nEOF")).toBe(false)
  expect(isCommit('printf "%s" "x && git commit -m y" > f')).toBe(false)
  expect(isCommit("git add x && git commit -m 'a && b' <<EOF\nbody\nEOF")).toBe(true)
  expect(commitHash('[chore/003-x 70ff3be] chore: y\n 2 files changed')).toBe('70ff3be')
  expect(commitHash('')).toBeNull()
})

test('the reminder lists every hash PROGRESS.md lacks and stays quiet once all are there', () => {
  expect(missingHashes(['abc1234', '70ff3be', '70ff3be', ''], 'Done: 001 (abc1234)')).toEqual(['70ff3be'])
  expect(pendingText('lote', ['70ff3be', 'a233899'])).toContain('70ff3be, a233899')
  expect(pendingText('lote', [])).toBeNull()
})

test('the commit runs where its git -C or cd points, Git Bash paths included', () => {
  expect(commitDir('cd /d/Users/x/wt && git add -A && git commit -q -m y', 'D:/r')).toBe('D:/Users/x/wt')
  expect(commitDir('git -C "../wt" commit -m y', 'D:/r')).toBe('D:/r/../wt')
  expect(commitDir('git commit -m y', 'D:/r')).toBe('D:/r')
  // Seen 2026-11-21: with two `cd`, the first one was taken and the reminder asked for another checkout's HEAD
  expect(commitDir('cd /d/a && git fetch -q && cd ../b && git add x && git commit -q -m y', 'D:/r')).toBe('D:/a/../b')
  expect(commitDir('cd /d/a && cd /d/b && git commit -m y', 'D:/r')).toBe('D:/b')
  expect(commitDir('cd /d/a && git commit -m y && cd /d/b', 'D:/r')).toBe('D:/a')
  // Seen 2026-12-27: a `cd` on a new line was not followed, and the reminder asked for the HEAD of a scratch copy
  expect(commitDir('cp x /d/a/x; cd /d/a && bun test; git checkout -q x\ncd /d/b && git add -A && git commit -q -m y', 'D:/r')).toBe('D:/b')
  expect(commitDir('cd /d/a\ngit commit -q -m y', 'D:/r')).toBe('D:/a')
})

test('a batch ends only after its last spec, and done always deletes the handoff', () => {
  const b = { work: 'lote', folder: 'R/tmp/handoff/lote', branch: 'x', source: 'startup', spec: null, files: {} }
  expect(boundMessage({ ...b, files: { 'PROGRESS.md': PENDING } }, defaults)).toContain(BATCH_TEXT)
  const done = boundMessage({ ...b, files: { 'PROGRESS.md': 'Status: done' } }, parseConfig('{"closing": "Cierra."}'))
  expect(done).toContain('Cierra. Después borra R/tmp/handoff/lote/')
})

test('a project phase text replaces the default one, and the writing rules ride along', () => {
  const c = parseConfig('{"phases": {"verification": "Corre 03-verificacion-final.md", "nope": "x", "closing": 3}}')
  expect(c.phases).toEqual({ verification: 'Corre 03-verificacion-final.md' })
  expect(defaults.phases).toEqual({})
  const b = { work: 'w', folder: 'tmp/handoff/w', branch: 'b', source: 'startup', spec: null, files: {} }
  const text = boundMessage({ ...b, files: { 'PROGRESS.md': 'Status: in-progress\nPhase: verification\nNext step: x' } }, c)
  expect(text).toContain('Corre 03-verificacion-final.md')
  expect(text).toContain(WRITE_TEXT)
  expect(unboundMessage('s', 'tmp/handoff', 'startup', [], defaults)).toContain(WRITE_TEXT)
})

test('git log -1 counts as the commit that just ran only while it is fresh', () => {
  const now = 1_700_000_000_000
  expect(freshCommit('abc1234 1700000000', now)).toBe('abc1234')
  expect(freshCommit('abc1234 1699999500', now)).toBe('abc1234')
  expect(freshCommit('9883811 1699990000', now)).toBeNull() // HEAD viejo: el commit falló en un hook
  expect(freshCommit('', now)).toBeNull()
  expect(freshCommit('abc1234', now)).toBeNull()
})

test('un commit dentro de bash -c cuenta como commit y su cd manda', () => {
  // Traza real (WSL, 2026-12-03): el agente envolvió el commit en bash -c con la salida redirigida y el hook no lo vio.
  const wrapped = "bash -c 'cd /home/x/wt && git commit -F tmp/commit-fix.txt > tmp/log 2>&1; echo rc=$?'"
  expect(isCommit(wrapped)).toBe(true)
  expect(commitDir(wrapped, '/home/main')).toBe('/home/x/wt')
  expect(isCommit("cd /home/x/wt && bash -c 'git commit --amend -F m.txt'")).toBe(true)
  expect(commitDir("cd /home/x/wt && bash -c 'git commit --amend -F m.txt'", '/home/main')).toBe('/home/x/wt')
  expect(isCommit("sh -c \"git commit -m x\"")).toBe(true)
  expect(isCommit("bash -c 'git log -1'")).toBe(false)
  expect(isCommit("echo 'git commit -m x'")).toBe(false)
})

test('un git -C con la ruta entre comillas también es un commit', () => {
  // Seen 2026-12-05: two commits made as `git -C '<worktree>' commit -F … > '<worktree>'/tmp/x.log 2>&1` got no reminder.
  const single = "git -C '/w/x' commit -F '/w/x/tmp/m.txt' > '/w/x'/tmp/p.log 2>&1"
  const double = 'git -C "/w/x y" commit -m a'
  expect(isCommit(single)).toBe(true)
  expect(isCommit(double)).toBe(true)
  expect(commitDir(single, '/cwd').replace(/\\/g, '/')).toMatch(/\/x$/)
  expect(isCommit("git -C '/w/x' log -1")).toBe(false)
})

test('un commit con nohup, time o flock delante también es un commit, y con & final corre en segundo plano', () => {
  // Trazas reales (WSL, 2026-12-24): el commit salió con nohup y & porque el pre-commit tarda; otra sesión lo hace con flock.
  const nohup = "git add a.ts && nohup git commit -F - > tmp/c.log 2>&1 <<'EOF' &\nfix: x\n\n- y\nEOF\necho \"pid=$!\""
  const flock = "cd '/home/x/wt' && git add -A && flock '/w/main/tmp/cola.lock' git commit -F tmp/m.txt > tmp/c.log 2>&1; echo $?"
  expect(isCommit(nohup)).toBe(true)
  expect(isBackgroundCommit(nohup)).toBe(true)
  expect(isCommit(flock)).toBe(true)
  expect(commitDir(flock, '/home/main')).toBe('/home/x/wt')
  expect(isBackgroundCommit(flock)).toBe(false)
  expect(isCommit('time git commit -m x')).toBe(true)
  expect(isCommit('flock -w 600 /w/l git commit -m x')).toBe(true)
  expect(isCommit('nohup git push')).toBe(false)
  expect(isBackgroundCommit('git commit -m "a & b" && git push')).toBe(false)
  expect(isBackgroundCommit('git commit -m x &> l; sleep 5 &')).toBe(false)
  expect(isBackgroundCommit("bash -c 'cd /w && git commit -q -F m.txt > l 2>&1' &")).toBe(true)
})

test('un commit con nice o variables de entorno delante también es un commit', () => {
  // Trazas reales (WSL, 2026-12-26): con la máquina cargada, las sesiones bajan la prioridad del pre-commit.
  const nice = "cd '/home/x/wt' && git add -A && nice -n 5 git commit -q -F tmp/m.txt > tmp/c.log 2>&1; echo $?"
  expect(isCommit('nice git commit -F tmp/m.txt')).toBe(true)
  expect(isCommit(nice)).toBe(true)
  expect(commitDir(nice, '/home/main')).toBe('/home/x/wt')
  expect(isCommit('CARGO_BUILD_JOBS=4 nice -n 19 git commit -m x')).toBe(true)
  expect(isCommit("GIT_EDITOR='true x' git commit --amend")).toBe(true)
  expect(isAmend('GIT_EDITOR=true git commit --amend')).toBe(true)
  expect(isBackgroundCommit('nohup nice -n 10 git commit -F m > l 2>&1 &')).toBe(true)
  expect(isCommit('nice -n 5 git push')).toBe(false)
  expect(isCommit('nice bun test commit')).toBe(false)
})

test('un commit pasado a un script envoltorio o dentro de { } también es un commit', () => {
  // Trazas reales (WSL, 2026-12-26): el envoltorio fija la hora o el candado y ejecuta el git commit que recibe.
  const group = "cd /home/x/wt; { nice sh /w/main/tmp/con-hora.sh git commit -F tmp/m.txt -- a.ts > tmp/c.log 2>&1; c=$?; tail -4 tmp/c.log; }"
  expect(isCommit(group)).toBe(true)
  expect(commitDir(group, '/home/main')).toBe('/home/x/wt')
  expect(isCommit("git diff a.ts; nice sh '/w/con hora.sh' git commit -F m > l 2>&1; echo $?")).toBe(true)
  expect(isCommit('git add -A && bash tmp/cola.sh git commit -m x')).toBe(true)
  expect(isCommit('if git diff --quiet; then git commit -m x; fi')).toBe(true)
  expect(isCommit('sh tmp/cola.sh git push')).toBe(false)
  expect(isCommit('sh tmp/commits.sh')).toBe(false)
  expect(isCommit('sh -n tmp/cola.sh')).toBe(false)
})

test('un commit con taskset, env, ( ) o una ruta mitad entre comillas también es un commit', () => {
  // Trazas reales (WSL, 2026-12-27): unos 40 commits en 14 días sin aviso por estas formas.
  const taskset = "cd '/home/main' && cd '/home/x/wt' && git add -A docs && nice -n 19 taskset -c 4-7 git commit -q -m 'fix: x' > /w/k.log 2>&1; echo \"salida $?\""
  expect(isCommit(taskset)).toBe(true)
  expect(commitDir(taskset, '/cwd')).toBe('/home/x/wt')
  expect(isCommit('taskset -c 0-3 nice -n 19 env CARGO_BUILD_JOBS=4 git commit -m x')).toBe(true)
  expect(isCommit("cd /w && (nice -n 5 git commit -q -F m.txt > c.log 2>&1; echo $?)")).toBe(true)
  expect(isBackgroundCommit('(git commit -m x > c.log 2>&1) &')).toBe(true)
  expect(isCommit("flock '/w/main'/tmp/cola.lock git commit --no-edit")).toBe(true)
  expect(isCommit("nice sh '/w/main'/tmp/con-hora.sh git commit -m x")).toBe(true)
  expect(isCommit('taskset -c 0-3 git push')).toBe(false)
  expect(isCommit('T1=$(git write-tree); git commit-tree $T1 -m tmp')).toBe(false)
  expect(isCommit('while pgrep -f "git commit -F m.txt"; do sleep 5; done')).toBe(false)
})

test('un cd separado con ; también marca dónde corrió el commit', () => {
  // Traza real (WSL, 2026-12-03): bash -c 'cd <wt> ; git reset -q ; git add … ; git commit -q -F … > log 2>&1; …'.
  const real = "bash -c 'cd /home/x/wt ; git reset -q ; git add -- a.ts ; git commit -q -F tmp/c.txt > tmp/l.log 2>&1; echo rc=$? ; git log --oneline -1'"
  expect(isCommit(real)).toBe(true)
  expect(commitDir(real, '/home/main')).toBe('/home/x/wt')
  expect(commitDir('cd /home/x/wt; git commit -m x', '/home/main')).toBe('/home/x/wt')
  expect(commitDir('cd /home/x/wt && cd sub ; git commit -m x', '/home/main')).toBe('/home/x/wt/sub')
  expect(commitDir('git commit -m x ; cd /home/x/wt', '/home/main')).toBe('/home/main')
})

test('un --amend reemplaza el hash anterior: el viejo deja de estar pendiente', () => {
  // Traza real (WSL, 2026-12-04): 6c18c10f se rehízo con --amend como fb94b996; el hook siguió pidiendo 6c18c10f.
  expect(isAmend("bash -c 'cd /wt ; git commit --amend -q -F m.txt > l 2>&1'")).toBe(true)
  expect(isAmend('git commit --amend --no-edit')).toBe(true)
  expect(isAmend('git commit -m "no uses --amend"')).toBe(false)
  expect(isAmend('git commit -m x')).toBe(false)
  expect(withoutReplaced(['6c18c10f', 'abc1234'], '6c18c10')).toEqual(['abc1234'])
  expect(withoutReplaced(['6c18c10', 'abc1234'], '6c18c10f')).toEqual(['abc1234'])
  expect(withoutReplaced(['abc1234'], '')).toEqual(['abc1234'])
})

test('un merge o un commit de GitHub no cuentan como el commit que acaba de correr', () => {
  // Traza real (WSL, 2026-12-03): un git commit falló con la salida redirigida en un worktree recién creado desde
  // origin/dev; su HEAD era el merge del PR que GitHub hizo 4 min antes, y el hook pidió anotarlo.
  const now = 1_700_000_000_000
  expect(freshCommit('8284ad6 1699999800 noreply@github.com 87a5694 c95c85c', now)).toBeNull()
  expect(freshCommit('8284ad6 1699999800 dev@example.com 87a5694 c95c85c', now)).toBeNull()
  expect(freshCommit('5e56964 1699999800 noreply@github.com 87a5694', now)).toBeNull() // squash de GitHub
  expect(freshCommit('28e032b 1699999800 dev@example.com 2e7bef0', now)).toBe('28e032b')
})

test('un PROGRESS.md que no cambia en 45 min de trabajo pide ponerse al día una vez por tramo', () => {
  // Seen 2026-12-06: 2 h 37 min of work, 50 files changed, no commit and PROGRESS.md untouched; a compaction
  // reinjected the stale state.
  const t0 = 1_000_000
  const first = staleCheck(null, PENDING, t0)
  expect(first.nudge).toBe(false)
  expect(staleCheck(first.state, PENDING, t0 + STALE_MS - 1).nudge).toBe(false)
  const due = staleCheck(first.state, PENDING, t0 + STALE_MS)
  expect(due.nudge).toBe(true)
  expect(staleCheck(due.state, PENDING, t0 + STALE_MS + 60_000).nudge).toBe(false)
  expect(staleCheck(due.state, PENDING, t0 + 2 * STALE_MS).nudge).toBe(true)
  // Any change to PROGRESS.md starts the clock over.
  const touched = staleCheck(due.state, `${PENDING}Done: x\n`, t0 + 2 * STALE_MS)
  expect(touched.nudge).toBe(false)
  expect(staleCheck(touched.state, `${PENDING}Done: x\n`, t0 + 2 * STALE_MS + 60_000).nudge).toBe(false)
})

test('editar solo el cuerpo de PROGRESS.md no reinicia el reloj de las líneas de estado', () => {
  // Seen 2026-12-24: the body gained a note every few minutes while Next step still asked for a push already done.
  const first = staleCheck(null, PENDING, 0)
  const body = staleCheck(first.state, `${PENDING}\n## Hecho\n\n- Push y PR abiertos.\n`, STALE_MS - 1)
  expect(body.state.since).toBe(0)
  expect(staleCheck(body.state, `${PENDING}\n## Hecho\n\n- CI en verde.\n`, STALE_MS).nudge).toBe(true)
})

test('una etiqueta con una nota entre paréntesis se lee y se mide igual', () => {
  // Seen 2026-12-24: `Current (sin commit, worktree x): …` hid the field, and its long line drew no warning.
  const long = 'servidor hecho, '.repeat(10)
  const text = `Status: in-progress\nPhase: verification\nCurrent (sin commit, worktree 57-x): ${long}\nNext step (tras el e2e): commit F5\n`
  const fields = progressFields(text)
  expect(fields.current).toBe(long.trim())
  expect(fields.next_step).toBe('commit F5')
  expect(tooLong(fields)).toEqual(['Current'])
})

test('una espera, un bloqueo o un trabajo terminado no piden ponerse al día', () => {
  for (const text of ['Status: in-progress\nPhase: external-wait (CI)\nNext step: x\n', 'Status: done\n',
    'Status: blocked — cost: x\nNext step: x\n']) {
    const first = staleCheck(null, text, 0)
    expect(staleCheck(first.state, text, STALE_MS * 3).nudge).toBe(false)
  }
})

test('un PROGRESS.md de más de 150 líneas pide resumirse; el proyecto puede cambiar el máximo', () => {
  // Seen 2026-12-07: batch handoffs of 135 to 534 lines; each compaction reinjected all of them.
  const lines = (n: number) => `${PENDING}${'Done: x\n'.repeat(n - 3)}`
  expect(sizeText(lines(PROGRESS_MAX_LINES), PROGRESS_MAX_LINES)).toBeNull()
  const told = sizeText(lines(534), PROGRESS_MAX_LINES)
  expect(told).toContain('PROGRESS.md tiene 534 líneas (máximo 150)')
  expect(told).toContain('Resúmelo ahora')
  expect(parseConfig('{"progressMaxLines": 80}').progressMaxLines).toBe(80)
  expect(parseConfig('{"progressMaxLines": 5}').progressMaxLines).toBe(PROGRESS_MAX_LINES)
  expect(parseConfig(null).progressMaxLines).toBe(PROGRESS_MAX_LINES)
})

test('un Status que no es in-progress, done ni blocked se nombra; con uno válido no hay aviso', () => {
  const told = badStatusText('Status: running (sesión 6ad72907 retomó tras user-stop).\nPhase: implementation\nNext step: y')
  expect(told).toContain('`Status: running')
  expect(told).toContain('in-progress, done o blocked')
  expect(badStatusText('Status: in-progress (2026-12-08): spec 24 en F3.\nNext step: y')).toBeNull()
  expect(badStatusText('Status: blocked — cost: cloud GPU')).toBeNull()
  expect(badStatusText('Next step: y')).toBeNull()
})

test('un PROGRESS.md con títulos en vez de Phase: y Next step: nombra las líneas que Stop no encuentra', () => {
  const headings = '# e2e-impact\n\nStatus: in-progress\n\n## Done\n- 47066401 feat\n\n## Next step\npgrep -fa run.ts'
  const told = gapsText(headings)
  expect(told).toContain('`Phase:`')
  expect(told).toContain('`Next step:`')
  expect(told).not.toContain('`Status:`')
  expect(gapsText('Status: in-progress\nPhase: implementation\nNext step: y')).toBeNull()
  expect(gapsText('Status: done\n\n## Cierre')).toBeNull()
})

test('con muchos commits sin anotar el aviso nombra unos pocos y cuenta el resto: no crece con cada commit', () => {
  const hashes = Array.from({ length: 150 }, (_, i) => `${(0x10000000 + i).toString(16)}`)
  const told = pendingText('research-product', hashes)!
  expect(told).toContain('150 commits')
  expect(told).toContain(hashes[0]!)
  expect(told).toContain(hashes[149]!)
  expect(told).not.toContain(hashes[75]!)
  expect(told.length).toBeLessThan(700)
  expect(pendingText('lote', ['70ff3be', 'a233899'])).toContain('70ff3be, a233899')
})

test('el aviso de escritura sin vínculo nombra el trabajo y el archivo del vínculo', () => {
  const told = unboundWriteText('research-explorations', '/r/tmp/handoff', 's1')
  expect(told).toContain('research-explorations')
  expect(told).toContain('/r/tmp/handoff/.sessions/s1')
})

test('a status line wrapped without indentation keeps its continuation too (seen 2026-12-22: Next step ended in «se»)', () => {
  const progress =
    'Status: in-progress\nPhase: implementation\n' +
    'Current: ciclo C7 (pantalla de sucursales). C6 y el hallazgo 1 hechos y en verde, sin commit\n(485 unit de client; lint y tipos).\n' +
    'Next step: C7 desde el plan. La integración nueva (editor en el almacén) se\ncorre en el stack junto con la del fix: reconstruir antes.\n' +
    'C7, decisiones: una casilla por persona.\n'
  const fields = progressFields(progress)
  expect(fields.current).toBe(
    'ciclo C7 (pantalla de sucursales). C6 y el hallazgo 1 hechos y en verde, sin commit (485 unit de client; lint y tipos).',
  )
  expect(fields.next_step).toBe(
    'C7 desde el plan. La integración nueva (editor en el almacén) se corre en el stack junto con la del fix: reconstruir antes.',
  )
  expect(tooLong(fields)).toEqual(['Next step'])
  // Another label, a heading or a paragraph after a blank line is not a continuation.
  expect(progressFields('Current: x\nnext step: y\n').current).toBe('x')
  expect(progressFields('Next step: x\n\nnotas sueltas').next_step).toBe('x')
  expect(progressFields('Next step: x\n## detalle').next_step).toBe('x')
})

test('a status line wrapped onto an indented line keeps its continuation (seen 2026-12-20: Stop quoted «… y»)', () => {
  const progress =
    'Status: in-progress\nPhase: implementation\nNext step: confirmar el DOMAIN del stack de test (sin valores) y\n' +
    '  decidir cómo alinearlo; luego la tanda 1.\n\n## Detalle\n- Done:\n  - item\n'
  expect(progressFields(progress).next_step).toBe(
    'confirmar el DOMAIN del stack de test (sin valores) y decidir cómo alinearlo; luego la tanda 1.',
  )
  // A nested bullet is a list, not a continuation.
  expect(progressFields('Done: tanda 1\n  - 29 cerrada\nNext step: x').done).toBe('tanda 1')
  const decision = stopDecision(progress, null, '29-65', defaults)
  expect('block' in decision && decision.block).toContain('y decidir cómo alinearlo; luego la tanda 1.')
})
