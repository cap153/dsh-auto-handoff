// Run in DSH's Electron Node mode. No Desktop profile, network provider or user workspace.
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import * as handoff from '@local/dsh-auto-handoff/preset'
import { registerTools } from '../src/v5/tools.js'
import { inputProjection } from '../src/v5/protocol.js'
import { completeText, digest, file, resumeText, projection, projectionKey, loadTool, saveTool, cleanTool, manualResume } from '../src/v5/handoff.js'
import { renderIndex } from '../src/v5/projects.js'
import { createSnapshots, retentionMs, snapshotDomain, taskScope } from '../src/v5/snapshots.js'
import * as relay from '@local/dsh-auto-handoff'

const load = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const mode = process.argv[2] ?? 'workspace-write'
const realPreset = process.argv[3] === '--real-preset'
assert.ok(['workspace-write', 'danger-full-access'].includes(mode), 'unknown offline fixture mode')
const { Context } = load('@deepseek-ai/cordis')
const { LlmAdapter, createUserMessage } = load('@deepseek-ai/dsh-llm')
async function readPreset(path) {
  const patch = load('yaml').parse(await readFile(path, 'utf8'), {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: source => ({ __jsExpr: source }) }],
  })
  assert.equal(patch.length, 1, 'preset must not override host permissions or other rows')
  const entries = patch[0].insert
  if (entries.length > 1) assert.deepEqual(entries.slice(0, -1), [{ id: 'auto-handoff-relay', name: '@local/dsh-auto-handoff' }])
  return entries.at(-1).config
}
const preset = await readPreset(new URL('../cordis.patch.yml', import.meta.url))
const { plugins } = preset
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))
assert.equal(preset.id, handoff.name)
assert.equal(preset.name, `自动交接 v${version}`)
assert.equal(lock.version, version)
assert.equal(lock.packages[''].version, version)
const web = dirname(load.resolve('@deepseek-ai/dsh-web-app/package.json'))
const creator = await readPreset(join(web, 'presets', 'cordis.patch.yml'))
assert.deepEqual(plugins.filter(p => !['persona', 'auto-handoff'].includes(p.id)),
  creator.plugins.filter(p => !['persona', 'compaction'].includes(p.id)),
  'match Creator tools, conditions, isolated plan mode and skill policy')
const planning = plugins.find(p => p.id === 'planning').config[0]
const policy = plugins.find(p => p.id === 'auto-handoff')
assert.equal((await import(policy.name)).apply, handoff.apply, 'the declared preset must load the current implementation')
assert.deepEqual(policy.config, { stepLimit: 78, tokenLimit: 180000, autoContinue: true, maxContinuations: 0 })
assert.ok(!plugins.some(p => /compact|pruner/.test(p.name)))
const persona = plugins.find(p => p.id === 'persona')
assert.ok(persona.config.prefix.includes(resumeText))
assert.ok(persona.config.prefix.includes(completeText))
assert.match(persona.config.prefix, /不得把助手的推测、建议或临时决定写成用户要求/)
const doc = `## 待办与验收
普通表格和空表格均应导出表头。
## 下一步
1. 核实普通表格。
2. 核实空表格。
## 必要上下文
仅使用离线样本。`
const remaining = '## 待办与验收\n空表格应导出表头。\n## 下一步\n1. 核实空表格。'
const read = { name: 'read' }
const write = (content, args) => ({ name: 'write', content, args })

const calls = []
const declarations = []
const script = []
class Script extends LlmAdapter {
  async resolveModel(provider, model) {
    const info = await super.resolveModel(provider, model)
    return this.contextWindow ? { ...info, context: { contextWindow: this.contextWindow } } : info
  }
  async *stream({ messages, tools, system }) {
    if (realPreset && !calls.length) {
      const fields = tools.find(t => t.name === saveTool).parameters.properties
      assert.equal(fields.title?.type, 'string')
      assert.doesNotMatch(fields.items.items.properties.todo.description, /首句|标题/)
    }
    // Check the actual instructions on every hop, including the load-only first
    // request. User text and tool results must not satisfy this assertion.
    if (realPreset) {
      const instructions = [system, ...messages.filter(m => m.role === 'system' || m.role === 'developer')
        .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))].join('\n')
      for (const rule of ['密钥前置拦截', '禁止用任何工具读取或搜索 .env', '隔离涉敏文件和测试夹具', '工具返回前脱敏', '不原样重试、不点撤回、不自动续接']) {
        assert.ok(instructions.includes(rule), `missing preset instruction: ${rule}`)
      }
    }
    const step = calls.push(messages)
    declarations.push(tools?.map(tool => tool.name) ?? [])
    const entry = script.shift()
    const action = typeof entry === 'function' ? await entry() : entry
    if (action === undefined) throw new Error(`unexpected model request ${step}`)
    const block = action.name
      ? { type: 'tool-call', id: 't' + step, name: action.name, arguments: JSON.stringify(action.name.startsWith('handoff_') ? action.args ?? {} : { file_path: action.path ?? file, content: action.content, ...action.args }) }
      : { type: 'text', text: action }
    yield { type: 'block-start', index: 0, blockType: block.type }
    yield { type: 'block-end', index: 0, block }
    if (action.inputTokens) yield { type: 'usage', usage: { inputTokens: action.inputTokens, outputTokens: 12 } }
    yield { type: 'finish', reason: { kind: action.name ? 'tool-calls' : 'stop' } }
  }
}

const original = process.cwd()
const temp = await mkdtemp(join(tmpdir(), 'dsh-handoff-test-'))
const ctx = new Context()
const deadline = setTimeout(() => { throw new Error('DSH test timed out') }, 45000)
async function check() {
  process.chdir(temp)
  process.env.DSH_HOME = temp
  delete process.env.DSH_PROFILE
  delete process.env.DSH_PROFILE_DIR
  async function mount(key, options = {}) {
    const mod = load(`@deepseek-ai/dsh-${key}`)
    await ctx.plugin(mod.default ?? mod, options).await()
  }
  for (const key of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'token-meter',
    'system-prompt', 'tools', 'tool-registry-native', 'agent', 'agent-loop', 'sandbox-policy', 'fs-sandbox', 'working-directory', 'tool-fs', 'goal', 'plan-mode']) {
    const options = key === 'sandbox-policy' ? { mode } : key === 'plan-mode' ? planning.config : {}
    await mount(key, options)
  }
  await mount('session-title', { fallbackMaxWords: 8, fallbackMaxBytes: 96, maxTitleBytes: 120 })
  const adapter = new Script()
  ctx.llm.registerAdapter(['offline'], adapter)
  const failures = []
  ctx.on('agent/error', ({ error }) => failures.push(error))
  // Create real Desktop controllers inside this process, with no RPC transport,
  // shell execution, profile loader or network provider. State reads, workspace
  // membership, archive admission and permission projections are not mocks.
  await mount('storage')
  await mount('storage-json', { root: join(temp, 'storage') })
  await mount('storage-domain', { backend: 'json' })
  // Exercise the actual Desktop domain before mounting the live relay.
  const taskArea = taskScope('offline', temp)
  const initialDomain = await ctx.storageDomain.open(snapshotDomain)
  const internal = await createSnapshots(initialDomain.table('tasks')).save(taskArea, doc)
  await initialDomain.close()
  const restoredDomain = await ctx.storageDomain.open(snapshotDomain)
  const internalTasks = createSnapshots(restoredDomain.table('tasks'))
  assert.equal(await internalTasks.verify(taskArea, internal), doc)
  const replacement = await internalTasks.save(taskArea, remaining, undefined, internal)
  await assert.rejects(internalTasks.verify(taskArea, internal))
  await internalTasks.complete(taskArea, replacement)
  assert.equal(restoredDomain.table('tasks').size, 0)
  await restoredDomain.close()
  console.log('PASS: Desktop internal snapshot domain persists across reopen, replaces and removes the task')
  await mount('session-persistence-jsonl', { root: join(temp, 'sessions') })
  for (const key of ['typert-registry', 'api-remote-access', 'session-query', 'workspace', 'session-environment',
    'working-directory-context', 'time-context', 'progress-updates']) await mount(key)
  ctx.provide('shell', { sandboxMode: mode })
  await mount('user-approval', { policy: mode === 'workspace-write' ? 'ask' : 'never' })
  await mount('permission-presets')
  await mount('agent-default-model', { provider: 'offline', model: 'other' })
  await mount('attachment-local')
  ctx.provide('typertGateway', { getPendingRemoteEvents: () => [] })
  ctx.provide('fileUploads', { registerAgentResolver: () => () => {} })
  const limits = []
  if (realPreset) {
    // Load the declared entry via Cordis with the production limits. The
    // offline provider can report pressure without generating a huge prompt.
    const { Loader } = load('@deepseek-ai/cordis-plugin-loader')
    await ctx.plugin(Loader, { baseUrl: new URL('../package.json', import.meta.url).href }).await()
    await mount('agent-preset-registry')
    await mount('agent-preset', { ...preset, plugins: [
      { ...persona, name: load.resolve(persona.name) },
      // No profile mappings in this isolated process: resolve the package's own export.
      { ...policy, name: import.meta.resolve(policy.name) },
    ] })
  } else ctx.provide('agentPresets', {
    resolve(id) { assert.equal(id, handoff.name); return { id } },
    async mount(scope) {
      await scope.plugin(load(persona.name), persona.config).await()
      await scope.plugin({ inject: handoff.inject, apply(c) { handoff.bindPolicy(c, { ...policy.config, stepLimit: limits.shift() ?? 78 }, progress) } }).await()
    },
    presetForSession: session => session.header.agentPreset,
  })
  await mount('api-session-controller')
  await mount('api-workspace-controller', { documentsDirectory: temp })
  const projects = await Promise.all(['first-', 'second-'].map(async prefix => {
    const cwd = await mkdtemp(join(temp, prefix))
    const workspace = await ctx.workspaceRegistry.create(cwd)
    return { cwd, workspace }
  }))
  const archive = []
  const agents = []
  ctx.on('agent/created', ({ agent }) => { agents.push(agent) })
  const progress = await ctx.sessionProjections.register(projection)
  // The offline preset stub mounts directly on Agent scopes. Real preset tools
  // are inherited; provide them one scope above the Agents just like tool-fs.
  let clock = Date.now()
  if (!realPreset) registerTools(ctx, progress, policy.config, () => clock)
  async function sourceIn({ cwd, workspace, stepLimit = 1 }, ...targetLimits) {
    if (!realPreset) limits.push(stepLimit, ...targetLimits)
    const { sessionId } = await ctx.sessionController.create({ workspaceId: workspace.id, agentPreset: handoff.name })
    const agent = ctx.agents.get(sessionId)
    assert.equal(resolve(ctx.workingDirectory.get(agent.session)), resolve(cwd))
    assert.equal(ctx.permissionPresets.current(agent.session), mode)
    agent.model.select({ provider: 'offline', model: 'fixture' })
    return agent
  }
  const fiber = ctx.plugin(relay)
  await fiber.await()
  const tasks = () => ctx.storageDomain.get(snapshotDomain.name).table('tasks')
  const ledger = () => ctx.storageDomain.get(relay.domainSpec.name).table('transfers')
  const state = a => progress.stateOf(a.session)
  // A reused source can have a different, older reservation under its id.
  function transfer(agent) {
    const ticket = state(agent).outgoing
    return [...ledger().entries()].find(([, row]) => row.ticket === ticket)?.[1]
  }
  const projections = a => ctx.sessionProjections.getProjections(a.session).values
  const view = a => projections(a)[projectionKey]
  const input = a => projections(a)[inputProjection.key]
  const title = a => projections(a).title
  const loadTask = { name: loadTool }, clean = { name: cleanTool }
  const item = (todo, project) => ({ todo, project, next: ['运行导出测试。'] })
  const save = (status, ...items) => ({ name: saveTool, args: { status, items } })
  const proceed = (title, ...items) => ({ name: saveTool, args: { status: 'continue', title, items } })
  const complete = save('complete'), auto = proceed('检查表头', item('检查表头。'))
  const paused = save('pause', item('检查表头。'))
  const work = { ...write('verified'), path: 'fixture.txt' }
  const direct = (agent, prompt) => agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
  const results = a => a.session.ownEvents().filter(e => e.type === 'tool/result').map(e => e.data)
  async function run(agent, prompt, ...actions) {
    const before = failures.length
    script.push(...actions)
    direct(agent, prompt)
    await agent.whenIdle()
    if (failures.length !== before) throw failures.at(-1)
    assert.equal(script.length, 0, 'unexpected number of model requests')
  }
  ctx.on('workspace/session-archived', ({ sessionId }) => {
    const record = transfer(agents.find(a => a.id === sessionId))
    const recipient = ctx.agents.get(record.target)
    assert.equal(record.stage, 'accepted')
    assert.ok(state(recipient).verified && state(recipient).accepted)
    assert.equal(ctx.permissionPresets.current(recipient.session), mode)
    assert.ok(!archive.includes(sessionId))
    archive.push(sessionId)
  })
  async function chain(project, prompt, actions, ...targetLimits) {
    const start = calls.length, count = archive.length
    const source = project.source ?? await sourceIn(project, ...targetLimits)
    const first = agents.indexOf(source)
    assert.equal(first, agents.length - 1)
    const done = Promise.withResolvers()
    const stage = ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && agent === agents[first + targetLimits.length]) done.resolve()
    })
    const err = ctx.on('agent/error', ({ error }) => done.reject(error))
    script.push(...actions)
    direct(source, prompt)
    const timeout = setTimeout(() => done.reject(new Error('未完成接力：' + JSON.stringify(agents.slice(first).map(a => [state(a).stopCode, state(a).settled, transfer(a)?.stage, results(a).map(r => r.error?.code ?? r.meta?.outcome)])))), realPreset ? 15000 : 4000)
    try { await done.promise } finally { clearTimeout(timeout); stage(); err() }
    const group = agents.slice(first)
    assert.equal(script.length, 0)
    assert.equal(group.length, targetLimits.length + 1)
    assert.equal(archive.length - count, targetLimits.length)
    for (const [i, a] of group.entries()) {
      if (i) {
        const previous = group[i - 1]
        assert.equal(state(a).incoming.ref.id, state(source).ref.id)
        assert.equal(state(a).incoming.depth, i)
        assert.equal(a.model.current().model, 'fixture')
        const record = transfer(previous)
        assert.equal(record.target, a.id)
        assert.equal(record.stage, 'archived')
        const [phase, at, ticket] = input(previous).split(':')
        assert.equal(phase, 'wait')
        assert.ok(Number(at) > 0 && Number(at) <= Date.now())
        assert.equal(ticket, record.ticket)
        const events = a.session.ownEvents()
        assert.equal(events.filter(e => e.type === 'session/title').length, 1)
        assert.equal(title(a), ctx.sessionTitle.get(a.session).title)
        assert.doesNotMatch(title(a), /· 续\d+$/)
        const messages = events.filter(e => e.type === 'user/message').map(e => e.data)
        const resumes = messages.filter(m => m.source.phase === 'resume')
        assert.equal(resumes.length, 1)
        assert.equal(resumes[0].source.summary, '自动续接')
        assert.match(resumes[0].content[0].text, /^<system-reminder>\n自动续接\n/)
        assert.ok(!messages.some(m => m.source.kind === 'user'))
        assert.equal(results(a)[0].meta.outcome, 'loaded')
      }
    }
    assert.equal(view(group.at(-1)), view(group.at(-2)).replace('send:', 'take:'))
    assert.equal(input(group.at(-1)), null)
    assert.equal(declarations.slice(start).filter(t => t.length === 1 && t[0] === loadTool).length, targetLimits.length)
    assert.ok(!JSON.stringify(calls.at(-1)).includes('source-only'))
    assert.ok(state(group.at(-1)).completed)
    return group
  }
  const [one, two] = projects
  if (realPreset) {
    const full = save('continue', { ...item('检查表头。'), done: false, project: '', context: '' })
    const [source, unnamed] = await chain(one, 'source-only', [
      { ...work, inputTokens: 180001 },
      () => { assert.match(input(agents.at(-1)), /^write:\d+$/); return full },
      () => { assert.match(input(agents.at(-1)), /^read:\d+:/); return loadTask },
      () => { assert.equal(input(agents.at(-1)), null); return work }, complete, 'done',
    ], 78)
    assert.equal(state(source).rounds, 1)
    assert.equal(state(source).steps, 2, 'successful handoff needs no extra source request')
    assert.equal(title(unnamed), '交接任务')
    assert.match(results(source).at(-1).message.content[0].text, /自动续接.*恢复交接任务/)
    for (const name of [loadTool, saveTool, cleanTool]) {
      assert.equal(declarations[0].filter(t => t === name).length, 1, name)
      assert.equal(declarations.at(-1).filter(t => t === name).length, 1, name)
    }
    assert.equal(tasks().size, 0)
    assert.deepEqual(await readdir(one.cwd), ['fixture.txt'])
    console.log(`PASS: ${mode} real preset, provider usage reaches 180k, save directly ends source, archive and completion`)
    // The title is sidebar metadata, not a message or part of the next snapshot.
    const rawTodo = '核实 CSV 空表。'
    const [early, middle, last] = await chain(one, 'source-only', [
      { ...work, inputTokens: 165000 }, () => { assert.equal(input(agents.at(-1)), null); return auto },
      loadTask, { ...work, inputTokens: 180001 },
      proceed('无效草稿', { todo: '缺少下一步', next: [] }), proceed('验证 v2.0.1 导出', item(rawTodo)),
      loadTask, work, complete, 'done',
    ], 78, 78)
    assert.ok(state(early).warned && !state(early).rounds)
    assert.equal(title(early), 'source-only')
    assert.equal(title(middle), '检查表头')
    assert.equal(title(last), '验证 v2.0.1 导出')
    const lastRequest = JSON.stringify(calls.at(-1))
    assert.ok(lastRequest.includes(rawTodo))
    assert.ok(!lastRequest.includes(title(last)))
    assert.ok(results(middle).at(-2).message.isError && state(middle).settled)
    assert.equal(tasks().size, 0)
    console.log('PASS: save at token warning, correct a rejected draft on hop two, both sources archived')
    adapter.contextWindow = 100000
    const [windowSource, recovered] = await chain(one, 'source-only', [
      { ...work, inputTokens: 80000 }, auto, loadTask, { ...read, path: 'missing-fixture.txt' },
      () => {
        const target = agents.at(-1)
        assert.ok(results(target).at(-1).message.isError)
        assert.equal(state(target).worked, false, 'a failed read is not work')
        assert.equal(state(target).unsafe, false, `ordinary read failure: ${results(target).at(-1).error?.code}`)
        return { ...read, path: 'fixture.txt' }
      }, complete, 'done',
    ], 78)
    assert.ok(state(recovered).worked)
    assert.equal(ctx.tokenMeter.contextPressure(windowSource.session).contextWindow, 100000)
    assert.equal(state(windowSource).rounds, 1)
    adapter.contextWindow = undefined
    const steps = Array.from({ length: 78 }, () => ({ ...read, path: 'fixture.txt' }))
    const [bySteps] = await chain(one, 'source-only', [...steps, auto, loadTask, work, complete, 'done'], 78)
    assert.equal(state(bySteps).steps, 79)
    assert.ok(state(bySteps).warned && state(bySteps).rounds === 1)
    assert.equal(tasks().size, 0)
    console.log('PASS: earlier of 80% context and 180k tokens; 78 real work steps trigger one save and archive')
    // Finish an imported task at step 30, then use the same session twice.
    const reused = await sourceIn(one)
    const prior = await createSnapshots(tasks()).save(taskScope(one.workspace.id, one.cwd), doc)
    await run(reused, manualResume(prior.id), loadTask, ...steps.slice(0, 27), complete, 'done')
    assert.equal(state(reused).steps, 30)
    await run(reused, 'second task', ...steps.slice(0, 29), 'done')
    assert.equal(state(reused).steps, 60)
    await chain({ source: reused }, 'source-only', [...steps.slice(0, 18), auto, loadTask, work, complete, 'done'], 78)
    assert.equal(state(reused).steps, 79)
    assert.equal(reused.session.ownEvents().filter(e => e.type === 'step/end').length, 79)
    assert.notEqual(state(reused).ref.id, prior.id)
    // A fresh request after the final marker must not get another 78 steps.
    const late = await sourceIn(one)
    await run(late, 'finish here', ...steps, complete, 'done')
    assert.equal(state(late).steps, 80)
    const reserved = { ticket: randomUUID(), stage: 'reserved' }
    await ledger().put(late.id, reserved)
    await chain({ source: late }, 'source-only', [() => {
      assert.ok(JSON.stringify(calls.at(-1)).includes('本轮是新任务'))
      return auto
    }, loadTask, work, complete, 'done'], 78)
    assert.equal(state(late).steps, 81)
    assert.deepEqual(ledger().get(late.id), reserved)
    assert.equal(tasks().size, 0)
    console.log('PASS: cumulative three-turn budget and new relay after step 80 preserving a prior reservation')
    const capped = await sourceIn(one)
    await run(capped, 'first task', ...steps, complete, 'done')
    for (let i = 0; i < 5; i++) await run(capped, 'already done', complete, 'done')
    assert.equal(state(capped).steps, 90)
    const requests = calls.length
    await assert.rejects(run(capped, 'over budget'), /步骤保护上限/)
    assert.equal(calls.length, requests)
    console.log('PASS: the production cap stops a new turn before any model request')
    // No Client, no business tool and no later model output yet. Only the
    // committed receipt can trigger archival while the adapter waits here.
    const background = await sourceIn(one)
    const archived = Promise.withResolvers(), answered = Promise.withResolvers()
    const stop = ctx.on('workspace/session-archived', ({ sessionId }) => {
      if (sessionId === background.id) archived.resolve()
    })
    const bound = setTimeout(() => answered.reject(new Error('no archive at acceptance')), 4000)
    script.push({ ...work, inputTokens: 180001 }, auto, loadTask, async () => {
      const target = agents.at(-1)
      await archived.promise
      assert.equal(state(target).steps, 1)
      assert.equal(state(target).worked, false)
      assert.equal(title(target), '检查表头')
      assert.equal(view(target), view(background).replace('send:', 'take:'))
      answered.resolve(target)
      return 'text only'
    })
    const fail = ctx.on('agent/error', ({ error }) => answered.reject(error))
    direct(background, 'background handoff')
    try {
      const target = await answered.promise
      await target.whenIdle()
      assert.ok(ctx.workspaceRegistry.archivedSessionIds.includes(background.id))
      assert.equal(results(target).length, 1)
    } finally { clearTimeout(bound); archived.resolve(); stop(); fail() }
    console.log('PASS: background source archived on verified takeover before a text-only reply, without a Client')
    // Use a fresh Agent per literal user request, with real native read arguments.
    const sample = doc.replaceAll('\n', '\r\n') + '\r\n'
    const recordPath = join(two.cwd, file)
    const missing = await sourceIn(two)
    await run(missing, resumeText, 'reported')
    assert.ok(!results(missing).length && JSON.stringify(calls.at(-1)).includes('FILE_MISSING'))
    await writeFile(recordPath, sample)
    for (const attempt of [read, { ...read, args: { offset: 1, limit: 200 } }, { ...read, path: recordPath }, { ...read, path: './' + file }]) {
      const agent = await sourceIn(two)
      await run(agent, resumeText, attempt, () => {
        assert.ok(state(agent).reviewed, `manual read ${attempt.path ? 'absolute' : attempt.args?.limit ?? 'default'}: ${state(agent).stopCode}`)
        return work
      }, complete, 'done')
      assert.ok(state(agent).completed && state(agent).worked)
      assert.equal(await readFile(recordPath, 'utf8'), sample)
    }
    for (const limit of [1, 10000]) {
      const agent = await sourceIn(two)
      await run(agent, resumeText, { ...read, args: { offset: 1, limit } }, () => {
        assert.equal(state(agent).legacyIssue, limit === 1 ? 'FILE_PARTIAL' : 'FILE_ARGS')
        assert.ok(!state(agent).reviewed && !state(agent).failed)
        return read
      }, work, complete, 'done')
      assert.ok(state(agent).completed && state(agent).worked && state(agent).reviewed)
      assert.equal(await readFile(recordPath, 'utf8'), sample)
    }
    console.log(`PASS: ${mode} real preset, manual legacy import in new sessions`)
    return
  }
  const [origin] = await chain(one, 'source-only', ['ok', auto, loadTask, work, complete, 'done'], 78)
  assert.equal(tasks().size, 0)
  assert.deepEqual(await readdir(one.cwd), ['fixture.txt'])
  console.log('PASS: structured save -> restricted load -> work -> archive -> removal; no project record')
  const saved = await sourceIn(two)
  await run(saved, 'new task', 'ok', paused, 'saved')
  const ref = state(saved).ref
  assert.equal(tasks().size, 1)
  assert.equal(ledger().get(saved.id), undefined)
  await fiber.dispose()
  await ctx.plugin(relay).await()
  await ctx.get('handoffRelay').start(origin, policy.config)
  assert.equal(ledger().get(origin.id).stage, 'archived')
  const wrong = await sourceIn({ ...one, stepLimit: 78 })
  await run(wrong, manualResume(ref.id), loadTask, 'stop')
  assert.ok(state(wrong).failed && results(wrong)[0].message.isError)
  const moved = await sourceIn({ ...two, stepLimit: 78 })
  const childDir = await mkdtemp(join(two.cwd, 'child-'))
  await ctx.workingDirectory.set(moved, childDir, new AbortController().signal)
  await run(moved, manualResume(ref.id), loadTask, 'stop')
  assert.ok(state(moved).failed && results(moved)[0].message.isError)
  const manual = await sourceIn({ ...two, stepLimit: 78 })
  ctx.sessionTitle.rename(manual.session, '手动恢复')
  await run(manual, manualResume(ref.id), loadTask, work, save('pause', item('剩余测试。')), 'updated')
  assert.equal(title(manual), '手动恢复')
  assert.notEqual(state(manual).ref.revision, ref.revision)
  assert.equal(tasks().size, 1)
  assert.ok(tasks().get(ref.id).text.includes('剩余测试'))
  await run(manual, manualResume(ref.id), loadTask, work, complete, 'done')
  assert.equal(tasks().size, 0)
  await run(manual, '另一件事', work, 'done')
  assert.ok(!state(manual).completed && !state(manual).ref)
  console.log('PASS: restart, reservation, workspace isolation, manual recovery, replace, complete and new task')
  const multi = '交接项目：["A","B"]\nsource-only'
  for (const dir of ['A', 'B']) await mkdir(join(one.cwd, dir))
  await writeFile(join(one.cwd, file), doc)
  const bWork = { ...work, path: 'B/fixture.txt' }
  const aDone = { project: 'A', done: true }, bDone = { project: 'B', done: true }
  const hops = await chain(one, multi, ['ok', proceed('统一导出格式', item('A目标', 'A'), item('B目标', 'B')),
    loadTask, bWork, proceed('验证剩余表头', aDone, item('B剩余', 'B')), loadTask, bWork, save('complete', bDone), 'done'], 2, 78)
  assert.deepEqual(state(hops[2]).incoming.projects, ['B'])
  assert.equal(title(hops[1]), '统一导出格式')
  assert.equal(title(hops[2]), '验证剩余表头')
  assert.ok(!JSON.stringify(calls.at(-1)).includes('A目标'))
  assert.equal(await readFile(join(one.cwd, file), 'utf8'), doc)
  assert.deepEqual(await readdir(join(one.cwd, 'A')), [])
  assert.deepEqual(await readdir(join(one.cwd, 'B')), ['fixture.txt'])
  assert.equal(tasks().size, 0)
  console.log('PASS: A+B -> B -> complete; old parent byte-identical, no child records')
  const bridge = ctx.get('handoffRelay')
  const fresh = project => sourceIn({ ...project, stepLimit: 78 })
  const lastText = agent => results(agent).at(-1).message.content[0].text
  const numbered = `HANDOFF-${randomUUID()}.md`
  const classic = '# 旧记录\n## 目标\n表头\n## 进度\n普通表格正常\n## 待办\n检查空表\n## 验收\n导出测试通过\n## 备注\n仅离线。\n'
  await writeFile(join(one.cwd, numbered), classic)
  for (const [path, content] of [[file, doc], [numbered, classic]]) {
    const agent = await fresh(one)
    await run(agent, `阅读 ${path} 继续执行`, { ...read, path }, work, paused, '已导入')
    assert.ok(state(agent).reviewed && state(agent).worked && state(agent).ref, lastText(agent))
    const id = state(agent).ref.id
    assert.equal(results(agent).at(-1).meta.outcome, 'saved')
    assert.ok(tasks().get(id).text.includes('检查表头'))
    assert.equal(await readFile(join(one.cwd, path), 'utf8'), content)
    await run(agent, manualResume(id), loadTask, work, complete, 'done')
    assert.equal(tasks().get(id), undefined)
    assert.equal(await readFile(join(one.cwd, path), 'utf8'), content)
  }
  const parent = renderIndex([{ dir: 'A', done: true }, { dir: 'B', digest: digest(remaining) }])
  const child = `B/${file}`
  await writeFile(join(one.cwd, file), parent)
  await writeFile(join(one.cwd, child), remaining)
  const indexed = await fresh(one)
  await run(indexed, resumeText, read, { ...read, path: child }, bWork, save('complete', bDone), 'done')
  assert.ok(state(indexed).completed && state(indexed).reviewed)
  assert.deepEqual(results(indexed).map(r => r.message.isError ?? false), [false, false, false, false])
  assert.equal(await readFile(join(one.cwd, file), 'utf8'), parent)
  assert.equal(await readFile(join(one.cwd, child), 'utf8'), remaining)
  await writeFile(join(one.cwd, child), doc)
  const mismatch = await fresh(one)
  await run(mismatch, resumeText, read, { ...read, path: child }, 'stop')
  assert.ok(state(mismatch).failed && !state(mismatch).reviewed)
  const noCalls = await fresh(two)
  await run(noCalls, manualResume(randomUUID()), 'miss', 'miss', 'miss', 'stop')
  assert.ok(state(noCalls).final && !results(noCalls).length && state(noCalls).steps === 4)
  await symlink(join(one.cwd, 'A'), join(one.cwd, 'B', 'outside'), 'junction')
  const scoped = await fresh(one)
  await run(scoped, '请审查 B', { ...work, path: 'B/outside/not-allowed.txt' }, 'stop')
  assert.deepEqual(state(scoped).projects, ['B'])
  assert.ok(results(scoped)[0].message.isError)
  assert.deepEqual(await readdir(join(one.cwd, 'A')), [])
  console.log('PASS: legacy imports, pending-only v1 index, changed child, bounded missed loads and junction guard')

  const cleaner = await fresh(two)
  const path = join(two.cwd, file)
  const preview = `预览清理旧交接：["${file}"]`
  const request = async (command, error = false, agent = cleaner) => {
    await run(agent, command, clean, 'reported')
    assert.equal(!!results(agent).at(-1).message.isError, error, lastText(agent))
    assert.ok(state(agent).final)
    return lastText(agent)
  }
  async function previewToken() {
    const text = await request(preview)
    assert.match(text, /仅预览，未删除/)
    return text.match(/确认清理旧交接 [0-9a-f-]{36}$/)[0]
  }
  await writeFile(path, doc)
  await request(`确认清理旧交接 ${randomUUID()}`, true)
  const changed = await previewToken()
  assert.equal(await readFile(path, 'utf8'), doc)
  await writeFile(path, remaining)
  await request(changed, true)
  assert.equal(await readFile(path, 'utf8'), remaining)
  const expired = await previewToken()
  clock += 600001
  await request(expired, true)
  const ok = await previewToken()
  await request(ok, true, await fresh(two))
  assert.equal(await readFile(path, 'utf8'), remaining)
  assert.equal(dirname(resolve(path)), two.cwd)
  assert.equal(dirname(two.cwd), temp)
  assert.match(await request(ok), /删除 1 份/)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  await writeFile(path, remaining)
  await request(ok, true)
  assert.equal(await readFile(path, 'utf8'), remaining)
  console.log('PASS: real cleanup output, no consent, changed, expired, wrong session, guarded deletion and no reuse')

  const plan = await sourceIn(one)
  assert.equal(ctx.planMode.set(plan, true), 'committed')
  await run(plan, '调研', 'plan', 'stop')
  assert.ok(state(plan).planning && state(plan).final && !state(plan).ref)
  await run(plan, preview, 'stop')
  assert.ok(!results(plan).length && !ledger().get(plan.id))
  const goal = await sourceIn(two)
  assert.equal(ctx.goals.create(goal, { objective: '导出检查' }).activation, 'armed')
  await run(goal, '测试目标', 'ok', complete, 'done')
  assert.equal(ctx.goals.get(goal).activation, 'disarmed')
  assert.equal(tasks().size, 0)
  console.log('PASS: plan mode, no cleanup in plan mode and goal disarm')

  const oldTasks = createSnapshots(tasks(), () => Date.now() - retentionMs - 1000)
  const area = taskScope(two.workspace.id, two.cwd)
  const active = await oldTasks.save(area, doc), queued = await oldTasks.save(area, remaining)
  const idle = await oldTasks.save(area, remaining)
  const running = await fresh(two), pending = await fresh(two)
  pending.inject(createUserMessage({ content: [{ type: 'text', text: manualResume(queued.id) }], source: { kind: 'user' } }))
  await run(running, manualResume(active.id), async () => {
    assert.equal(await bridge.sweep(), 1)
    assert.ok(!tasks().get(idle.id) && tasks().get(active.id) && tasks().get(queued.id))
    return loadTask
  }, async () => {
    assert.equal(await bridge.sweep(), 0)
    return work
  }, complete, 'done')
  assert.ok(!tasks().get(active.id))
  script.push(loadTask, work, complete, 'done')
  pending.wake()
  await pending.whenIdle()
  assert.ok(state(pending).completed && !script.length && !tasks().size)
  console.log('PASS: real 30-day sweep removes idle only, protecting running, leased and queued tasks')

  // Exercise the real driver: an exception before step/start must return the
  // exact unconsumed user message, not just abort the transfer.
  const late = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'late update' }] })
  function returned(agent, message) {
    const queued = [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
    assert.equal(queued.filter(m => m.id === message.id).length, 1)
    assert.equal(queued.filter(m => m.source.kind === handoff.name).length, 0)
    assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), [message.id])
    assert.ok(!agent.session.ownEvents().some(e => e.type === 'user/message' && e.data.id === message.id))
  }
  for (const delivery of ['steer', 'followup']) {
    const interrupted = await sourceIn(two), update = late()
    script.push('ok', () => {
      assert.match(input(interrupted), /^write:\d+$/)
      interrupted[delivery](update)
      return auto
    })
    direct(interrupted, '中途补充')
    await interrupted.whenIdle()
    assert.equal(script.length, 0)
    returned(interrupted, update)
    if (delivery === 'steer') assert.match(input(interrupted), /^failed:\d+$/)
    else assert.equal(input(interrupted), null)
    assert.ok(!state(interrupted).settled && !transfer(interrupted))
    console.log(`PASS: source ${delivery} returned to queue before the next step`)
  }

  // Inject changes after a real target read, while the host rechecks admission.
  // Close storage last: both acceptance and the next source save must fail closed.
  for (const issue of ['permission', 'queue', 'before-read', 'steer', 'cancel', 'storage']) {
    const source = await sourceIn(two, 78)
    const count = agents.length, archived = archive.length, before = failures.length
    const done = Promise.withResolvers(), steering = late()
    let injected = false
    const stop = ctx.on('agent/status', ({ agent, status }) => {
      if (agent !== agents[count]) return
      if (status === 'idle') done.resolve(agent)
      else if (issue === 'before-read' && !injected) {
        injected = true
        agent.steer(steering)
      }
    })
    const change = ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const target = agents[count]
      if (!injected && sessionId === source.id && target && state(target).verified) {
        injected = true
        if (issue === 'permission') ctx.permissionPresets.setPreset({ sessionId: target.id,
          preset: mode === 'workspace-write' ? 'danger-full-access' : 'workspace-write' })
        if (issue === 'queue') target.inject(createUserMessage({ source: { kind: 'fixture' }, content: [{ type: 'text', text: 'late input' }] }))
        if (issue === 'cancel') target.cancel({ kind: 'user' })
        if (issue === 'storage') await ctx.storageDomain.get(snapshotDomain.name).close()
      }
      return next()
    })
    const deadline = setTimeout(() => done.reject(new Error(`target not idle: ${issue}`)), 5000)
    script.push('ok', auto)
    if (issue !== 'before-read') script.push(() => {
      if (issue === 'steer') {
        injected = true
        agents[count].steer(steering)
      }
      return loadTask
    })
    direct(source, '检查错误路径')
    let target
    try { target = await done.promise } finally { clearTimeout(deadline); stop(); change() }
    assert.ok(injected, issue)
    assert.equal(script.length, 0, issue)
    if (issue === 'before-read') assert.equal(results(target).length, 0)
    else assert.equal(results(target)[0].meta.outcome, 'loaded')
    assert.ok(!state(target).accepted && !state(target).worked && !view(target), issue)
    assert.equal(input(target).split(':')[0], 'failed')
    if (issue === 'steer' || issue === 'before-read') returned(target, steering)
    assert.equal(archive.length, archived)
    assert.ok(!ctx.workspaceRegistry.archivedSessionIds.includes(source.id))
    assert.ok(['sent', 'retained'].includes(ledger().get(source.id)?.stage))
    await bridge.start(source, policy.config)
    assert.equal(agents.length, count + 1, 'no second delivery')
    if (issue === 'cancel') assert.ok(state(target).unsafe)
    else assert.match(failures.slice(before).map(e => e.message).join('\n'), /未通过校验/)
    console.log(`PASS: ${issue} during admission: no receipt, archive or second delivery`)
  }
  const unavailable = await sourceIn(two)
  await run(unavailable, '保存失败', 'ok', auto, 'stop')
  assert.ok(results(unavailable)[0].message.isError && state(unavailable).failed)
  assert.ok(!state(unavailable).ref && !state(unavailable).outgoing && !ledger().get(unavailable.id))
  console.log(`PASS: failed save returns no receipt; ${mode} complete`)
}
try {
  await check()
} finally {
  try {
    await ctx.fiber.dispose()
  } finally {
    clearTimeout(deadline)
    process.chdir(original)
    assert.equal(dirname(resolve(temp)), resolve(tmpdir()))
    assert.ok(temp.startsWith(join(tmpdir(), 'dsh-handoff-test-')))
    await rm(temp, { force: true, recursive: true })
  }
}
