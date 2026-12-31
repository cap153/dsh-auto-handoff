import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { acceptedNotice, canRelay, cleanTool, completeText, digest, file, guard, loadTool, manualResume,
  needsReview, nextNotice, prepare, projection, readyToAccept, resumeNotice, resumeText, reviewNotice,
  saveTool, scopeNotice } from '../src/v5/handoff.js'
import { parseIndex, renderIndex, requestedProjects, requestedResume } from '../src/v5/projects.js'
import { legacyPath, projectTarget, verifyLegacy, verifyProjects } from '../src/v5/records.js'
import { createCleanup } from '../src/v5/tools.js'
import { bindPolicy } from '@local/dsh-auto-handoff/preset'

const config = { autoContinue: true, stepLimit: 1, tokenLimit: 10000 }
const doc = '## 待办与验收\n核实表头。\n## 下一步\n运行导出测试。'
const a = `A/${file}`, b = `B/${file}`, numbered = `HANDOFF-${randomUUID()}.md`
const first = '交接项目：["A","B"]\n分别测试导出'
const local = { kind: 'user' }
const tick = (s, type, data = {}) => projection.stateSchema.parse(JSON.parse(JSON.stringify(projection.apply(s, { type, data }))))
const message = (s, data) => tick(s, 'user/message', data)
const user = (text, source = local, s = projection.init()) => message(s, { source, content: [{ type: 'text', text }] })
const notice = s => nextNotice(s, { tokens: 0 }, config)
const steer = s => message(s, notice(s))
const start = () => steer(tick(user(first), 'step/end'))
const call = (s, name, args = {}) => tick(s, 'tool/call', { name, arguments: JSON.stringify(args), callId: 't' })
const result = (s, text, meta, isError = false) => tick(tick(s, 'tool/result', {
  message: { toolCallId: 't', isError, content: [{ type: 'text', text }] }, meta,
}), 'step/end')
const item = project => ({ project, todo: project + '目标', next: ['检查表头'] })
const done = project => ({ project, done: true })
const save = (...items) => ({ status: 'continue', items })
const complete = (...items) => ({ status: 'complete', items })
function commit(s, args, overrides = {}) {
  assert.equal(guard(s, saveTool, args), undefined)
  const draft = prepare(args, s.projects)
  const meta = draft.complete ? { outcome: 'complete', ref: s.ref } : {
    outcome: 'saved', ref: { id: s.ref?.id ?? randomUUID(), revision: randomUUID() },
    digest: draft.saved.digest, projects: draft.projects,
  }
  return result(call(s, saveTool, args), 'receipt', { ...meta, ...overrides })
}
function rendered(path, text) {
  const lines = text.split('\n')
  return `<path>${path}</path>\n<type>file</type>\n<content>\n${lines.map((line, i) => `${i + 1}: ${line}`).join('\n')}\n\n(End of file - total ${lines.length} lines)\n</content>`
}
function read(s, file_path, text) {
  assert.equal(guard(s, 'read', { file_path }), undefined)
  return result(call(s, 'read', { file_path }), rendered(file_path, text))
}
const work = (s, isError = false) => result(call(s, 'read', { file_path: 'B/source.js' }), 'checked', undefined, isError)
const review = s => message(s, reviewNotice(s.projects))

test('positive literal requests only; never infer from stacks, examples, unsafe paths or duplicated names', () => {
  for (const text of ['审查 B', '请帮我审查一下 B 项目。', '请只审查项目 B', '检查 B 的代码', '请检查 B 项目的登录页面', '不要改 A，只审查 B', 'review B']) {
    assert.deepEqual(requestedProjects(text), ['B'], text)
  }
  assert.deepEqual(requestedProjects('请分别审查 A 和 B 两个项目，先看导出。'), ['A', 'B'])
  assert.deepEqual(requestedProjects('请审查 `项目 二`'), ['项目 二'])
  for (const text of ['不要审查 A', 'A 和 B 是同一技术栈', '示例：审查 B', '审查 ../B', '审查 B/child', '审查 A 和 a', '审查 CON', '审查 B 或 A']) {
    assert.equal(requestedProjects(text), undefined, text)
  }
  assert.throws(() => requestedResume('阅读 ../B/HANDOFF.md 继续执行'))
  assert.equal(requestedResume(resumeText), undefined)
})

test('only a direct human can bind distinct portable children or request recovery or deletion', () => {
  for (const names of [['..', 'B'], ['A', 'a'], ['A', 'B.'], ['A', 'B '], ['A/B', 'B'], ['A', 'C:\\B'],
    ['A', 'CON'], ['A', 'LPT1.txt'], ['A'], ['A', 'B', 'B'], ['A', 'Ｂ'], [...'ABCDEFGHI']]) {
    assert.ok(user('交接项目：' + JSON.stringify(names)).failed, JSON.stringify(names))
  }
  assert.ok(user('交接项目：A,B').failed)
  for (const source of [{ kind: 'user', principal: 'remote' }, { kind: 'time-context' }]) {
    for (const text of [first, resumeText, manualResume(randomUUID()), `确认清理旧交接 ${randomUUID()}`]) {
      const s = user(text, source)
      assert.ok(!s.projects && !s.legacy && !s.manual && !s.cleanup && !s.owner)
    }
  }
  assert.ok(!user('A 和 B 用相同技术栈').projects)
  assert.deepEqual(user(first).projects, ['A', 'B'])
  assert.deepEqual(message(user('检查 B'), scopeNotice(['B'])).projects, ['B'])
  assert.ok(message(user(first), scopeNotice(['B'])).failed)
})

test('submit every current project exactly once and in order, or do not commit', () => {
  const s = start()
  assert.match(notice(s).content[0].text, /\["A","B"\]/)
  for (const args of [save(item('A')), save(item('B'), item('A')), save(item('A'), item('A')), save(item('A'), item('C')),
    save(item('A'), { ...item('B'), done: true }), save(done('A'), done('B')), complete(), complete(done('A')),
    complete(done('A'), item('B')), save(item('A'), { ...item('B'), context: 'password=unsafeexample' })]) {
    assert.ok(guard(s, saveTool, args))
    assert.equal(prepare(args, s.projects), undefined)
    assert.ok(!canRelay(call(s, saveTool, args), config))
  }
  const all = commit(s, complete(done('A'), done('B')))
  assert.ok(all.completed && !all.ref && !canRelay(all, config))
  const blocked = commit(s, save({ ...item('A'), context: '等待用户确认' }, item('B')))
  assert.match(notice(blocked).source.summary, /BLOCKED/)
  assert.ok(!canRelay(blocked, config))
})

test('one atomic revision admits only pending projects; changed project receipts never authorize relay', () => {
  const args = save(done('A'), item('B')), s = start()
  const draft = prepare(args, s.projects)
  assert.deepEqual(draft.projects, ['B'])
  assert.doesNotMatch(draft.text, /【A】/)
  for (const projects of [undefined, ['A'], ['A', 'B']]) assert.ok(commit(s, args, { projects }).failed)
  const saved = commit(s, args)
  assert.ok(canRelay(saved, config))
  assert.doesNotMatch(JSON.stringify(saved), /检查表头|B目标/)
  const resume = resumeNotice(steer(saved), 'target')
  assert.deepEqual(resume.source.link.projects, ['B'])
  const target = message(projection.init(), resume)
  const receipt = { outcome: 'loaded', ref: saved.ref, digest: saved.saved.digest, projects: ['B'] }
  for (const projects of [undefined, ['A'], ['A', 'B']]) assert.ok(result(call(target, loadTool), draft.text, { ...receipt, projects }).failed)
  const loaded = result(call(target, loadTool), draft.text, receipt)
  assert.ok(readyToAccept(loaded))
  const accepted = message(loaded, acceptedNotice(loaded.incoming.ticket, loaded.projects))
  assert.ok(guard(accepted, saveTool, complete(done('B'))))
  const checked = work(accepted)
  assert.ok(guard(checked, saveTool, save(item('A'), item('B'))))
  assert.ok(commit(checked, complete(done('B'))).completed)
  const fresh = user('新任务', local, tick(checked, 'turn/end', { reason: { kind: 'completed' } }))
  assert.ok(!fresh.projects && !fresh.incoming && !fresh.worked && !fresh.ref)
})

test('project tools cannot leave the selected directory, revive a completed project or delegate', () => {
  const s = message(user('审查 B'), scopeNotice(['B']))
  for (const name of ['subagent', 'subagent_fork', 'freepi_subagent']) assert.ok(guard(s, name, {}))
  for (const name of ['write', 'read', 'edit']) {
    for (const file_path of ['A/x', 'B/../A/x', 'B/.. /A/x', 'B\\x', 'B/./x', 'b/x', '/B/x', 'B/x:stream', 'B//x', a, b]) {
      assert.ok(guard(s, name, { file_path }), file_path)
    }
    assert.equal(guard(s, name, { file_path: 'B/lib/a.js' }), undefined)
  }
  for (const name of ['grep', 'glob']) {
    for (const path of [undefined, '.', 'A', 'B/../A']) assert.ok(guard(s, name, { path }))
    assert.equal(guard(s, name, { path: 'B' }), undefined)
  }
  for (const path of ['A/x', 'B/../A/x', b]) {
    assert.ok(guard(s, 'apply_patch', { input: `*** Begin Patch\n*** Update File: B/x\n*** Move to: ${path}\n*** End Patch` }))
  }
})

test('blocked, cancelled, changed mode, failed and incomplete saves cannot auto-dispatch', () => {
  const s = start(), args = save(item('A'), item('B'))
  const pending = call(s, saveTool, args), saved = commit(s, args)
  for (const bad of [pending, result(pending, '', undefined, true), result(pending, 'ok'), tick(saved, 'sandbox/mode'),
    tick(saved, 'workspace-root/change'), tick(saved, 'turn/end', { reason: { kind: 'aborted' } }), user('修改要求', local, saved)]) {
    assert.ok(!canRelay(bad, config))
    assert.ok(!notice(bad).source.automatic)
  }
  assert.equal(notice(tick(pending, 'step/end')).source.phase, 'final')
})

test('legacy root and UUID imports are first-line only, read-only, and require successful independent review', () => {
  for (const path of [file, numbered]) {
    const command = `阅读 ${path} 继续执行`
    for (const other of ['示例：' + command, '新任务\n' + command, command + '吗？']) assert.ok(!user(other).legacy)
    const s = user(command + '\r\n普通表格已通过。')
    for (const args of [{ offset: 2 }, { limit: 0 }, { limit: 2001 }, { sandbox_permissions: 'workspace-write' }, { justification: '' }, { file_path: a }]) {
      assert.ok(guard(s, 'read', { file_path: path, ...args }))
    }
    const seen = read(s, path, '# 旧任务\n空表格导出')
    assert.ok(needsReview(seen))
    assert.doesNotMatch(JSON.stringify(seen), /空表格/)
    for (const prev of [seen, review(seen), work(review(seen), true)]) assert.ok(guard(prev, saveTool, complete()))
    const checked = work(review(seen))
    for (const name of ['read', 'write', 'edit']) assert.ok(guard(checked, name, { file_path: path }))
    const imported = commit(checked, save({ todo: '核实空表格', next: ['运行测试'] }))
    assert.ok(imported.ref && !imported.legacy && !imported.written)
    assert.ok(guard(imported, 'write', { file_path: path }))
    const closed = read(s, path, completeText)
    assert.ok(closed.completed && !needsReview(closed) && !canRelay(closed, config))
  }
})

test('manual reads check actual completeness, retry bad calls at most twice and stay inside cwd', () => {
  const cwd = resolve('fixture'), s = steer(user(resumeText))
  for (const file_path of [file, './' + file, resolve(cwd, file)]) {
    const args = { file_path, offset: 1, limit: 200 }
    assert.equal(guard(s, 'read', args, cwd), undefined)
    assert.ok(needsReview(result(call(s, 'read', args), rendered(file, doc))))
  }
  for (const file_path of [resolve(cwd, '..', file), resolve(cwd, 'A', file), '../' + file, 'A/../' + file]) {
    assert.ok(guard(s, 'read', { file_path }, cwd))
  }
  const part = result(call(s, 'read', { file_path: file, limit: 1 }), '<content>\n1: test\n\n(Showing lines 1-1 of 4. Use offset=2 to continue.)\n</content>')
  assert.ok(!needsReview(part) && !part.failed && part.legacyIssue === 'FILE_PARTIAL')
  assert.ok(needsReview(read(steer(part), file, doc)))
  const invalid = state => result(call(state, 'read', { file_path: file, limit: 10000 }), '', undefined, true)
  const once = invalid(s)
  assert.ok(!once.failed && guard(once, 'write', { file_path: 'x' }))
  assert.ok(needsReview(read(steer(once), file, doc)))
  const end = invalid(steer(invalid(steer(once))))
  assert.ok(end.failed && notice(end).source.phase === 'final')
  assert.match(notice(end).source.summary, /FILE_ARGS/)
})

test('legacy records never become ordinary mutation targets, including path aliases and patch moves', () => {
  const s = user('新任务')
  for (const file_path of [file, numbered, a, '../HANDOFF.md', 'b\\handoff.md. ', 'B/HANDOFF.md:stream']) {
    for (const tool of ['write', 'edit', 'read']) assert.ok(guard(s, tool, { file_path }))
    for (const op of ['Add File', 'Update File', 'Delete File', 'Move to']) {
      assert.ok(guard(s, 'apply_patch', { input: `*** Begin Patch\n*** ${op}: ${file_path}\n*** End Patch` }))
    }
  }
  for (const path of ['../' + file, 'A/B/' + file, 'A\\' + file, 'HANDOFF-bad.md', 'A/' + numbered, 'CON/' + file]) {
    assert.ok(!legacyPath(path))
    assert.ok(user(`阅读 ${path} 继续执行`).failed)
  }
})

test('legacy index skips completed projects and checks order, full content and digest before review', () => {
  const index = renderIndex([{ dir: 'A', done: true }, { dir: 'B', digest: digest(doc) }])
  const parent = read(user(resumeText), file, index)
  assert.deepEqual(parent.projects, ['B'])
  assert.ok(!needsReview(parent))
  assert.ok(guard(parent, 'read', { file_path: a }))
  assert.ok(read(parent, b, doc + '!').failed)
  assert.ok(tick(parent, 'workspace-root/change').failed)
  const checked = read(parent, b, doc)
  assert.ok(needsReview(checked))
  assert.deepEqual(checked.legacy.map(r => r.path), [file, b])
  assert.ok(guard(review(checked), 'read', { file_path: 'A/test.js' }))
  assert.ok(commit(work(review(checked)), complete(done('B'))).completed)
  const both = read(user(resumeText), file, renderIndex(['A', 'B'].map(dir => ({ dir, digest: digest(doc) }))))
  assert.ok(guard(both, 'read', { file_path: b }))
  assert.ok(needsReview(read(read(both, a, doc), b, doc)))
  const direct = user(`阅读 ${a}、${b} 继续执行`)
  assert.deepEqual(read(read(direct, a, completeText), b, doc).projects, ['B'])
  assert.ok(read(read(direct, a, completeText), b, completeText).completed)
})

test('malformed indexes, nested indexes, denied, parallel and truncated reads fail closed', () => {
  const index = renderIndex([{ dir: 'A', digest: digest(doc) }])
  for (const text of [index.replace('A/', '../'), index.replace('v1', 'v2'), index.replace(digest(doc), '-'),
    index + '\n' + index.split('\n')[1], index.replace('[ ]', '[x]'), '# 多项目交接 v1\nbad']) {
    assert.equal(parseIndex(text), undefined)
    assert.ok(read(user(resumeText), file, text).failed)
  }
  for (const path of [numbered, b]) assert.ok(read(user(`阅读 ${path} 继续执行`), path, index).failed)
  const pending = call(user(resumeText), 'read', { file_path: file }), output = rendered(file, doc)
  for (const s of [result(pending, output, undefined, true), result(pending, output.slice(0, -10)), result(pending, output.replace('2: ', '4: ')),
    result(pending, 'ENOENT'), call(pending, 'read', { file_path: file })]) assert.ok(s.failed && !needsReview(s))
})

test('manual load, legacy reads and cleanup prompts stop after missed calls; successful reads reset the budget', () => {
  for (let s of [user(manualResume(randomUUID())), user(resumeText), user(`预览清理旧交接：["${file}"]`)]) {
    for (let i = 0; i < 3; i++) s = tick(steer(s), 'step/end')
    assert.equal(notice(s).source.phase, 'final')
  }
  let s = user(resumeText)
  const dirs = [...'ABCDEFGH']
  s = read(steer(s), file, renderIndex(dirs.map(dir => ({ dir, digest: digest(doc) }))))
  for (const dir of dirs) s = read(steer(s), `${dir}/${file}`, doc)
  assert.ok(needsReview(s))
})

// Minimal filesystem contract: canonical targets, no-follow metadata and guarded deletes.
function fixture() {
  const cwd = resolve('fixture'), rows = new Map([[file, doc], [numbered, completeText], [b, doc]])
  const policy = { mode: 'workspace-write', workspaceRoot: cwd }, area = { scope: 'one', cwd }
  const agent = { session: { header: {} } }, signal = new AbortController().signal
  const fs = {
    resolve: async path => ({ path, targetKey: resolve(cwd, path) }), processPath: t => resolve(cwd, t.path), contains: () => true,
    lstat: async path => ['A', 'B'].includes(path) ? { type: 'directory' } : rows.has(path) ? { type: 'file', size: 50 } : undefined,
    stat: async t => ({ version: 'v1', type: 'file', size: 50 }), readText: async t => rows.get(t.path),
    async deleteFile(t, intent, token, active) {
      assert.deepEqual(active, policy); assert.equal(token, signal); assert.equal(intent.version, 'v1')
      assert.ok(rows.delete(t.path))
    },
  }
  let time = 0
  const services = { handoffRelay: { location: () => area }, sandboxPolicy: { resolve: () => ({ ...policy }) },
    permissionPresets: { current: () => area.preset ?? policy.mode } }
  const ctx = { fs, get: key => services[key] }
  const cleanup = createCleanup(ctx, { stateOf: session => session.state }, () => time)
  const invoke = async (text, owner = agent, overrides) => {
    owner.session.state = { ...user(text), ...overrides }
    assert.equal(guard(owner.session.state, cleanTool, {}), undefined)
    return cleanup(owner, signal)
  }
  const preview = async (paths = [file]) => {
    const output = await invoke('预览清理旧交接：' + JSON.stringify(paths))
    assert.match(output, /仅预览/)
    return output.match(/确认清理旧交接 [a-f0-9-]{36}$/)[0]
  }
  return { cwd, fs, rows, area, policy, agent, invoke, preview, expire() { time += 600000 } }
}

test('canonical locations, no-follow metadata, digest and parent index are rechecked', async () => {
  const f = fixture()
  const legacy = [{ path: b, digest: digest(doc), seen: true }]
  await verifyProjects(f.fs, f.cwd, ['A', 'B'])
  await verifyLegacy(f.fs, f.cwd, legacy)
  f.rows.set(file, renderIndex([{ dir: 'B', digest: digest(doc) }]))
  await assert.rejects(verifyLegacy(f.fs, f.cwd, legacy))
  f.rows.delete(file); f.rows.set(b, 'changed')
  await assert.rejects(verifyLegacy(f.fs, f.cwd, legacy))
  for (const overrides of [{ contains: () => false }, { lstat: () => ({ type: 'symlink' }) }, { processPath: () => f.cwd },
    { resolve: path => ({ path, targetKey: 'alias' }) }]) await assert.rejects(verifyProjects({ ...f.fs, ...overrides }, f.cwd, ['A', 'B']))
  for (const info of [undefined, { type: 'symlink' }, { type: 'directory' }, { type: 'file', size: 16001 }]) {
    await assert.rejects(projectTarget({ ...f.fs, lstat: () => info }, f.cwd, file))
  }
})

test('legacy completion markers must still match disk and respect a parent index', async () => {
  const f = fixture(), hooks = {}
  const state = read(user(`阅读 ${b} 继续执行`), b, completeText)
  bindPolicy({
    fs: f.fs, workingDirectory: { get: () => f.cwd, host: () => undefined },
    tools: { guard() {} }, get() {}, on(name, fn) { hooks[name] = fn },
    tokenMeter: { contextPressure: () => ({}), measure: () => ({ totalTokens: 0 }) },
  }, config, { stateOf: () => state })
  const run = async () => {
    const decision = await hooks['agent/pre-step']({ agent: f.agent, signal: new AbortController().signal },
      () => ({ kind: 'enter', messages: [] }))
    return decision.messages[0].source.summary
  }
  assert.match(await run(), /FILE_CHANGED/)
  f.rows.set(b, completeText)
  f.rows.set(file, renderIndex([{ dir: 'B', digest: digest(doc) }]))
  assert.match(await run(), /FILE_PARENT/)
  f.rows.delete(file)
  assert.match(await run(), /无需续接/)
})

test('no model-selected cleanup paths, implicit approval, duplicate paths, indexed children or unknown notes', async () => {
  const f = fixture()
  for (const text of ['删除旧交接', '示例：预览清理旧交接：["HANDOFF.md"]', '确认清理旧交接 ' + randomUUID() + '\n还要做别的',
    '预览清理旧交接：["../HANDOFF.md"]', '预览清理旧交接：[]']) assert.ok(guard(user(text), cleanTool, {}))
  const request = user(`预览清理旧交接：["${file}"]`)
  assert.ok(guard(request, cleanTool, { confirm: randomUUID() }))
  assert.ok(guard(request, 'write', { file_path: file }))
  assert.ok(guard({ ...request, planning: true }, cleanTool, {}))
  await assert.rejects(f.invoke('确认清理旧交接 ' + randomUUID()))
  await assert.rejects(f.preview([file, file]))
  f.rows.set(file, renderIndex([{ dir: 'B', digest: digest(doc) }]))
  await assert.rejects(f.preview([b])); await assert.rejects(f.preview())
  f.rows.set(file, '# 多项目交接 v1\n' + doc)
  await assert.rejects(f.preview())
  f.rows.set(file, doc.padEnd(3000, '字'))
  await assert.rejects(f.preview())
  f.rows.set(file, 'ordinary notes')
  await assert.rejects(f.preview())
  assert.equal(f.rows.size, 3)
})

for (const issue of ['changed', 'version', 'expired', 'token', 'agent', 'scope', 'read-only', 'policy', 'custom', 'auto']) {
  test(`cleanup rejects ${issue} and preserves every file`, async () => {
    const f = fixture()
    if (issue === 'read-only') f.policy.mode = 'read-only'
    if (issue === 'custom' || issue === 'auto') f.area.preset = issue
    let confirm = await f.preview([numbered, file]), owner = f.agent
    if (issue === 'changed') f.rows.set(file, doc + '改动')
    if (issue === 'version') f.fs.stat = () => ({ type: 'file', version: 'v2', size: 50 })
    if (issue === 'expired') f.expire()
    if (issue === 'token') confirm = '确认清理旧交接 ' + randomUUID()
    if (issue === 'agent') owner = { session: { header: {} } }
    if (issue === 'scope') f.area.scope = 'other'
    if (issue === 'policy') f.policy.mode = 'danger-full-access'
    await assert.rejects(f.invoke(confirm, owner))
    assert.equal(f.rows.size, 3)
  })
}

test('preview is inert; confirmation is consumed before deletion, even on partial failure', async () => {
  for (const partial of [true, false]) {
    const f = fixture(), confirm = await f.preview([file, numbered])
    assert.equal(f.rows.size, 3)
    const remove = f.fs.deleteFile
    f.fs.deleteFile = (t, ...args) => {
      if (partial && t.path === numbered) throw new Error('unavailable')
      return remove(t, ...args)
    }
    assert.match(await f.invoke(confirm), partial ? /删除 1 份.*已停止/ : /删除 2 份/)
    assert.equal(f.rows.size, partial ? 2 : 1)
    assert.equal(f.rows.get(b), doc)
    f.rows.set(file, doc); f.rows.set(numbered, completeText)
    await assert.rejects(f.invoke(confirm))
    assert.equal(f.rows.size, 3)
  }
})
