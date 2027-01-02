import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { canConcludeSave, cleanTool, guard, isMain, loadTool, manualResume, saveTool, snapshotInfo } from './handoff.js'
import { completeText, digest, file, indexPrefix, normalize } from './projects.js'
import { inspectLegacy } from './records.js'

const string = { type: 'string' }
const strings = { type: 'array', items: string }
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const noArgs = object({})
const parameters = object({
  status: { ...string, enum: ['continue', 'pause', 'complete'], description: '有可执行待办选 continue；阻塞、无进展、待确认或仍在运行选 pause；全部验收才选 complete。' },
  title: { ...string, description: 'continue 时用一个侧栏标题概括剩余工作，最多 16 字，不含续接次数、路径、编号或隐私。' },
  items: { type: 'array', description: '普通任务一项，全部完成时省略。指定目录时按提示顺序逐项目提交，不得缺项。', items: object({
    project: { ...string, description: '普通任务留空，否则填已登记目录名。' }, done: { type: 'boolean', description: '未完成填 false；已验收项目填 true，仅保留项目名。' },
    todo: { ...string, description: '未完成项及通过条件。' }, next: { ...strings, description: '1 至 3 个下一步操作。' },
    context: { ...string, description: '可选，区分用户明确要求和已核实事实。不要把助手的建议或推测当作用户限制。' },
  }) },
}, ['status'])
const receiptFields = { outcome: string, ref: object({ id: string, revision: string }, ['id', 'revision']), digest: string, projects: strings }
const text = value => [{ type: 'text', text: value }]

// No file search, no model-supplied consent. The preview is scoped to this live
// agent, policy and workspace and consumed before any destructive operation.
export function createCleanup(ctx, progress, now = Date.now) {
  const previews = new WeakMap()
  return async function cleanup(agent, signal) {
    const state = () => progress.stateOf(agent.session)
    const request = state().cleanup
    const previous = previews.get(agent)
    previews.delete(agent)
    const location = () => ctx.get('handoffRelay').location(agent)
    const area = location()
    const policy = () => ({ sandbox: ctx.get('sandboxPolicy')?.resolve({ session: agent.session }),
      preset: ctx.get('permissionPresets')?.current(agent.session) })
    const initial = policy()
    function check(ok) { if (!ok) throw new Error('预览已失效、权限不足或旧记录无法核实。') }
    function live() {
      signal.throwIfAborted()
      check(isMain(agent) && !state().planning && !state().failed && !state().final && state().owner && isDeepStrictEqual(state().cleanup, request))
      check(location().scope === area.scope && isDeepStrictEqual(policy(), initial))
    }
    live()
    check(initial.sandbox && request)
    if (request.confirm) check(previous && previous.token === request.confirm && previous.scope === area.scope &&
      previous.expires > now() && isDeepStrictEqual(previous.policy, initial) && initial.preset === initial.sandbox.mode &&
      ['workspace-write', 'danger-full-access'].includes(initial.preset))
    const paths = request.paths ?? previous.rows.map(r => r.path)
    check(new Set(paths.map(p => p.toUpperCase())).size === paths.length)
    async function inspect(path) {
      const row = await inspectLegacy(ctx.fs, area.cwd, path, signal)
      // Never orphan a v1 index. Ambiguous user-authored notes stay untouched.
      if (path.includes('/') && await ctx.fs.lstat(file, { cwd: area.cwd }, signal)) {
        const root = await inspectLegacy(ctx.fs, area.cwd, file, signal)
        check(!root.text.trimStart().startsWith(indexPrefix))
      }
      check(!row.text.trimStart().startsWith(indexPrefix))
      if (row.text.trim() !== completeText) {
        // Only the legacy file reader has per-line and line-count limits.
        const lines = normalize(row.text).split('\n')
        check(lines.length <= 2000 && lines.every(line => line.length <= 2000) && snapshotInfo(row.text))
      }
      return { target: row.target, receipt: { path, key: row.target.targetKey, version: row.version, digest: digest(row.text) } }
    }
    const rows = []
    for (const path of paths) rows.push((await inspect(path)).receipt)
    live()
    if (request.paths) {
      const token = randomUUID()
      previews.set(agent, { token, scope: area.scope, rows, policy: initial, expires: now() + 600000 })
      return `仅预览，未删除。将永久删除：${paths.join('、')}。确认无需这些记录且无人使用后，10 分钟内由用户在本会话单独发送：确认清理旧交接 ${token}`
    }
    check(isDeepStrictEqual(previous.rows, rows))
    let count = 0
    try {
      for (const row of rows) {
        const current = await inspect(row.path)
        check(isDeepStrictEqual(current.receipt, row) && previous.expires > now())
        live()
        await ctx.fs.deleteFile(current.target, { version: row.version }, signal, initial.sandbox)
        check(!await ctx.fs.lstat(row.path, { cwd: area.cwd }, signal))
        count++
      }
    } catch { return `已确认删除 ${count} 份，后续结果未确认。已停止；请人工核实，原确认已失效。` }
    return `已按本次确认删除 ${count} 份旧记录。`
  }
}

export function registerTools(ctx, progress, config, now) {
  const cleanup = createCleanup(ctx, progress, now)
  function register(name, description, parameters, output, run) {
    ctx.tools.register({ name, description, parameters, output, host: 'independent',
      async execute(args, exec) {
        const { agent, signal } = exec
        const relay = ctx.get('handoffRelay')
        if (!relay || !isMain(agent) || exec.host || exec.parent || guard(progress.stateOf(agent.session), name, args)) throw new Error('本次交接条件不满足。')
        signal.throwIfAborted()
        try { return await run(relay, agent, signal, args, exec) } catch {
          throw new Error(name === cleanTool ? '清理未确认，请核实文件、权限和本次预览。' : '内部任务操作未确认，请检查编号、工作区、活动会话和版本，勿依赖旧进度。')
        }
      },
    })
  }
  register(loadTool, '读取本次已指定的内部交接快照，不选择其他任务。', noArgs, {
    schema: object({ ...receiptFields, text: string }, ['outcome', 'ref', 'digest', 'text']),
    render: (_, result) => text(result.text),
    presentationMeta: (_, { text, ...meta }) => meta,
  }, async (relay, agent, signal) => {
    const row = await relay.load(agent, signal)
    return { outcome: 'loaded', ref: row.ref, text: row.text, digest: digest(row.text), ...(row.projects && { projects: row.projects }) }
  })
  register(saveTool, '仅在交接或更新已接手任务时覆盖 DSH 内部快照，脱敏后总计不超过 4000 字符。完成将删除本任务快照。', parameters, {
    schema: object({ ...receiptFields, ticket: string }, ['outcome']), presentationMeta: (_, value) => value,
    render: (_, value) => text(value.outcome === 'complete' ? '已确认本任务无需保留快照。' :
      `已保存。${value.ticket ? '空闲后将尝试自动续接，无需操作。仅在未启动且确认无人执行时手动恢复' : '手动恢复'}：${manualResume(value.ref.id)}`),
  }, async (relay, agent, signal, args, exec) => {
    const result = await relay.save(agent, args, signal)
    if (args.status !== 'continue' || !canConcludeSave(progress.stateOf(agent.session), exec.callId, result, config)) return result
    // No extra model request at a nearly full context. The native loop still
    // drains fresh steering and reports cancellation before the idle boundary.
    signal.throwIfAborted()
    exec.concludeTurn()
    return { ...result, ticket: randomUUID() }
  })
  register(cleanTool, '仅响应用户的旧交接清理指令。预览不删除；用户另行确认后一次性永久删除预览中的文件。', noArgs,
    { schema: string, render: (_, result) => text(result) }, (_, agent, signal) => cleanup(agent, signal))
}
