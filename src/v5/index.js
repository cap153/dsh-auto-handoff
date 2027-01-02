// Keep this preset and its Host entry in the same protocol-specific module graph.
import schema from '@deepseek-ai/schemastery'
import { closing } from './protocol.js'
import { acceptedNotice, admissionDiagnostic, cleanTool, guard, isMain, isRecord, legacyFailure, loadTool, name, needsReview, nextNotice, operationPaths, projection,
  readyToAccept, requireAdmission as check, reviewNotice, saveTool, scopeNotice, userText } from './handoff.js'
import { requestedProjects } from './projects.js'
import { legacyReadArgs, projectTarget, unread, verifyLegacy, verifyProjects } from './records.js'
import { registerTools } from './tools.js'

export { name }
export const inject = ['agents', 'sessionProjections', 'tokenMeter', 'tools', 'fs', 'workingDirectory']
export const Config = schema.object({
  stepLimit: schema.number().default(78), tokenLimit: schema.number().default(180000),
  autoContinue: schema.boolean().default(true), maxContinuations: schema.number().default(0),
})
export async function apply(ctx, config) {
  for (const key of ['stepLimit', 'tokenLimit']) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new TypeError(`${name}: ${key} must be a positive integer`)
  }
  if (!Number.isSafeInteger(config.maxContinuations ?? 0) || config.maxContinuations < 0) throw new TypeError('maxContinuations must be a non-negative integer')
  const progress = await ctx.sessionProjections.register(projection)
  registerTools(ctx, progress, config)
  bindPolicy(ctx, config, progress)
}

export function bindPolicy(ctx, config, progress) {
  const launchWhenIdle = new WeakSet()
  const abandoned = new WeakMap()
  const relay = () => ctx.get('handoffRelay')
  // A pre-step exception returns the entire claim, including our own notice.
  // After rollback that notice can no longer run: the reservation is gone or
  // the save was interrupted. Keep only its identity, never the user's input.
  function abandon(agent, notices) {
    for (const { id, source } of notices) {
      if (!id || source.kind !== name || source.protocol !== 5 || !['work', 'resume'].includes(source.phase)) continue
      if (!abandoned.has(agent)) abandoned.set(agent, new Map())
      abandoned.get(agent).set(id, source.phase)
    }
  }
  function retireNotices(agent) {
    const stale = abandoned.get(agent)
    if (!stale) return
    abandoned.delete(agent)
    const { inbox } = agent
    for (const [id, phase] of stale) {
      const pending = inbox.nextTurn.find(m => m.id === id) ?? inbox.nextStep.find(m => m.id === id)
      if (pending?.source.kind === name && pending.source.protocol === 5 && pending.source.phase === phase) inbox.remove(id)
    }
  }
  function plan(session, messages, state, freshTask = false) {
    const { tokenMeter } = ctx
    const { pressureTokens = 0, contextWindow } = tokenMeter.contextPressure(session)
    const pending = messages.reduce((sum, message) => sum + tokenMeter.estimateMessage(message), 0)
    const tokens = Math.max(pressureTokens, tokenMeter.measure(session).totalTokens) + pending
    return nextNotice(state, { tokens, window: contextWindow, freshTask }, relay() ? config : { ...config, autoContinue: false, offline: !!config.autoContinue })
  }
  ctx.tools.guard(({ agent, name: tool, arguments: args, parent, host }) => {
    if ([saveTool, loadTool, cleanTool].includes(tool) && (!isMain(agent) || parent || host)) return '只允许本地主会话直接交接。'
    if (isMain(agent)) {
      const state = progress.stateOf(agent.session)
      return guard(state, tool, args, unread(state) ? ctx.workingDirectory.get(agent.session) : null)
    }
    if (operationPaths(tool, args).some(isRecord)) return '子任务不得处理交接记录。'
  })
  ctx.on('tools/pre-execute', async (exec, next) => {
    const { agent, name, arguments: args, signal } = exec
    if (!isMain(agent)) return next()
    const state = progress.stateOf(agent.session)
    const record = name === 'read' && isRecord(args?.file_path)
    const paths = state.projects ? operationPaths(name, args) : []
    if (!record && !paths.length) return next()
    try {
      const cwd = ctx.workingDirectory.get(agent.session)
      if (exec.host || exec.parent || ctx.workingDirectory.host(agent.session)) throw new Error()
      if (record) {
        const expected = unread(state)?.path
        if (!expected || !legacyReadArgs(args, expected, cwd)) throw new Error()
        const safe = await projectTarget(ctx.fs, cwd, expected, signal)
        const actual = await ctx.fs.resolve(args.file_path, { cwd, signal })
        if (actual.targetKey !== safe.targetKey || ctx.fs.processPath(actual) !== ctx.fs.processPath(safe)) throw new Error()
      } else {
        // Lexical checks alone do not catch a directory replaced by a junction.
        const dirs = [...new Set(paths.map(p => p.split('/')[0]))]
        if (dirs.some(d => !state.projects.includes(d))) throw new Error()
        await verifyProjects(ctx.fs, cwd, dirs, signal)
        for (const path of paths) {
          const base = await ctx.fs.resolve(path.split('/')[0], { cwd, signal })
          const target = await ctx.fs.resolve(path, { cwd, signal })
          if (!ctx.fs.contains(base, target) || isRecord(ctx.fs.processPath(target))) throw new Error()
        }
      }
      if (ctx.workingDirectory.get(agent.session) !== cwd) throw new Error()
    } catch { return { kind: 'deny', reason: '项目或旧记录路径不安全或无法核实。' } }
    return next()
  })
  ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
    const decision = await next()
    if (!isMain(agent) || signal.aborted || decision.kind !== 'enter') return decision
    const { session } = agent, { messages } = decision
    const state = progress.stateOf(session), bridge = relay()
    // Even repeated recovery/cleanup prompts must not consume the remaining
    // provider headroom. Stop before spending another model request.
    if (state.steps >= Math.max(90, config.stepLimit + 12)) {
      throw new Error('自动交接：当前会话已达步骤保护上限，未发送新的模型请求。请新建会话继续，勿在此会话重试。')
    }
    const resumes = messages.filter(m => m.source.kind === name && m.source.phase === 'resume')
    const human = messages.filter(m => m.source.kind === 'user')
    // A send may already be in transit when the browser sees the input lock.
    // Throw BEFORE step/start: the driver returns unopened claims to the queue.
    // A normal `reject` would settle those claims, losing the user's message.
    // A formal notice steered at turn-stopping may share its first claim with
    // new input. A queued next turn can also start before the first idle event.
    const startingSave = messages.some(({ source }) => source.kind === name && source.protocol === 5 && source.phase === 'work')
    if (human.length && (startingSave || (!state.ended && closing(state)) || launchWhenIdle.has(agent) || bridge?.transferring?.(agent))) {
      if (startingSave) abandon(agent, messages)
      throw new Error('交接时收到新消息，已暂停自动续接。请检查原会话队列和接手状态，确认没有其他会话执行后再继续，勿重复发送。')
    }
    const append = m => ({ ...decision, messages: [...messages, m] })
    if (resumes.length || (state.incoming && !state.accepted && !(state.ended && human.length))) {
      let phase = state.steps ? '首步读取' : '读取前'
      try {
        check(bridge && config.autoContinue, 'OFFLINE')
        check(!state.planning, 'PLAN')
        check(!state.failed && !state.unsafe, state.stopCode ?? 'INTERRUPTED')
        check(!state.accepted && resumes.length <= 1, 'DUPLICATE')
        check(!human.length, 'INPUT')
        if (!state.steps && !state.verified && !state.pending.length) {
          if (state.incoming) bridge.verify(agent, state.incoming, modelSelection)
          if (resumes.length) bridge.verify(agent, resumes[0].source.link, modelSelection)
          return decision
        }
        check(!resumes.length && readyToAccept(state), 'STEP')
        phase = '读取后复核'
        await bridge.accept(agent, state, modelSelection, signal)
        signal.throwIfAborted()
        return append(acceptedNotice(state.incoming.ticket, state.projects))
      } catch (error) {
        abandon(agent, resumes)
        bridge?.forget(agent)
        signal.throwIfAborted()
        throw new Error(`自动接手未通过校验，已保留原会话。${admissionDiagnostic(error, phase)}。请检查活动会话及任务编号。`)
      }
    }
    if (state.final && !human.some(m => !m.source.principal)) {
      ctx.get('goals')?.disarm(agent)
      return { kind: 'reject' }
    }
    if (messages.some(m => m.source.kind === name)) return decision
    let proposed = messages.reduce((s, data) => projection.apply(s, { type: 'user/message', data }), state)
    if (proposed.cleanup && (human.length !== 1 || human[0].source.principal)) throw new Error('清理指令必须单独发送。')
    const cwd = ctx.workingDirectory.get(session)
    // A completion marker is also a read result: verify it against disk and
    // any parent index before telling the user the task is already complete.
    if (proposed.legacy && !proposed.failed && !proposed.reviewed) {
      const item = unread(proposed)
      try {
        if (ctx.workingDirectory.host(session)) return append(legacyFailure(proposed.legacy[0].path, 'FILE_PATH'))
        if (item) await projectTarget(ctx.fs, cwd, item.path, signal)
        else await verifyLegacy(ctx.fs, cwd, proposed.legacy, signal)
        if (ctx.workingDirectory.get(session) !== cwd) return append(legacyFailure(proposed.legacy[0].path, 'DIRECTORY'))
      } catch (error) {
        signal.throwIfAborted()
        return append(legacyFailure((item ?? proposed.legacy[0]).path, error.handoffCode ?? 'FILE_READ'))
      }
    }
    if (needsReview(proposed)) {
      const item = proposed.legacy?.[0]
      return append(reviewNotice(proposed.projects, item && bridge?.failedVersion?.(session, item.path) === item.digest))
    }
    let scope
    if (human.length === 1 && !human[0].source.principal && !proposed.legacy && !proposed.manual && !proposed.failed && !proposed.cleanup) {
      const dirs = proposed.projects ?? requestedProjects(userText(human[0]))
      if (dirs) {
        if (ctx.workingDirectory.host(session)) throw new Error('无法核实远程目录。')
        // Only inferred names need a discovery pass. Explicit scopes always
        // go through verifyProjects, which checks each directory itself.
        const inferred = !proposed.projects && await Promise.all(dirs.map(d => ctx.fs.lstat(d, { cwd }, signal)))
        if (proposed.projects || inferred.some(e => ['directory', 'symlink'].includes(e?.type))) {
          await verifyProjects(ctx.fs, cwd, dirs, signal)
          if (ctx.workingDirectory.get(session) !== cwd) throw new Error('工作目录已改变。')
          if (!proposed.projects) {
            scope = scopeNotice(dirs)
            proposed = projection.apply(proposed, { type: 'user/message', data: scope })
          }
        }
      }
    }
    const result = scope ? append(scope) : decision
    const freshTask = state.ended && human.some(m => !m.source.principal) && !proposed.manual && !proposed.legacy
    const message = plan(session, result.messages, proposed, freshTask)
    return message ? { ...result, messages: [...result.messages, message] } : result
  }, { prepend: true })
  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    if (!isMain(agent) || signal.aborted) return
    const state = progress.stateOf(agent.session)
    if (state.final) {
      ctx.get('goals')?.disarm(agent)
      if (state.outgoing && !state.unsafe) launchWhenIdle.add(agent)
      return
    }
    const message = plan(agent.session, [], state)
    if (message && message.source.phase !== 'warn') agent.steer(message)
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !isMain(agent)) return
    try { retireNotices(agent) } catch { ctx.logger.warn('自动交接：未能移除失效的内部提示，请检查消息队列。') }
    const bridge = relay(), launch = launchWhenIdle.delete(agent)
    if (!bridge) return
    bridge.release(agent)
    void bridge.finish(agent).then(() => launch && bridge.start(agent, config)).catch(bridge.warn)
  })
}
