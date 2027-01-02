import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { randomUUID } from 'node:crypto'
import { inputProjection } from '../src/v5/protocol.js'
import { projectionKey, name, saveTool, resumeNotice, acceptedNotice } from '../src/v5/handoff.js'

// Drive the root Client effect with the public session and workspace stores.
let moduleEntry
runInNewContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load: entry => { moduleEntry = entry } } },
  Date: { now: () => Date.now() }, setTimeout: (...args) => setTimeout(...args), clearTimeout: id => clearTimeout(id),
})
const ticket = randomUUID()
const row = (value, fields = {}) => ({ projectionValues: { [projectionKey]: value }, ...fields })
const sender = row(`send:${ticket}`), receiver = row(`take:${ticket}`)
function observe(initial = { old: sender }, phase = 'ready') {
  const opened = [], listeners = new Set(), panels = new Set(), workspaces = new Set()
  const view = { mainView: 1, current: 'old', activePanelId: null, archivedSessionIds: [], phase: 'ready' }
  const disposers = [], notices = [], refreshed = [], locales = new Set(), stores = new Map(), blocks = new Map()
  let snapshot, translations
  function publish(rows, phase = 'ready', projectionsBySession = {}, retainedOnly = {}) {
    const byId = Object.fromEntries(Object.entries(rows).map(([id, data]) => [id, {
      ...data, retainedBy: id === view.current && view.mainView ? { mainView: 1 } : {},
    }]))
    snapshot = { ids: Object.keys(byId), byId: { ...byId, ...retainedOnly }, phase, projectionsBySession }
    for (const fn of listeners) fn()
  }
  publish(initial, phase)
  const store = (events, getSnapshot = () => view) => ({ getSnapshot, subscribe(fn) { events.add(fn); return () => events.delete(fn) } })
  function panel(id) {
    view.activePanelId = id
    for (const fn of panels) fn()
  }
  function archive(...ids) {
    view.archivedSessionIds = ids
    for (const fn of workspaces) fn()
  }
  assert.equal(moduleEntry.id, '@local/dsh-auto-handoff')
  const plugin = moduleEntry.factory()
  const ctx = {
    inject(keys, install) { assert.ok(keys.every(key => ctx[key])); install(ctx) },
    effect(fn) { disposers.push(fn()) },
    sessions: {
      list: store(listeners, () => snapshot), scope: id => view.current === id ? { id } : undefined,
      async refreshProjections(id) { refreshed.push(id); return view.refresh?.(id) },
    },
    conversation: {
      blocks: {
        storeFor(id) {
          if (!stores.has(id)) {
            const events = new Set()
            stores.set(id, { ...store(events, () => blocks.get(id)), events })
          }
          return stores.get(id)
        },
        set(id, block) {
          if (blocks.get(id)?.reason === block?.reason) return
          if (block) blocks.set(id, block)
          else blocks.delete(id)
          for (const fn of this.storeFor(id).events) fn()
        },
      },
      // No draft accessors, attachment actions or send methods are available.
      input: { for: ({ id }) => ({ notify: (level, text) => notices.push({ id, level, text }) }) },
    },
    locale: {
      ...store(locales), register(ns, dict) { translations = dict; return () => { translations = undefined } },
      bind: () => key => translations[view.language ?? 'zh'][key],
    },
    slots: {
      inject(slot, install) { assert.equal(slot, 'conversation.input.dock'); install() },
      register(spec) { assert.equal(spec.id, 'auto-handoff-input') },
    },
    workspaces: { list: store(workspaces) },
    layout: { panelInfo: store(panels) },
    uiWorkspace: { openSession: id => opened.push(id) },
  }
  plugin.apply(ctx)
  function dispose() { for (const off of disposers.reverse()) off() }
  return { publish, opened, view, dispose, panel, archive, listeners, panels, workspaces, locales, notices, refreshed,
    blocks, registry: ctx.conversation.blocks }
}

test('archive clears mainView before the target projection arrives, including a removed source row', () => {
  for (const old of [{ old: sender }, {}]) {
    const page = observe({ old: row(null) })
    page.publish({ old: sender })
    page.view.archivedSessionIds = ['old']
    page.view.mainView = 0
    page.publish(old)
    page.publish({ ...old, next: {} }, 'ready', { next: { values: receiver.projectionValues } })
    assert.deepEqual(page.opened, ['next'])
  }
})

test('user navigation wins over a late archive even if the previous sender was visible', () => {
  const page = observe()
  page.view.current = 'other'
  page.publish({ old: sender, other: {} })
  page.view.archivedSessionIds = ['old']
  page.publish({ old: sender, other: {}, next: receiver })
  assert.deepEqual(page.opened, [])
})

test('two workspaces can hand off concurrently; only the current conversation follows', () => {
  const other = randomUUID()
  const sources = { old: sender, background: row(`send:${other}`, { cwd: 'B' }) }
  const both = { ...sources, next: receiver, otherNext: row(`take:${other}`, { cwd: 'B' }) }
  for (const archiveFirst of [false, true]) {
    const page = observe(sources)
    if (archiveFirst) page.archive('background')
    page.publish({ ...sources, otherNext: both.otherNext })
    if (!archiveFirst) page.archive('background')
    assert.deepEqual(page.opened, [])
    page.view.mainView = 0
    page.archive('background', 'old')
    page.publish(both)
    assert.deepEqual(page.opened, ['next'])
  }
})

test('a panel change without a session update cancels follow even if archive resets the panel', () => {
  const page = observe()
  page.panel('settings')
  page.view.mainView = 0
  page.view.archivedSessionIds = ['old']
  page.panel(null)
  page.publish({ old: sender, next: receiver })
  assert.deepEqual(page.opened, [])
})

test('the source can be archived before its send projection is published', () => {
  const page = observe({ old: row(null) })
  page.view.mainView = 0
  page.archive('old')
  page.publish({ old: row(null) })
  page.publish({ old: sender, next: receiver })
  assert.deepEqual(page.opened, ['next'])
})

test('an early receipt can match a late sender only in the same uninterrupted view', () => {
  for (const action of ['stay', 'archive', 'away', 'panel', 'reconnect']) {
    const page = observe({ old: row(null) })
    const early = { old: row(null), next: receiver }
    page.publish(early)
    assert.deepEqual(page.opened, [])
    if (action === 'away') {
      page.view.current = 'other'
      page.publish({ ...early, other: {} })
      page.view.current = 'old'
    } else if (action === 'panel') {
      page.panel('settings')
      page.panel(null)
    } else if (action === 'reconnect') page.publish({}, 'pending')
    else if (action === 'archive') {
      page.archive('old')
      page.view.mainView = 0
    }
    page.publish({ old: sender, next: receiver })
    page.publish({ old: sender, next: receiver })
    assert.deepEqual(page.opened, ['stay', 'archive'].includes(action) ? ['next'] : [], action)
  }
})

test('a reused source may still show its old ticket when the new receipt arrives', () => {
  const prior = row(`send:${randomUUID()}`)
  for (const navigate of [false, true]) {
    const page = observe({ old: prior })
    page.publish({ old: prior, next: receiver })
    assert.deepEqual(page.opened, [])
    if (navigate) {
      page.view.current = 'other'
      page.publish({ old: prior, next: receiver, other: {} })
      page.view.current = 'old'
    }
    page.publish({ old: sender, next: receiver })
    page.publish({ old: sender, next: receiver })
    assert.deepEqual(page.opened, navigate ? [] : ['next'])
  }
})

test('an unlisted child view and an already archived target cannot be replaced or opened', () => {
  const page = observe()
  page.view.mainView = 0
  page.archive('old')
  page.publish({ old: sender, next: receiver }, 'ready', {}, { child: { retainedBy: { mainView: 1 } } })
  assert.deepEqual(page.opened, [])
  const archived = observe()
  archived.archive('next')
  archived.publish({ old: sender, next: receiver })
  archived.archive()
  assert.deepEqual(archived.opened, [])
})

test('a receipt already seen while following another transfer is not a new arrival', () => {
  const page = observe({ old: row(`send:${randomUUID()}`) })
  page.publish({ old: row(`send:${randomUUID()}`), next: receiver })
  page.view.current = 'another'
  page.publish({ another: sender, next: receiver })
  assert.deepEqual(page.opened, [])
})

test('follow a new matching receipt once, ignore other handoffs and unsubscribe on unmount', () => {
  const page = observe({ old: row(null) })
  page.publish({ old: sender, other: row(`take:${randomUUID()}`) })
  assert.deepEqual(page.opened, [])
  page.publish({ old: sender, next: receiver })
  page.publish({ old: sender, next: receiver })
  assert.deepEqual(page.opened, ['next'])
  page.dispose()
  assert.equal(page.listeners.size, 0)
  assert.equal(page.panels.size, 0)
  assert.equal(page.workspaces.size, 0)
})

test('do not jump from initial history, late baseline or reconnect', () => {
  const history = { old: sender, next: receiver }
  for (const page of [observe(history), observe({}, 'pending'), observe({ old: row(null), next: receiver })]) {
    page.publish(history)
    page.publish(history)
    assert.deepEqual(page.opened, [])
  }
  const page = observe()
  page.publish({}, 'pending')
  page.publish(history)
  assert.deepEqual(page.opened, [])
})

test('no delayed jump after another panel, a background view or a removed conversation', () => {
  for (const hidden of [{ mainView: 0 }, { activePanelId: 'settings' }]) {
    const page = observe()
    Object.assign(page.view, hidden)
    page.publish({ old: sender, next: receiver })
    Object.assign(page.view, { mainView: 1, activePanelId: null })
    page.publish({ old: sender, next: receiver })
    assert.deepEqual(page.opened, [])
  }
  const page = observe()
  page.dispose()
  page.publish({ old: sender, next: receiver })
  assert.deepEqual(page.opened, [])
})

test('an inherited, malformed or ambiguous receipt never redirects a conversation', () => {
  for (const rows of [{ old: sender, next: { ...receiver, parentId: 'fork' } },
    { old: sender, next: { ...receiver, origin: 'rewind' } }, { old: sender, one: receiver, two: receiver },
    { old: row('send:'), next: row('take:') }]) {
    const page = observe()
    page.publish(rows)
    assert.deepEqual(page.opened, [])
  }
})

test('a late sender cannot revive a duplicate or reassigned receipt', () => {
  for (const early of [{ first: receiver }, { first: receiver, next: receiver }]) {
    const page = observe({ old: row(null) })
    page.publish({ old: row(null), ...early })
    page.publish({ old: sender, next: receiver })
    assert.deepEqual(page.opened, [])
  }
})

const phaseRow = (phase, value = null, running = true) => ({
  running, projectionValues: { [projectionKey]: value, [inputProjection.key]: phase },
})
const waiting = (at = Date.now()) => phaseRow(`wait:${at}:${ticket}`, `send:${ticket}`, false)
const reading = (at = Date.now()) => phaseRow(`read:${at}:${ticket}`)
const writing = (at = Date.now()) => phaseRow(`write:${at}`)
const notice = phase => ({ source: { kind: name, protocol: 5, phase } })
const fold = (state, type, data) => inputProjection.stateSchema.parse(inputProjection.apply(state, { type, data, time: Date.now() }))
const end = (state, kind) => fold(state, 'turn/end', { reason: { kind } })

test('warning is invisible; only a formal notice or early save locks the sender', () => {
  const warned = fold(null, 'user/message', notice('warn'))
  assert.equal(inputProjection.wire.view(warned), null)
  assert.equal(fold(null, 'tool/call', { name: saveTool }), null)
  assert.equal(fold(null, 'user/message', notice('load')), null)
  assert.equal(fold(null, 'agent/inbox/spliced', { inserted: [notice('warn')] }), null)
  for (const active of [fold(warned, 'tool/call', { name: saveTool }), fold(null, 'user/message', notice('work')),
    fold(null, 'agent/inbox/spliced', { inserted: [notice('work')] })]) {
    assert.match(active, /^write:\d+$/)
    const sent = fold(active, 'tool/result', { meta: { outcome: 'saved', ticket }, message: {} })
    assert.equal(end(sent, 'completed').split(':')[2], ticket)
    assert.equal(end(active, 'completed'), null)
    assert.equal(fold(sent, 'turn/start', {}), null)
    for (const reason of ['aborted', 'error', 'blocked']) assert.match(end(sent, reason), /^failed:\d+$/)
  }
})

test('automatic read protects only a valid link; only a matching committed acceptance unlocks it', () => {
  const resume = resumeNotice({ outgoing: ticket, ref: { id: randomUUID(), revision: randomUUID() },
    saved: { digest: '0'.repeat(64), progress: '1'.repeat(64) } }, 'next')
  const queued = fold(null, 'agent/inbox/spliced', { inserted: [resume] })
  assert.equal(queued.split(':')[2], ticket)
  assert.equal(fold(queued, 'turn/start', {}), queued)
  assert.equal(fold(null, 'user/message', notice('resume')), null)
  const active = fold(queued, 'user/message', resume)
  const later = Number(queued.split(':')[1]) + 180000
  assert.equal(inputProjection.apply(queued, { type: 'user/message', data: resume, time: later }), queued)
  assert.equal(fold(active, 'agent/inbox/spliced', { inserted: [acceptedNotice(ticket)] }), active)
  assert.equal(fold(active, 'user/message', acceptedNotice(randomUUID())), active)
  assert.equal(fold(active, 'user/message', acceptedNotice(ticket)), null)
  for (const reason of ['aborted', 'error', 'completed']) assert.ok(end(active, reason).endsWith(`:${ticket}`))
})

test('send lock is per session, follows the matching read and releases at acceptance without changing focus', t => {
  const page = observe({ old: {}, other: {} })
  t.after(page.dispose)
  page.publish({ old: writing(), other: {}, child: { ...writing(), parentId: 'old' } })
  assert.deepEqual([...page.blocks.keys()], ['old'])
  assert.match(page.blocks.get('old').reason, /保存/)
  const old = waiting(), next = reading()
  page.publish({ old, other: {} })
  assert.match(page.blocks.get('old').reason, /创建/)
  page.publish({ old, next: { ...next, running: false }, other: {} })
  assert.match(page.blocks.get('next').reason, /核对/)
  page.view.current = 'other'
  page.publish({ old, next, other: {} })
  assert.deepEqual([...page.blocks.keys()], ['old', 'next'])
  assert.match(page.blocks.get('old').reason, /核对/)
  page.view.language = 'en'
  for (const fn of page.locales) fn()
  assert.match(page.blocks.get('next').reason, /Verifying/)
  page.publish({ old, next, other: {} }, 'ready', { next: { values: receiver.projectionValues } })
  assert.equal(page.blocks.size, 0)
  page.publish({ old, other: {} })
  assert.equal(page.blocks.size, 0)
  assert.deepEqual(page.notices, [])
  assert.deepEqual(page.opened, [])
})

test('idle and wait updates may beat the send receipt without opening a gap or locking an unrelated target', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 })
  for (const previous of [null, `take:${randomUUID()}`, `send:${randomUUID()}`]) {
    const page = observe({ old: writing() })
    t.after(page.dispose)
    if (previous) {
      page.publish({ old: { ...writing(), running: false } })
      assert.ok(page.blocks.has('old'))
    }
    const next = { ...reading(), running: false }
    page.publish({ old: phaseRow(`wait:${Date.now()}:${ticket}`, previous, false), next })
    assert.deepEqual([...page.blocks.keys()], ['old'])
    page.publish({ old: waiting(), next })
    assert.deepEqual([...page.blocks.keys()], ['old', 'next'])
    page.publish({ old: waiting(), next: receiver })
    assert.equal(page.blocks.size, 0)
  }
})

test('idle save gaps are bounded, never replayed and end on cancellation', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 })
  const idle = { ...writing(), running: false }
  const page = observe({ old: idle })
  t.after(page.dispose)
  assert.equal(page.blocks.size, 0)
  page.publish({ old: writing() })
  page.publish({ old: idle })
  t.mock.timers.tick(14000)
  page.publish({ old: idle })
  assert.equal(page.blocks.size, 1)
  t.mock.timers.tick(1000)
  assert.deepEqual(page.refreshed, ['old'])
  t.mock.timers.tick(3000)
  assert.equal(page.blocks.size, 0)
  page.publish({ old: idle })
  assert.equal(page.blocks.size, 0)
  page.publish({ old: writing() })
  page.publish({ old: idle })
  page.publish({ old: phaseRow(`failed:${Date.now()}`, null, false) })
  assert.equal(page.blocks.size, 0)
  assert.match(page.notices.at(-1).text, /中断/)
})

test('failed verification and canceled saves release locks and notify only the retained composer', t => {
  const page = observe({ old: writing() })
  t.after(page.dispose)
  const old = waiting()
  page.publish({ old, next: reading() })
  assert.equal(page.blocks.size, 2)
  const failed = phaseRow(`failed:${Date.now()}:${ticket}`, null, false)
  page.publish({ old, next: failed })
  page.publish({ old, next: failed })
  assert.equal(page.blocks.size, 0)
  assert.equal(page.notices.length, 1)
  assert.equal(page.notices[0].id, 'old')
  assert.match(page.notices[0].text, /消息队列/)
  page.publish({ old: writing() })
  page.publish({ old: phaseRow(`failed:${Date.now()}`, null, false) })
  assert.equal(page.blocks.size, 0)
  assert.equal(page.notices.length, 2)
  assert.deepEqual(page.opened, [])
})

test('history, reconnect, archive and malformed projections cannot resurrect a stale lock', t => {
  const old = waiting(), idle = { ...reading(), running: false }
  const history = { old, idle, past: writing(Date.now() - 310000), future: writing(Date.now() + 60000),
    fork: { ...writing(), origin: 'rewind' }, wrong: phaseRow(`wait:${Date.now()}:${randomUUID()}`, `send:${ticket}`) }
  const page = observe(history)
  t.after(page.dispose)
  page.publish(history)
  assert.equal(page.blocks.size, 0)
  page.publish({ old, next: reading() })
  assert.equal(page.blocks.size, 2)
  page.publish({}, 'pending')
  assert.equal(page.blocks.size, 0)
  page.publish({ old: sender })
  page.publish(history)
  assert.equal(page.blocks.size, 0)
  page.publish({ old, next: reading() })
  page.archive('old')
  assert.deepEqual([...page.blocks.keys()], ['next'])
  page.publish({ next: reading() }, 'ready', { next: { values: { [inputProjection.key]: null } } })
  assert.equal(page.blocks.size, 0)
  assert.deepEqual(page.refreshed, [])
})

test('projection review keeps the lock until new evidence, with a finite fallback even when refresh hangs', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 })
  const page = observe({ old: writing() })
  t.after(page.dispose)
  page.view.refresh = () => new Promise(() => {})
  const old = waiting()
  page.publish({ old })
  t.mock.timers.tick(15000)
  assert.deepEqual(page.refreshed, ['old'])
  assert.equal(page.blocks.size, 1)
  t.mock.timers.tick(2000)
  const next = reading()
  page.publish({ old, next })
  t.mock.timers.tick(300000)
  assert.deepEqual(page.refreshed, ['old', 'next'])
  page.publish({ old, next })
  t.mock.timers.tick(2999)
  assert.equal(page.blocks.size, 2)
  t.mock.timers.tick(1)
  assert.equal(page.blocks.size, 0)
  assert.match(page.notices[0].text, /超时/)
  page.publish({ old, next })
  assert.equal(page.blocks.size, 0)
  assert.deepEqual(page.refreshed, ['old', 'next'])
})

test('a receipt during the final refresh unlocks immediately and never issues a timeout', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 })
  const old = waiting(), page = observe({ old, next: reading() })
  t.after(page.dispose)
  page.view.refresh = () => page.publish({ old, next: receiver })
  t.mock.timers.tick(300000)
  assert.equal(page.blocks.size, 0)
  t.mock.timers.tick(5000)
  assert.deepEqual(page.notices, [])
  assert.deepEqual(page.refreshed, ['next'])
})

test('foreign blocks survive installation, replacement and disposal; all listeners and timers are released', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 })
  const page = observe(), foreign = { reason: 'other' }
  page.registry.set('old', foreign)
  page.publish({ old: writing(), second: writing() })
  assert.equal(page.blocks.get('old'), foreign)
  page.registry.set('old', undefined)
  assert.match(page.blocks.get('old').reason, /保存/)
  page.registry.set('old', foreign)
  page.dispose()
  assert.equal(page.blocks.get('old'), foreign)
  assert.equal(page.blocks.size, 1)
  assert.equal(page.locales.size, 0)
  for (const id of ['old', 'second']) assert.equal(page.registry.storeFor(id).events.size, 0)
  t.mock.timers.tick(400000)
  assert.deepEqual(page.refreshed, [])
})
