import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const ASK = 'Synapse · block_dangerous (python) · regla regex.ask: Operación difícil de revertir. Se requiere confirmación explícita.'
const INPUT = { command: 'git push --force-with-lease 2>&1 | tail -2' }

/**
 * The engine beneath the plugin: the model's call gets PreToolUse's ask; the plugin's own query (no classic hooks)
 * gets the verdict of the person's rules and mode.
 */
function engine(on: On, own: { decision: 'allow' | 'ask' | 'deny'; rule?: string }, first = { decision: 'ask' as const, hook: 'PreToolUse', reason: ASK }) {
  const seen = { queries: 0 }
  on('tool.check', (_, e, next) => {
    if (next.origin.plugin === 'synapse') {
      seen.queries += 1
      return own as never
    }
    return first as never
  })
  return seen
}

test('an ask of Synapse is let through when a rule the person saved allows the call', async ($, on) => {
  const seen = engine(on, { decision: 'allow', rule: 'Bash(git push --force-with-lease:*)' })
  const verdict = await $.tool.check({ tool: 'Bash', input: INPUT })
  expect(verdict.decision).toBe('allow')
  expect(verdict.reason).toContain('Bash(git push --force-with-lease:*)')
  expect(seen.queries).toBe(1)
})

test('an allow that comes only from the mode, with no rule, keeps the ask', async ($, on) => {
  engine(on, { decision: 'allow' })
  expect((await $.tool.check({ tool: 'Bash', input: INPUT })).decision).toBe('ask')
})

test('without a rule that allows it, the ask stands', async ($, on) => {
  engine(on, { decision: 'ask' })
  expect((await $.tool.check({ tool: 'Bash', input: INPUT })).decision).toBe('ask')
})

test("another hook's ask is not Synapse's to settle: no query is made", async ($, on) => {
  const seen = engine(on, { decision: 'allow', rule: 'Bash(git push:*)' }, { decision: 'ask', hook: 'PreToolUse', reason: 'Otro guard: confirma' })
  expect((await $.tool.check({ tool: 'Bash', input: INPUT })).decision).toBe('ask')
  expect(seen.queries).toBe(0)
})

test('a deny (a Synapse block) is never turned into an allow', async ($, on) => {
  const seen = engine(on, { decision: 'allow', rule: 'Bash(rm:*)' }, { decision: 'deny' as never, hook: 'PreToolUse', reason: ASK })
  expect((await $.tool.check({ tool: 'Bash', input: { command: 'rm -rf /' } })).decision).toBe('deny')
  expect(seen.queries).toBe(0)
})
