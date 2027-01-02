import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { acceptedNotice, canRelay, name, nextNotice, projection, loadTool, digest, resumeNotice, snapshotInfo } from '../src/v5/handoff.js'
import { apply, Config } from '@local/dsh-auto-handoff/preset'
import { createRelay, domainSpec } from '@local/dsh-auto-handoff'
import { createSnapshots } from '../src/v5/snapshots.js'

const config = { autoContinue: true, maxContinuations: 0 }
const doc = '## 待办与验收\n导出空表格。\n## 下一步\n1. 检查导出函数。'
const tick = (state, type, data) => projection.apply(state, { type, data })
const message = (state, data) => tick(state, 'user/message', data)
const result = (state, id, error = false) => tick(state, 'tool/result', {
  message: { toolCallId: id, isError: error, content: [] },
})
const call = (state, id, tool, args = {}) => tick(state, 'tool/call', {
  callId: id, name: tool, arguments: JSON.stringify(args),
})
function read(state, text = doc, args = {}) {
  const next = call(state,'read',loadTool,args)
  return tick(next,'tool/result',{message:{toolCallId:'read',content:[{type:'text',text}]},meta:{outcome:'loaded',digest:digest(text),ref:state.incoming.ref}})
}
function outgoing(text = doc, reason = 'completed') {
  const saved = { ...projection.init(), ref: {id: randomUUID(),revision: randomUUID()}, owner: true, rounds: 2, written: true, saved: snapshotInfo(text) }
  const final = message(saved, nextNotice(saved, {}, config))
  return tick(final, 'turn/end', { reason: { kind: reason } })
}

// The relay only sees in-memory controllers, fake agents, and a schema-checked table.
function fixture() {
  const records = new Map(), agents = new Map(), files = new Map(), refs = new Map()
  const created = [], dispatched = [], archived = []
  const table = {
    get: id => records.get(id),
    put: async (id, value) => records.set(id, domainSpec.tables.transfers.valueSchema.parse(value)),
  }
  const progress = { stateOf: session => session.state }
  function agent(workspace, source = true) {
    const id = randomUUID()
    const session = { header: {}, surface: { nodes: [] }, workspace, cwd: workspace, permission: 'workspace-write',
      state: source ? outgoing(files.get(workspace)) : projection.init() }
    if (!files.has(workspace)) files.set(workspace, doc)
    if (source) refs.set(session.state.ref.id, workspace)
    let model = { provider: 'offline', model: source ? 'fixture' : 'other', reasoningEffort: 'high' }
    const a = { id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
      ctx: {
        tools: { restrict({ allow }) {
          a.allow = allow
          return () => { a.allow = undefined }
        } },
        on(event, listen) {
          assert.equal(event, 'session/event')
          a.listen = listen
          return () => { a.listen = undefined }
        },
      },
      model: { current: () => model, select: value => { model = value } },
      followup: item => { dispatched.push(item); a.item = item },
      statusInfo: { active: true, running: false, queue: [], pendingInput: [] },
    }
    agents.set(id, a)
    return a
  }
  const ctx = {
    agents, agentPresets: { presetForSession: () => name },
    permissionPresets: { current: s => s.permission },
    workspaceRegistry: { resolveBySession: id => ({ id: agents.get(id).session.workspace }), archivedSessionIds: [] },
    workingDirectory: { get: s => s.cwd, host: s => s.host, set: async (a, cwd) => { a.session.cwd = cwd } },
    waterfall: async (event, request, next) => { assert.equal(event, 'workspace/session-activity'); return next() },
    sessionController: {
      state: async ({ sessionId }) => agents.get(sessionId).statusInfo,
      async create(request) {
        assert.deepEqual(request, { workspaceId: request.workspaceId, agentPreset: name })
        const target = agent(request.workspaceId, false)
        created.push(target)
        return { sessionId: target.id, agentPreset: name }
      },
      resolveAgent: async id => ({ agent: agents.get(id) }),
    },
    workspaceController: { archiveSession: async request => {
      assert.deepEqual(request, { sessionId: request.sessionId })
      archived.push(request.sessionId)
      return { archivedSessionIds: archived }
    } },
  }
  const controller = new AbortController()
  const store = { async acquire(scope, id, revision) {
    let released = false
    return { ref: { id, revision }, text: files.get(refs.get(id)), release() {
      assert.ok(!released, 'snapshot lease released twice')
      released = true
    } }
  } }
  const restart = (tasks = store) => createRelay(ctx, progress, table, controller.signal, tasks)
  const relay = restart(), source = agent('a')
  async function accept(target, text = doc) {
    const state = tick(read(message(projection.init(), target.item), text), 'step/end')
    target.session.state = state
    target.listen?.(target.session, { type: 'step/end' })
    await relay.accept(target, state, target.model.current())
    target.session.state = message(state, acceptedNotice(state.incoming.ticket))
  }
  function work(target) {
    target.session.state = result(call(target.session.state, 'job', 'read', { file_path: 'other.js' }), 'job')
  }
  return { agent, source, ctx, relay, restart, controller, files, records, table, created, dispatched, archived, accept, work }
}

test('read-only offer belongs to one new Agent and is released on completion, failure or unload', async () => {
  for (const end of ['step/end', 'turn/end', 'forget', 'unload', 'dispatch']) {
    const f = fixture()
    if (end === 'dispatch') {
      const create = f.ctx.sessionController.create
      f.ctx.sessionController.create = async request => {
        const created = await create(request)
        f.created[0].followup = () => { throw new Error('not delivered') }
        return created
      }
      await assert.rejects(f.relay.start(f.source, config), { handoffCode: 'SEND' })
    } else {
      const target = await f.relay.start(f.source, config)
      assert.deepEqual(target.allow, [loadTool])
      assert.equal(f.source.allow, undefined)
      target.listen(f.source.session, { type: 'step/end' })
      assert.deepEqual(target.allow, [loadTool])
      if (end === 'forget') f.relay.forget(target)
      else if (end === 'unload') f.controller.abort()
      else target.listen(target.session, { type: end })
    }
    assert.equal(f.created[0].allow, undefined, end)
    assert.equal(f.created[0].listen, undefined, end)
  }
})

// Drive the actual scoped pre-step listener against the relay, including the
// case where the notice is already projected before the first proposal.
async function admission(options = {}) {
  const f = fixture()
  const target = await f.relay.start(f.source, config)
  const hooks = {}, trace = []
  const bridge = { ...f.relay,
    verify(...args) { trace.push('verify'); return f.relay.verify(...args) },
    accept(...args) { trace.push('accept'); return f.relay.accept(...args) },
  }
  await apply({
    get: key => key === 'handoffRelay' ? bridge : undefined,
    on: (event, fn) => { hooks[event] = fn }, tools: { guard() {}, register() {} },
    workingDirectory: f.ctx.workingDirectory,
    tokenMeter: { contextPressure: () => ({}), measure: () => ({ totalTokens: 0 }), estimateMessage: () => 1 },
    sessionProjections: { register: () => ({ stateOf: session => session.state }) },
  }, Config(options))
  const pre = (messages, agent = target) => hooks['agent/pre-step']({
    agent, signal: f.controller.signal, modelSelection: agent.model.current(),
  }, () => ({ kind: 'enter', messages, startsRequestSeries: true }))
  return { ...f, target, pre, trace, hooks }
}

test('normal input and warning still enter, but the driver gets an exception for unopened handoff claims', async () => {
  const f = await admission()
  const human = { source: { kind: 'user' }, content: [{ type: 'text', text: 'update' }] }
  const work = nextNotice({ ...projection.init(), steps: 78 }, { tokens: 1 }, Config({}))
  for (const warned of [true, false]) {
    f.target.session.state = { ...projection.init(), owner: true, warned }
    const decision = await f.pre([human])
    assert.equal(decision.kind, 'enter')
    assert.equal(decision.messages[0], human)
    assert.equal(decision.startsRequestSeries, true)
  }
  // DSH returns the unopened claim on throw; a `reject` would settle it.
  for (const messages of [[human, work], [work, human]]) {
    await assert.rejects(f.pre(messages), /原会话队列/)
    assert.equal(messages.length, 2)
  }
  f.target.session.state = message(f.target.session.state, work)
  await assert.rejects(f.pre([human]), /原会话队列/)
  f.target.session.state = { ...outgoing(), ended: false }
  await assert.rejects(f.pre([human]), /原会话队列/)
  assert.equal((await f.pre([])).kind, 'reject')
  f.hooks['agent/turn-stopping']({ agent: f.target, signal: f.controller.signal })
  f.target.session.state = tick(f.target.session.state, 'turn/end', { reason: { kind: 'completed' } })
  await assert.rejects(f.pre([human]), /原会话队列/)
  assert.deepEqual(f.trace, [])
})

test('idle cleanup retires only the returned plugin notice, never replacement or unrelated input', async () => {
  for (const stage of ['work', 'resume']) {
    for (const replaced of [false, true]) {
      const f = await admission()
      const human = { id: randomUUID(), source: { kind: 'user' }, content: [] }
      const notice = stage === 'work' ? nextNotice({ ...projection.init(), steps: 78 }, {}, Config({})) : f.target.item
      await assert.rejects(f.pre([notice, human]), /原会话队列|INPUT/)
      const other = { ...notice, id: randomUUID() }
      const returned = replaced ? { ...human, id: notice.id } : notice
      const inbox = f.target.inbox
      inbox.nextTurn = [human, other]
      inbox.nextStep = [returned]
      const removed = []
      inbox.remove = id => removed.push(id)
      const status = status => f.hooks['agent/status']({ agent: f.target, status })
      status('running')
      assert.deepEqual(removed, [])
      status('idle')
      status('idle')
      assert.deepEqual(removed, replaced ? [] : [notice.id])
      assert.deepEqual(inbox.nextTurn, [human, other])
    }
  }
})

test('while a transfer is pending both sides return late input, never forward it or archive', async () => {
  const human = { source: { kind: 'user' }, content: [] }
  for (const afterRead of [false, true]) {
    const f = await admission()
    await assert.rejects(f.pre([human], f.source), /原会话队列/)
    if (afterRead) f.target.session.state = tick(read(message(projection.init(), f.target.item)), 'step/end')
    await assert.rejects(f.pre(afterRead ? [human] : [f.target.item, human]), /INPUT/)
    assert.equal(f.relay.transferring(f.source), false)
    assert.equal(f.dispatched.length, 1)
    assert.deepEqual(f.archived, [])
    assert.deepEqual(f.trace, [])
    assert.equal((await f.pre([human], f.source)).kind, 'enter')
  }
})

test('the source admission guard ends on acceptance, failure, cancellation or expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  for (const action of ['accept', 'forget', 'cancel', 'expire']) {
    const f = await admission()
    assert.equal(f.relay.transferring(f.source), true)
    assert.equal(f.relay.transferring(f.target), false)
    if (action === 'accept') await f.accept(f.target)
    if (action === 'forget') f.relay.forget(f.target)
    if (action === 'cancel') f.controller.abort()
    if (action === 'expire') t.mock.timers.tick(300001)
    assert.equal(f.relay.transferring(f.source), false, action)
  }
  const f = fixture()
  const ready = Promise.withResolvers(), resume = Promise.withResolvers()
  f.ctx.sessionController.create = async () => { ready.resolve(); await resume.promise; throw new Error() }
  const launch = f.relay.start(f.source, config)
  await ready.promise
  assert.equal(f.relay.transferring(f.source), true)
  t.mock.timers.tick(15001)
  assert.equal(f.relay.transferring(f.source), false)
  resume.resolve()
  await assert.rejects(launch)
  assert.deepEqual(f.dispatched, [])
})

test('the last allowed step can hand off, but another turn cannot exceed the safety cap', async () => {
  for (const [options, cap] of [[{}, 90], [{ stepLimit: 5 }, 90], [{ stepLimit: 100 }, 112]]) {
    const f = await admission(options)
    const request = [{ source: { kind: 'user' }, content: [{ type: 'text', text: 'new' }] }]
    f.target.session.state = { ...projection.init(), steps: cap - 1, ended: true, final: true }
    const decision = await f.pre(request)
    assert.equal(decision.messages.at(-1).source.phase, 'work')
    assert.match(decision.messages.at(-1).content[0].text, /本轮是新任务/)
    f.target.session.state = tick(f.target.session.state, 'step/end')
    await assert.rejects(f.pre(request), /步骤保护上限/)
    assert.deepEqual(f.trace, [])
  }
})

test('a proposed or already projected resume only verifies; acceptance waits for a complete first step', async () => {
  for (const projected of [false, true]) {
    const f = await admission()
    const { target, trace } = f
    const context = { source: { kind: 'runtime-context' } }
    if (projected) target.session.state = message(projection.init(), target.item)
    const proposal = projected ? [context] : [target.item, context]
    assert.deepEqual((await f.pre(proposal)).messages, proposal)
    assert.deepEqual(trace, ['verify'])
    if (!projected) target.session.state = message(projection.init(), target.item)
    const first = read(target.session.state, doc)
    assert.equal(first.verified, true)
    await assert.rejects(f.relay.accept(target, first, target.model.current()), 'no step/end yet')
    assert.equal(f.records.get(f.source.id).stage, 'sent')
    target.session.state = tick(first, 'step/end')
    const decision = await f.pre([context])
    assert.equal(decision.startsRequestSeries, true)
    assert.equal(decision.messages[0], context)
    assert.equal(decision.messages[1].source.phase, 'accepted')
    assert.deepEqual(trace, ['verify', 'accept'])
    target.session.state = message(target.session.state, decision.messages[1])
    assert.equal(target.session.state.accepted, true)
    assert.deepEqual(f.archived, [])
    f.work(target)
    await f.relay.finish(target)
    assert.deepEqual(f.archived, [f.source.id])
  }
})

test('no read, partial, mismatched, multiple or failed first calls never invoke accept or retry', async () => {
  for (const [code, attempt] of [['STEP', s => s], ['ARGS', s => read(s, doc, { limit: 2 })], ['DIGEST', s => read(s, doc + '!')],
    ['TOOL', s => call(s,'other','read')],
    ['READ', s => result(call(s, 'id', loadTool), 'id', true)]]) {
    const f = await admission()
    await f.pre([f.target.item])
    f.target.session.state = tick(attempt(message(projection.init(), f.target.item)), 'step/end')
    await assert.rejects(f.pre([]), new RegExp(`首步读取 · ${code}】`))
    assert.deepEqual(f.trace, ['verify'])
    await f.relay.finish(f.target)
    await f.restart().start(f.source, config)
    assert.equal(f.created.length, 1)
    assert.deepEqual(f.archived, [])
    assert.equal(projection.wire.view(f.target.session.state), null)
  }
})

test('admission errors distinguish pre-read from post-read checks without disclosing details', async () => {
  for (const [code, mutate] of [
    ['EXPIRED', f => f.relay.forget(f.target)],
    ['PERMISSION', f => { f.target.session.permission = 'read-only' }],
    ['DIRECTORY', f => { f.source.session.cwd = 'not-for-display' }],
    ['MODEL', f => f.target.model.select({ provider: 'offline', model: 'not-for-display' })],
    ['BUSY', f => f.source.inbox.nextTurn.push({})],
    ['SNAPSHOT', f => { f.files.set('a','changed') }],
    ['TARGET', f => f.target.statusInfo.pendingInput.push('question')],
  ]) {
    const f = await admission()
    const after = ['SNAPSHOT', 'TARGET'].includes(code)
    if (after) {
      await f.pre([f.target.item])
      f.target.session.state = tick(read(message(projection.init(), f.target.item)), 'step/end')
    }
    mutate(f)
    await assert.rejects(f.pre(after ? [] : [f.target.item]), error => {
      assert.ok(error.message.includes(`【${after ? '读取后复核' : '读取前'} · ${code}】`), code)
      for (const privateValue of ['not-for-display', f.source.id, f.target.id, f.target.item.source.link.ticket]) {
        assert.ok(!error.message.includes(privateValue))
      }
      return true
    })
    assert.equal(f.records.get(f.source.id).stage, 'sent')
    assert.deepEqual(f.archived, [])
  }
})

test('resume notices keep the hop count internal on consecutive handoffs', () => {
  const first = resumeNotice(outgoing(), 'middle')
  const second = resumeNotice({ ...outgoing(), incoming: first.source.link }, 'last')
  for (const [index, notice] of [first, second].entries()) {
    assert.equal(notice.source.link.depth, index + 1)
    assert.equal(notice.source.summary, '自动续接')
    assert.match(notice.content[0].text, /^<system-reminder>\n自动续接\n首步只调用一次 handoff_load/)
  }
})

test('default unlimited relay still requires work, changed tasks, owner consent and a safe snapshot', () => {
  assert.equal(Config({}).autoContinue, true)
  assert.equal(Config({}).maxContinuations, 0)
  const start = outgoing()
  assert.equal(canRelay(start, config), true)
  assert.equal(canRelay(start, { ...config, autoContinue: false }), false)
  for (const state of [{ owner: false }, { completed: true }, { planning: true }, { failed: true }, { unsafe: true }, { written: false }]) {
    assert.equal(canRelay({ ...start, ...state }, config), false)
  }
  const incoming = { ...resumeNotice(start, 'next').source.link, depth: 100 }
  const changed = { ...outgoing(doc + '\n2. 运行回归测试。'), incoming, accepted: true, worked: true }
  changed.ref.id = incoming.ref.id
  assert.equal(canRelay(changed, config), true)
  assert.equal(canRelay({ ...changed, worked: false }, config), false)
  assert.equal(canRelay(changed, { ...config, maxContinuations: 100 }), false)
  assert.equal(canRelay(changed, { ...config, maxContinuations: 101 }), true)
  const same = snapshotInfo(doc.replace('。', ' ! ') + '\n## 必要上下文\n结果已更新。')
  assert.equal(canRelay({ ...changed, saved: same }, config), false)
  for (const reason of ['等待用户确认', '需人工授权', '请先确认', '需要用户选择', 'awaiting approval', '无法继续']) {
    assert.equal(canRelay(outgoing(doc + '\n' + reason), config), false, reason)
  }
  for (const reason of ['无需人工确认。', '没有待确认项。', '无需等待用户回复，运行测试。', '无待确认或运行中事项。', 'not blocked']) {
    assert.equal(canRelay(outgoing(doc + '\n' + reason), config), true, reason)
  }
  assert.ok(!canRelay(outgoing(doc + '\n无待确认项，但等待用户授权。'), config))
})

test('abnormal end or interrupted handoff never dispatches', async () => {
  const f = fixture()
  for (const reason of ['aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked']) {
    f.source.session.state = outgoing(doc, reason)
    await f.relay.start(f.source, config)
  }
  assert.equal(f.created.length, 0)
})

test('concurrent launch, duplicate idle, restart and repeated finish produce one delivery and one archive', async () => {
  const f = fixture()
  const [target, duplicate] = await Promise.all([f.relay.start(f.source, config), f.relay.start(f.source, config)])
  assert.ok(target)
  assert.equal(duplicate, undefined)
  assert.equal(f.records.get(f.source.id).stage, 'sent')
  const restarted = f.restart()
  await restarted.start(f.source, config)
  assert.throws(() => restarted.verify(target, target.item.source.link, target.model.current()))
  await f.accept(target)
  assert.equal(f.records.get(f.source.id).stage, 'accepted')
  target.status = 'running'
  assert.deepEqual(f.archived, [])
  await Promise.all([f.relay.finish(target), f.relay.finish(target)])
  await f.restart().start(f.source, config)
  assert.equal(f.records.get(f.source.id).stage, 'archived')
  assert.deepEqual(f.archived, [f.source.id])
  assert.equal(f.dispatched.length, 1)
  assert.equal(f.created.length, 1)
})

test('only a committed automatic takeover names its target, and title errors never block archive', async () => {
  for (const mode of ['empty', 'legacy', 'named', 'error', 'interrupted']) {
    const f = fixture(), writes = []
    if (mode !== 'legacy') f.source.session.state.saved.title = '验证 v2.0 导出'
    f.ctx.get = key => key === 'sessionTitle' && {
      get: () => mode === 'named' ? { title: '我的标题' } : undefined,
      rename(session, title) {
        writes.push({ session, title })
        if (mode === 'error') throw new Error('unavailable')
      },
    }
    const target = await f.relay.start(f.source, config)
    await f.accept(target)
    assert.equal(writes.length, 0)
    if (mode === 'interrupted') target.session.state = { ...target.session.state, unsafe: true }
    await Promise.all([f.relay.finish(target), f.relay.finish(target)])
    assert.deepEqual(f.archived, mode === 'interrupted' ? [] : [f.source.id])
    assert.equal(writes.length, ['empty', 'legacy', 'error'].includes(mode) ? 1 : 0)
    if (writes.length) {
      assert.equal(writes[0].session, target.session)
      assert.equal(writes[0].title, mode === 'legacy' ? '交接任务' : '验证 v2.0 导出')
    }
  }
})

test('a later revision of the same task cannot supply a title or authorize archive', async () => {
  const f = fixture(), writes = []
  f.ctx.get = () => ({ get: () => undefined, rename: (_, title) => writes.push(title) })
  const target = await f.relay.start(f.source, config)
  await f.accept(target)
  const state = target.session.state, text = doc.replace('导出空表格', '另一个任务')
  f.files.set('a', text)
  target.session.state = { ...state, ref: { ...state.ref, revision: randomUUID() }, saved: snapshotInfo(text) }
  await assert.rejects(f.relay.finish(target))
  assert.deepEqual(writes, [])
  assert.deepEqual(f.archived, [])
  assert.equal(f.records.get(f.source.id).stage, 'retained')
})

test('a read miss arriving during archive checks keeps the source and skips naming', async () => {
  const f = fixture(), writes = []
  const target = await f.relay.start(f.source, config)
  await f.accept(target)
  f.ctx.get = () => ({ get: () => undefined, rename: (_, title) => writes.push(title) })
  const inspect = f.ctx.sessionController.state
  f.ctx.sessionController.state = request => {
    if (request.sessionId === target.id) {
      const reading = call(target.session.state, 'miss', 'read', { file_path: 'missing.js' })
      target.session.state = tick(reading, 'tool/result', { message: { toolCallId: 'miss', isError: true }, error: { code: 'FS_NOT_FOUND' } })
    }
    return inspect(request)
  }
  await assert.rejects(f.relay.finish(target), { handoffCode: 'INTERRUPTED' })
  assert.deepEqual(writes, [])
  assert.deepEqual(f.archived, [])
})

test('synchronous title listeners cannot cancel or resume the source behind the final check', async () => {
  for (const change of ['abort', 'resume']) {
    const f = fixture(), stop = new AbortController()
    const target = await f.relay.start(f.source, config)
    await f.accept(target)
    f.ctx.get = () => ({ get: () => undefined, rename() {
      if (change === 'abort') stop.abort()
      else f.source.status = 'running'
    } })
    await assert.rejects(f.relay.finish(target, stop.signal), { handoffCode: change === 'abort' ? 'INTERRUPTED' : 'BUSY' })
    assert.deepEqual(f.archived, [])
    assert.equal(f.records.get(f.source.id).stage, 'retained')
  }
})

test('an admitted successor can confirm takeover without any further business tool', async () => {
  const f = fixture()
  const target = await f.relay.start(f.source, config)
  await f.accept(target)
  target.session.state = tick(target.session.state, 'step/end')
  target.session.state = tick(target.session.state, 'turn/end', { reason: { kind: 'completed' } })
  await f.relay.finish(target)
  assert.deepEqual(f.archived, [f.source.id])
})

test('ambiguous creation failure retains the reservation across restart', async () => {
  const f = fixture()
  let attempts = 0
  f.ctx.sessionController.create = async () => { attempts++; throw new Error('offline') }
  await assert.rejects(f.relay.start(f.source, config), { handoffCode: 'CREATE' })
  await f.restart().start(f.source, config)
  assert.equal(attempts, 1)
  assert.equal(f.records.get(f.source.id).stage, 'reserved')
  assert.deepEqual(f.dispatched, [])
})

test('a new ticket on a reused session can dispatch once without replaying the previous reservation', async () => {
  const f = fixture(), original = f.source.session.state
  const first = await f.relay.start(f.source, config)
  f.relay.forget(first)
  const second = { ...outgoing(), steps: 82, ref: { ...original.ref, revision: randomUUID() } }
  f.source.session.state = second
  const target = await f.relay.start(f.source, config)
  assert.ok(target)
  await f.accept(target)
  await f.relay.finish(target)
  assert.deepEqual(f.archived, [f.source.id])
  for (const state of [original, second]) {
    f.source.session.state = state
    await f.restart().start(f.source, config)
  }
  assert.equal(f.dispatched.length, 2)
})

test('a later ticket waits for an overlapping failed launch without replaying either ticket', async () => {
  const f = fixture(), original = f.source.session.state
  const creating = Promise.withResolvers(), resume = Promise.withResolvers()
  const create = f.ctx.sessionController.create
  f.ctx.sessionController.create = async () => {
    creating.resolve()
    await resume.promise
    throw new Error('uncertain creation')
  }
  const failed = assert.rejects(f.relay.start(f.source, config), { handoffCode: 'CREATE' })
  await creating.promise
  f.ctx.sessionController.create = create
  const second = f.agent('a').session.state
  f.source.session.state = second
  const attempts = [f.relay.start(f.source, config), f.relay.start(f.source, config)]
  resume.resolve()
  await failed
  const targets = (await Promise.all(attempts)).filter(Boolean)
  assert.equal(targets.length, 1)
  assert.equal(targets[0].item.source.link.ticket, second.outgoing)
  await f.accept(targets[0])
  await f.relay.finish(targets[0])
  assert.deepEqual(f.records.get(f.source.id), { ticket: original.outgoing, stage: 'reserved' })
  for (const state of [original, second]) {
    f.source.session.state = state
    await f.restart().start(f.source, config)
  }
  assert.equal(f.dispatched.length, 1)
})

test('concurrent workspaces cannot exchange receipts, models, file contents or archive targets', async () => {
  const f = fixture()
  f.files.set('b', doc + '\n2. 核实第二份样本。')
  const second = f.agent('b')
  const [a, b] = await Promise.all([f.relay.start(f.source, config), f.relay.start(second, config)])
  assert.throws(() => f.relay.verify(b, a.item.source.link, b.model.current()))
  assert.throws(() => f.relay.verify(a, a.item.source.link, { ...a.model.current(), reasoningEffort: 'low' }))
  await f.accept(b, f.files.get('b'))
  f.work(b)
  f.files.set('a', f.files.get('b'))
  await assert.rejects(f.accept(a))
  await f.relay.finish(b)
  assert.deepEqual(f.archived, [second.id])
  assert.equal(f.records.get(f.source.id).stage, 'sent')
})

test('two simultaneous handoffs archive only their matching idle sources after independent work', async () => {
  const f = fixture()
  f.files.set('b', doc + '\n2. 独立样本。')
  const second = f.agent('b')
  const [a, b] = await Promise.all([f.relay.start(f.source, config), f.relay.start(second, config)])
  await Promise.all([f.accept(a), f.accept(b, f.files.get('b'))])
  assert.deepEqual(f.archived, [])
  f.work(b)
  await f.relay.finish(b)
  assert.deepEqual(f.archived, [second.id])
  f.work(a)
  await Promise.all([f.relay.finish(a), f.relay.finish(b), f.relay.finish(a)])
  assert.deepEqual(f.archived, [second.id, f.source.id])
  assert.equal(f.created.length, 2)
  for (const source of [f.source, second]) assert.equal(f.records.get(source.id).stage, 'archived')
})

test('two sources contending for the same working directory cannot dispatch concurrently', async () => {
  const f = fixture()
  const second = f.agent('a')
  await Promise.allSettled([f.relay.start(f.source, config), f.relay.start(second, config)])
  assert.equal(f.created.length, 1)
  assert.equal(f.dispatched.length, 1)
})

test('a running successor keeps its lease even if the original agent is restored', async () => {
  const f = fixture()
  const target = await f.relay.start(f.source, config)
  await f.accept(target)
  target.status = 'running'
  await f.relay.finish(target)
  const manual = f.source.session.state.ref.id
  f.source.session.state = { ...projection.init(), owner: true, manual }
  await assert.rejects(f.relay.load(f.source), { handoffCode: 'BUSY' })
  f.relay.release(target)
  assert.equal((await f.relay.load(f.source)).ref.id, manual)
  f.relay.release(f.source)
})

test('cancellation after enqueue prevents both replacement and deletion of the last good revision', async () => {
  for (const status of ['complete', 'pause']) {
    const f = fixture(), rows = new Map(), turn = new AbortController()
    const store = createSnapshots({
      get: id => rows.get(id), put: async (id, row) => rows.set(id, row), delete: async id => rows.delete(id),
    })
    const { scope } = f.relay.location(f.source)
    const ref = await store.save(scope, doc)
    f.source.session.state = { ...projection.init(), owner: true, manual: ref.id, verified: true, reviewed: true, worked: true, ref }
    const method = status === 'complete' ? 'complete' : 'save'
    const relay = f.restart({ ...store, [method](...args) {
      const queued = store[method](...args)
      turn.abort()
      return queued
    } })
    const args = status === 'complete' ? { status } : { status, items: [{ todo: '更新', next: ['检查'] }] }
    await assert.rejects(relay.save(f.source, args, turn.signal))
    assert.ok(turn.signal.aborted)
    assert.equal(await store.verify(scope, ref), doc)
    relay.release(f.source)
  }
})

test('changing a receipt field or changing the snapshot after acceptance cannot authorize archive or redispatch', async () => {
  const f = fixture()
  const target = await f.relay.start(f.source, config)
  const link = target.item.source.link
  for (const altered of [{ depth: 2 }, { recent: [] }, { lines: 1 }, { projects: [] }]) {
    assert.throws(() => f.relay.verify(target, { ...link, ...altered }, target.model.current()), { handoffCode: 'LINK' })
  }
  await f.accept(target)
  f.work(target)
  f.files.set('a', 'changed')
  await assert.rejects(f.relay.finish(target))
  await f.restart().start(f.source, config)
  assert.equal(f.created.length, 1)
  assert.equal(f.records.get(f.source.id).stage, 'retained')
  assert.deepEqual(f.archived, [])
})

test('pending input, activity, invalid file, remote directory and unload prevent creation', async () => {
  for (const mutate of [f => f.source.statusInfo.pendingInput.push({}), f => f.source.statusInfo.queue.push({}),
    f => { f.ctx.waterfall = async () => [{}] }, f => f.files.set('a', 'different'),
    f => { f.source.session.host = 'remote' }, f => f.controller.abort()]) {
    const f = fixture()
    mutate(f)
    await assert.rejects(f.relay.start(f.source, config))
    assert.equal(f.created.length, 0)
  }
})

test('different, unknown or changed permissions must not be silently inherited or downgraded', async () => {
  for (const permission of ['custom', 'danger-full-access', 'read-only', undefined]) {
    const f = fixture()
    f.source.session.permission = permission
    await assert.rejects(f.relay.start(f.source, config))
    assert.equal(f.dispatched.length, 0)
  }
  const f = fixture()
  const target = await f.relay.start(f.source, config)
  target.session.permission = f.source.session.permission = 'danger-full-access'
  await assert.rejects(f.accept(target))
  await f.restart().start(f.source, config)
  assert.equal(f.created.length, 1)
  assert.deepEqual(f.archived, [])
})

test('a cancellation while rechecking the read cannot commit a stale receipt', async () => {
  const f = await admission()
  const { target } = f
  await f.pre([target.item])
  target.session.state = tick(read(message(projection.init(), target.item)), 'step/end')
  const inspect = f.ctx.sessionController.state
  f.ctx.sessionController.state = request => {
    if (request.sessionId === target.id) {
      target.session.state = tick(target.session.state, 'turn/end', { reason: { kind: 'aborted' } })
    }
    return inspect(request)
  }
  await assert.rejects(f.pre([]), /未通过校验/)
  assert.equal(f.records.get(f.source.id).stage, 'sent')
  await f.restart().start(f.source, config)
  assert.equal(f.created.length, 1)
  assert.deepEqual(f.archived, [])
})

test('cancellation or a late queue during durable acceptance retains the source and never publishes a receipt', async () => {
  for (const issue of ['cancel', 'context', 'mixed', 'permission', 'source', 'activity']) {
    const f = await admission()
    const { target } = f
    await f.pre([target.item])
    target.session.state = tick(read(message(projection.init(), target.item)), 'step/end')
    const put = f.table.put
    f.table.put = async (id, record) => {
      await put(id, record)
      if (record.stage !== 'accepted') return
      if (issue === 'cancel') f.controller.abort()
      else if (issue === 'permission') target.session.permission = 'read-only'
      else if (issue === 'source') f.source.statusInfo.pendingInput.push('question')
      else if (issue === 'activity') f.ctx.waterfall = async () => [{ kind: 'work' }]
      else {
        target.statusInfo.queue.push({ placement: 'context' })
        if (issue === 'mixed') target.statusInfo.queue.push({ placement: 'queued' })
      }
    }
    const reason = { cancel: { name: 'AbortError' }, context: /· CONTEXT/, mixed: /· TARGET/, permission: /· PERMISSION/, source: /· BUSY/, activity: /· BUSY/ }
    await assert.rejects(f.pre([]), reason[issue])
    assert.equal(projection.wire.view(target.session.state), null)
    assert.equal(f.records.get(f.source.id).stage, 'retained')
    await f.restart().start(f.source, config)
    assert.equal(f.created.length, 1)
    assert.deepEqual(f.archived, [])
  }
})

test('a pending question or user queue blocks the receipt before navigation', async () => {
  for (const field of ['pendingInput', 'queue']) {
    const f = fixture()
    const target = await f.relay.start(f.source, config)
    target.statusInfo[field].push('question')
    await assert.rejects(f.accept(target))
    assert.equal(projection.wire.view(target.session.state), null)
    assert.equal(f.records.get(f.source.id).stage, 'sent')
  }
})

test('only a missing project read can recover on a later successful work step', async () => {
  for (const [tool, code, recoverable] of [['read', 'FS_NOT_FOUND', true], ['read', 'APPROVAL_REJECTED', false],
    ['read', 'ABORTED', false], ['write', 'FS_NOT_FOUND', false]]) {
    const f = fixture()
    const target = await f.relay.start(f.source, config)
    await f.accept(target)
    target.status = 'running'
    const batch = call(call(target.session.state, 'miss', tool, { file_path: 'missing.js' }), 'sibling', 'read', { file_path: 'other.js' })
    const failure = tick(batch, 'tool/result', { message: { toolCallId: 'miss', isError: true }, error: { code } })
    target.session.state = tick(result(failure, 'sibling'), 'step/end')
    await f.relay.finish(target)
    assert.deepEqual(f.archived, [])
    f.work(target)
    await f.relay.finish(target)
    assert.deepEqual(f.archived, recoverable ? [f.source.id] : [], `${tool}: ${code}`)
  }
})

test('errors, questions and cancellation prevent archive even alongside a successful tool', async () => {
  for (const stop of [s => result(call(s, 'bad', 'pwsh'), 'bad', true), s => call(s, 'ask', 'ask_user_question'),
    s => tick(s, 'turn/end', { reason: { kind: 'aborted' } }), s => tick(s, 'turn/end', { reason: { kind: 'error' } })]) {
    const f = fixture()
    const target = await f.relay.start(f.source, config)
    await f.accept(target)
    f.work(target)
    target.session.state = stop(target.session.state)
    await f.relay.finish(target)
    await f.restart().start(f.source, config)
    assert.equal(f.created.length, 1)
    assert.deepEqual(f.archived, [])
  }
})

test('archive failure, queued input or cancellation during checks retain the source without retry', async () => {
  for (const failure of ['throw', 'unconfirmed', 'source', 'target', 'cancel']) {
    const f = fixture()
    const target = await f.relay.start(f.source, config)
    await f.accept(target)
    f.work(target)
    let attempted = 0
    const stop = new AbortController()
    f.ctx.workspaceController.archiveSession = async () => {
      attempted++
      if (failure === 'throw') throw new Error('unavailable')
      return { archivedSessionIds: [] }
    }
    if (failure === 'source') f.source.statusInfo.queue.push({})
    if (failure === 'target') target.statusInfo.queue.push({})
    if (failure === 'cancel') f.ctx.waterfall = async () => { stop.abort(); return [] }
    await assert.rejects(f.relay.finish(target, stop.signal))
    await f.relay.finish(target)
    await f.restart().start(f.source, config)
    assert.equal(attempted, ['throw', 'unconfirmed'].includes(failure) ? 1 : 0, failure)
    assert.equal(f.created.length, 1)
    assert.equal(f.records.get(f.source.id).stage, 'retained')
  }
})
