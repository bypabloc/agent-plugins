import { expect, test } from 'claude-code/testing'

import { addReadings, agentsAdvice, codexWindows, DEFAULT_LIMIT, levelOf, minutesLeft, pace, parseLimitConfig, resumeAt,
  resumeText, span, warnText, wrapText } from './limits' // fmt: skip

const H = 3_600_000
const five = (percentUsed: number, resetsAt = new Date(2 * H).toISOString()) => ({ kind: 'five_hour', percentUsed, resetsAt })

test('the config keeps each valid field and defaults the rest; warn never exceeds wrap', () => {
  expect(parseLimitConfig(undefined)).toEqual(DEFAULT_LIMIT)
  expect(parseLimitConfig({ wrapPercent: 95, autoResume: false, resumeMaxHours: 'x' })).toEqual({
    ...DEFAULT_LIMIT, wrapPercent: 95, autoResume: false }) // fmt: skip
  expect(parseLimitConfig({ warnPercent: 99, wrapPercent: 97 }).warnPercent).toBe(97)
  expect(parseLimitConfig({ wrapPercent: 140 }).wrapPercent).toBe(98)
})

test('levels: warn from 90 %, wrap from 98 %, spend limits past 100 % too', () => {
  expect(levelOf(null, DEFAULT_LIMIT)).toBe('ok')
  expect(levelOf(five(89), DEFAULT_LIMIT)).toBe('ok')
  expect(levelOf(five(90), DEFAULT_LIMIT)).toBe('warn')
  expect(levelOf(five(98), DEFAULT_LIMIT)).toBe('wrap')
  expect(levelOf({ kind: 'spend_limit', percentUsed: 104 }, DEFAULT_LIMIT)).toBe('wrap')
})

test('the pace is measured within the same window over the last half hour', () => {
  let history = addReadings([], [five(90)], 0)
  expect(pace(history, five(90), 0)).toBeNull()
  history = addReadings(history, [five(95)], 10 * 60_000)
  const rate = pace(history, five(95), 10 * 60_000)
  expect(rate).toBe(0.5)
  expect(minutesLeft(five(95), rate)).toBe(10)
  // After the reset it is another window: the old readings do not count.
  expect(pace(history, five(1, new Date(7 * H).toISOString()), 10 * 60_000)).toBeNull()
})

test('a reset within resumeMaxHours resumes a minute after it; a farther one or autoResume off does not', () => {
  expect(resumeAt(five(98), 0, DEFAULT_LIMIT)).toBe(2 * H + 60_000)
  expect(resumeAt({ kind: 'seven_day', percentUsed: 98, resetsAt: new Date(72 * H).toISOString() }, 0, DEFAULT_LIMIT)).toBeNull()
  expect(resumeAt(five(98), 0, { ...DEFAULT_LIMIT, autoResume: false })).toBeNull()
  expect(resumeAt({ kind: 'five_hour', percentUsed: 98 }, 0, DEFAULT_LIMIT)).toBeNull()
})

test('subagents are stopped when the quota left is shorter than stopAgentsMinutes, else awaited', () => {
  const agents = [{ id: 'a1', description: 'e2e' }]
  expect(agentsAdvice(2, agents, DEFAULT_LIMIT)).toBe('stop')
  expect(agentsAdvice(20, agents, DEFAULT_LIMIT)).toBe('wait')
  expect(agentsAdvice(null, agents, DEFAULT_LIMIT)).toBe('wait')
  expect(agentsAdvice(1, [], DEFAULT_LIMIT)).toBeNull()
})

test('the wrap-up text names the limit, the next step to leave, the subagents and the resume', () => {
  const base = { window: five(98), now: 0, minutes: 4, work: '012-x', base: '/r/tmp/handoff', session: 's1',
    agents: [{ id: 'a1', description: 'e2e' }], advice: 'stop' as const, resumeAt: 2 * H + 60_000, compacts: true } // fmt: skip
  const text = wrapText(base)
  expect(text).toContain('Límite de 5 horas al 98 % (unos 4 min de cuota a este ritmo); se reinicia en 2h 0m')
  expect(text).toContain('PROGRESS.md de 012-x')
  expect(text).toContain('TaskStop')
  expect(text).toContain('e2e (a1)')
  expect(text).toContain('compacta la sesión desde el handoff')
  expect(text).toContain('retoma sola en 2h 1m')
  const unbound = wrapText({ ...base, work: null, agents: [], advice: null, resumeAt: null, compacts: false })
  expect(unbound).toContain('/r/tmp/handoff/.sessions/s1')
  expect(unbound).toContain('El usuario retoma')
  expect(unbound).not.toContain('El plugin compacta')
  expect(wrapText({ ...base, advice: 'wait' })).toContain('Phase: external-wait')
})

test('warn and resume texts, and the spans they use', () => {
  expect(warnText(five(91), 0)).toBe('[session-handoff] Límite de 5 horas al 91 % · se reinicia en 2h 0m.')
  expect(resumeText('012-x')).toContain('Retoma 012-x desde el Next step')
  expect(span(3 * 24 * H + 4 * H)).toBe('3d 4h')
  expect(span(12 * 60_000)).toBe('12m')
})

test("Codex's rollout: the last rate_limits as five_hour and seven_day windows", () => {
  const event = (primary: number) =>
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: {
      primary: { used_percent: primary, window_minutes: 300, resets_at: 1795543805 },
      secondary: { used_percent: 31, window_minutes: 10080, resets_at: 1796040520 } } } }) // fmt: skip
  const rollout = [event(40), '{"type":"response_item"}', event(97.5), '{"type":"response_item"}'].join('\n')
  expect(codexWindows(rollout)).toEqual([
    { kind: 'five_hour', percentUsed: 97.5, resetsAt: new Date(1795543805000).toISOString() },
    { kind: 'seven_day', percentUsed: 31, resetsAt: new Date(1796040520000).toISOString() },
  ])
  expect(codexWindows('{"type":"x"}')).toEqual([])
  expect(codexWindows('"rate_limits" roto')).toEqual([])
})
