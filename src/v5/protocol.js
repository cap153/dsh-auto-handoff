// Keep the wire vocabulary and the send guard in a leaf module. A reloaded
// relay must not request new named exports from an already cached preset.
import { z } from 'zod'
import { fingerprint, projectList } from './projects.js'

export const name = 'auto-handoff'
export const saveTool = 'handoff_save', loadTool = 'handoff_load', cleanTool = 'handoff_cleanup'
export const uuid = z.string().uuid()
export const ref = z.object({ id: uuid, revision: uuid }).strict()
export const transfer = z.object({ ticket: uuid, target: z.string().min(1), ref, digest: fingerprint, projects: projectList.optional(),
  depth: z.number().int().positive(), recent: z.array(fingerprint).min(1).max(8) }).strict()
export const closing = state => state.rounds > 0 || state.written || state.pending.some(call => call.kind === 'save')

// Separate from the authoritative send/take receipts: an inbox insertion can
// protect the editor before the first request commits, but can never authorize
// navigation or archival. Use event time, not replay time, for stale-lock expiry.
export const inputProjection = {
  key: 'localAutoHandoffInputV1', stateVersion: 3,
  stateSchema: z.string().nullable(), init: () => null,
  wire: { viewSchema: z.string().nullable(), view: phase => phase === 'warn' ? null : phase },
  apply(phase, { type, data, time }) {
    if (type === 'turn/start') return phase?.startsWith('read:') ? phase : null
    if (type === 'turn/end') {
      if (phase?.startsWith('read:')) return `failed:${time}:${phase.split(':')[2]}`
      if (!phase?.startsWith('write:')) return null
      if (data.reason.kind !== 'completed') return `failed:${time}`
      const ticket = phase.split(':')[2]
      return ticket ? `wait:${time}:${ticket}` : null
    }
    if (type === 'tool/call' && data.name === saveTool && phase === 'warn') return `write:${time}`
    // Only an automatic save can leave an idle source waiting for a peer.
    // The client must still match the independent, validated send receipt.
    if (type === 'tool/result' && phase?.startsWith('write:') && !data.error && !data.message.isError &&
      data.meta?.outcome === 'saved' && uuid.safeParse(data.meta.ticket).success) return `write:${time}:${data.meta.ticket}`
    if (type !== 'user/message' && type !== 'agent/inbox/spliced') return phase
    const batch = type === 'user/message' ? [data] : data.inserted
    for (const { source, id } of batch) {
      if (source?.kind !== name || source.protocol !== 5) continue
      if (source.phase === 'resume' && transfer.safeParse(source.link).success) {
        // Enqueue and admission represent one read, not two timeout windows.
        const ticket = source.link.ticket
        return phase?.startsWith('read:') && phase.split(':')[2] === ticket ? phase : `read:${time}:${ticket}`
      }
      if (source.phase === 'work' && !phase?.startsWith('write:')) return `write:${time}`
      if (type !== 'user/message') continue
      if (source.phase === 'accepted' && phase?.startsWith('read:') && phase.split(':')[2] === source.ticket) return null
      if (source.phase === 'final' && source.automatic && phase?.startsWith('write:') && uuid.safeParse(id).success) return `write:${time}:${id}`
      if (source.phase === 'warn' && !phase) return 'warn'
    }
    return phase
  },
}
