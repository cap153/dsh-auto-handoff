import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { randomUUID } from 'node:crypto'
import { projectionKey } from '../src/v5/handoff.js'

// Drive the root Client effect with the public session and workspace stores.
let moduleEntry
runInNewContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load: entry => { moduleEntry = entry } } },
})
const ticket = randomUUID()
const row = (value, fields = {}) => ({ projectionValues: { [projectionKey]: value }, ...fields })
const sender = row(`send:${ticket}`), receiver = row(`take:${ticket}`)
function observe(initial = { old: sender }, phase = 'ready') {
  const opened = [], listeners = new Set(), panels = new Set(), workspaces = new Set()
  const view = { mainView: 1, current: 'old', activePanelId: null, archivedSessionIds: [], phase: 'ready' }
  let snapshot, dispose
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
  plugin.apply({
    effect: fn => { dispose = fn() },
    sessions: { list: store(listeners, () => snapshot) }, workspaces: { list: store(workspaces) },
    layout: { panelInfo: store(panels) },
    uiWorkspace: { openSession: id => opened.push(id) },
  })
  return { publish, opened, view, dispose, panel, archive, listeners, panels, workspaces }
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
