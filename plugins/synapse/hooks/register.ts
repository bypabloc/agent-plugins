/**
 * "No volver a preguntar" para los ask de Synapse (Claude Code).
 *
 * Un ask de un hook PreToolUse ignora las reglas que la persona guarda en el diálogo: la regla queda en la sesión, el
 * proyecto o el usuario, pero "no resuelve nada mientras el hook pregunte" (ToolCheckResult.plugin). Este hook se
 * para en tool.check, después de PreToolUse: si el veredicto es un ask de Synapse, consulta el veredicto del motor sin
 * hooks clásicos ($.tool.check) y, si una regla de la persona permite la llamada, la deja pasar.
 *
 * Solo convierte asks: un bloqueo de Synapse (exit 2) llega como deny y no pasa por aquí. Un permiso que viene solo
 * del modo (bypassPermissions, acceptEdits sin regla) no cuenta: la persona no eligió "no volver a preguntar".
 */
import type { Register } from 'claude-code'

const SYNAPSE_REASON = /^Synapse ·/

export const register: Register = on => {
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (verdict.decision !== 'ask' || verdict.hook !== 'PreToolUse') return verdict
    if (verdict.plugin !== $.plugin.name && !SYNAPSE_REASON.test(verdict.reason ?? '')) return verdict
    // La consulta propia vuelve a pasar por tool.check: sin esta guarda se pregunta a sí misma
    if (next.origin.plugin === $.plugin.name) return verdict
    const own = await $.tool.check({ tool: e.tool, input: e.input }).catch(() => null)
    if (own?.decision !== 'allow' || !own.rule) return verdict
    return { decision: 'allow', reason: `Synapse: permitido por tu regla ${own.rule} (${verdict.reason ?? 'ask'})` }
  })
}
