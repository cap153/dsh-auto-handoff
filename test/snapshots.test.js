import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSnapshots, retentionMs, snapshotDomain, taskScope } from '../src/v5/snapshots.js'

const doc = '## 待办与验收\n核实导出表头。\n## 下一步\n1. 运行测试。'
const scope = taskScope('one', '.')
function fixture() {
  const rows = new Map()
  let clock = 0
  const table = {
    get: key => rows.get(key), entries: () => rows.entries(), delete: async key => rows.delete(key),
    put: async (key, value) => rows.set(key, snapshotDomain.tables.tasks.valueSchema.parse(value)),
  }
  const open = () => createSnapshots(table, () => clock)
  return { rows, table, open, advance(ms) { clock += ms } }
}

test('independent tasks stay scoped, replace one revision, and complete without leaving a marker', async () => {
  const f = fixture(), store = f.open()
  const a = await store.save(scope, doc, ['A', 'B'])
  const b = await store.save(scope, doc)
  assert.notEqual(a.id, b.id)
  for (const other of [taskScope('two', '.'), taskScope('one', 'sub')]) {
    await assert.rejects(store.acquire(other, a.id))
    await assert.rejects(store.save(other, doc, undefined, a))
    await assert.rejects(store.complete(other, a))
  }
  const results = await Promise.allSettled([1, 2].map(i => store.save(scope, doc + i, ['B'], a)))
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected'])
  const next = results[0].value
  assert.equal(f.rows.size, 2)
  assert.equal(next.id, a.id)
  await assert.rejects(store.complete(scope, a))
  await assert.rejects(store.acquire(scope, a.id, a.revision))
  const reopened = f.open()
  const lease = await reopened.acquire(scope, a.id)
  assert.equal(lease.text, doc + 1)
  assert.deepEqual(lease.projects, ['B'])
  lease.release()
  await reopened.complete(scope, next)
  assert.equal(f.rows.size, 1)
  await assert.rejects(reopened.verify(scope, next))
  assert.equal(await reopened.verify(scope, b), doc)
})

test('expiry skips active, queued, unknown and recently refreshed tasks', async () => {
  const f = fixture(), store = f.open()
  const old = await store.save(scope, doc), renewed = await store.save(scope, doc)
  const first = await store.acquire(scope, old.id), second = await store.acquire(scope, old.id)
  f.advance(retentionMs - 1)
  await store.save(scope, doc + '新', undefined, renewed)
  assert.equal(await store.sweep(() => true), 0)
  f.advance(1)
  first.release(); first.release()
  assert.equal(await store.sweep(() => true), 0)
  second.release()
  assert.equal(await store.sweep(() => false), 0)
  assert.equal(await store.sweep(() => undefined), 0)
  assert.equal(await store.sweep(() => true), 1)
  assert.ok(f.rows.has(renewed.id))
})

test('bad snapshots, unsafe project names and failed writes never publish a new reference', async () => {
  const f = fixture(), store = f.open()
  const ref = await store.save(scope, doc)
  await assert.rejects(store.save(scope, 'invalid', undefined, ref))
  await assert.rejects(store.save(scope, doc, ['../X'], ref))
  await assert.rejects(store.complete(scope, { id: ref.id }))
  f.table.put = async () => { throw new Error('offline') }
  await assert.rejects(store.save(scope, doc + '更新', undefined, ref))
  assert.equal(await store.verify(scope, ref), doc)
})

test('internal snapshots use the total text budget, not the legacy file reader line limit', async () => {
  const store = fixture().open()
  const text = doc.padEnd(4000, '字')
  const ref = await store.save(scope, text)
  assert.equal(await store.verify(scope, ref), text)
  await assert.rejects(store.save(scope, text + '字', undefined, ref))
})
