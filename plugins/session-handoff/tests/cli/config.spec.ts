// @ts-nocheck — corre en Bun (bun:test), no en el motor de mods que tipa `claude plugin validate`
// Configuración por capas (store.configOf): usuario, heredada, proyecto y local. Decisión del usuario (2026-12-06): el
// código no conoce ningún proyecto; cada proyecto (o el usuario) declara lo suyo en un archivo.
import { describe, expect, test } from 'bun:test'
import { configLayer, mergeConfig } from '../../hooks/handoff'
import { configOf, type Io, userConfigFrom } from '../../hooks/store'

const ROOT = '/r'
const USER = '/home/u/.config/agent-plugins/config.json'

const io = (files: Record<string, string>, user: string | null = USER): Io => ({
  read: async p => files[p] ?? null,
  write: async () => {},
  list: async () => [],
  git: async () => '',
  userConfig: async () => user,
})

describe('configOf', () => {
  test('las capas van de usuario a local y la heredada sigue contando', async () => {
    const cfg = await configOf(io({
      [USER]: JSON.stringify({ 'session-handoff': { context: ['del usuario'], closing: 'usuario' } }),
      [`${ROOT}/.claude/session-handoff.json`]: JSON.stringify({ context: ['heredado'], decisionsDir: 'docs/viejo' }),
      [`${ROOT}/.agent-plugins.json`]: JSON.stringify({ 'session-handoff': { decisionsDir: 'docs/WARNING' }, synapse: { x: 1 } }),
      [`${ROOT}/.agent-plugins.local.json`]: JSON.stringify({ 'session-handoff': { closing: 'local' } }),
    }), ROOT)
    expect(cfg.context).toEqual(['del usuario', 'heredado'])
    expect(cfg.decisionsDir).toBe('docs/WARNING')
    expect(cfg.closing).toBe('local')
  })

  test('sin archivos quedan los valores por defecto; un archivo roto no aporta nada', async () => {
    const empty = await configOf(io({}, null), ROOT)
    expect(empty.specsDir).toBe('docs/specs')
    const broken = await configOf(io({ [`${ROOT}/.agent-plugins.json`]: '{ roto' }), ROOT)
    expect(broken.specsDir).toBe('docs/specs')
  })
})

describe('mergeConfig y configLayer', () => {
  test('objetos clave por clave, listas sin duplicados, y si no gana la capa alta', () => {
    expect(mergeConfig({ a: { b: 1, c: [1] }, d: 1 }, { a: { c: [1, 2] }, d: 2 })).toEqual({ a: { b: 1, c: [1, 2] }, d: 2 })
  })
  test('una sección que no es objeto no es una capa', () => {
    expect(configLayer('{"session-handoff": [1]}', 'session-handoff')).toBeNull()
    expect(configLayer('nada', 'session-handoff')).toBeNull()
  })
})

describe('userConfigFrom', () => {
  test('la misma regla que Synapse: variable explícita, XDG y si no ~/.config', () => {
    expect(userConfigFrom({ AGENT_PLUGINS_CONFIG: '/x/c.json' }, '/home/u')).toBe('/x/c.json')
    expect(userConfigFrom({ XDG_CONFIG_HOME: '/xdg/' }, '/home/u')).toBe('/xdg/agent-plugins/config.json')
    expect(userConfigFrom({}, 'C:\\Users\\u')).toBe('C:\\Users\\u/.config/agent-plugins/config.json')
  })
})
