import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { z } from 'zod'
import { snapshotInfo } from './handoff.js'
import { fingerprint, hash, projectList } from './projects.js'

export const retentionMs = 30 * 24 * 60 * 60 * 1000
const uuid = z.string().uuid()
const snapshot = z.object({
  scope: fingerprint, revision: uuid, updatedAt: z.number().int().nonnegative(),
  text: z.string().max(4000).refine(text => !!snapshotInfo(text)),
  projects: projectList.optional(),
}).strict()

// Keep task data separate from the dispatch ledger. A reference is not authority:
// the Host must derive the scope from the current local session on every use.
export const snapshotDomain = {
  name: 'localautohandofftasks', version: 1, layout: 'per-record',
  tables: { tasks: { valueSchema: snapshot } },
}

export function taskScope(workspaceId, cwd) {
  if (!workspaceId || !cwd) throw new Error('无法核实交接工作区。')
  const path = resolve(cwd)
  return hash(JSON.stringify([workspaceId, process.platform === 'win32' ? path.toLowerCase() : path]))
}

// One instance per Host. Serialize validation and durable mutation together;
// two late saves of the same revision must never both succeed.
export function createSnapshots(table, now = Date.now) {
  const pins = new Map()
  let tail = Promise.resolve()
  function serialize(fn) {
    const result = tail.then(fn)
    tail = result.catch(() => {})
    return result
  }
  function lookup(scope, id, revision) {
    const row = uuid.safeParse(id).success && table.get(id)
    if (!row || row.scope !== scope || (revision !== undefined && row.revision !== revision)) {
      throw new Error('交接任务不存在、工作区不符或版本已变化。')
    }
    return row
  }
  function current(scope, ref) {
    if (!ref?.revision) throw new Error('缺少已核实的交接版本。')
    return lookup(scope, ref.id, ref.revision)
  }
  return {
    // Manual recovery needs an exact id, never a directory search or a
    // most-recent heuristic. A pin protects running/queued sessions from GC.
    acquire(scope, id, revision) {
      return serialize(() => {
        const row = lookup(scope, id, revision)
        pins.set(id, (pins.get(id) ?? 0) + 1)
        let held = true
        return {
          ref: { id, revision: row.revision }, text: row.text, projects: row.projects?.slice(),
          release() {
            if (!held) return
            held = false
            const left = pins.get(id) - 1
            if (left) pins.set(id, left)
            else pins.delete(id)
          },
        }
      })
    },
    verify(scope, ref) {
      return serialize(() => current(scope, ref).text)
    },
    save(scope, text, projects, ref, beforeCommit) {
      return serialize(async () => {
        const id = ref ? ref.id : randomUUID()
        if (ref) current(scope, ref)
        else if (table.get(id)) throw new Error('交接任务编号冲突。')
        const revision = randomUUID()
        const row = snapshot.safeParse({ scope, revision, updatedAt: now(), text, ...(projects && { projects }) })
        if (!row.success) throw new Error('待办格式或项目范围不符合交接要求。')
        beforeCommit?.()
        await table.put(id, row.data)
        return { id, revision }
      })
    },
    complete(scope, ref, beforeCommit) {
      return serialize(async () => {
        current(scope, ref)
        beforeCommit?.()
        if (!await table.delete(ref.id)) throw new Error('未确认清理已完成的交接任务。')
      })
    },
    // Run only after the Host has accounted for active and in-flight tasks.
    // Unknown activity must not be interpreted as permission to delete.
    sweep(isIdle) {
      return serialize(async () => {
        const cutoff = now() - retentionMs
        let removed = 0
        for (const [id, row] of table.entries()) {
          if (row.updatedAt > cutoff || pins.has(id) || isIdle(id) !== true) continue
          if (await table.delete(id)) removed++
        }
        return removed
      })
    },
  }
}
