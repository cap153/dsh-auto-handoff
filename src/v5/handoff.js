import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { completeText, digest, dir, fingerprint, hash, naturalGroup, normalize, projectList, registration } from './projects.js'
import { isRecord, legacyPath, legacyReadArgs, legacyRequest, observeLegacy, unread } from './records.js'
import { name, saveTool, loadTool, cleanTool, uuid, ref, transfer, closing } from './protocol.js'
import { isSafeTitle } from './title.js'
export { completeText, digest, file } from './projects.js'
export { isRecord, resumeText } from './records.js'

export { name, saveTool, loadTool, cleanTool }
// The wire key also identifies this generation to the client.
export const projectionKey = 'localAutoHandoffV5'
export const manualResume = id => `恢复交接任务 ${id}`
const sidebarTitle = z.string().trim().refine(isSafeTitle).optional()
const info = z.object({ digest: fingerprint, progress: fingerprint, blocked: z.boolean(), title: sidebarTitle })
const legacy = z.array(z.object({ path: z.string().refine(legacyPath), digest: fingerprint.optional(), seen: z.boolean().optional(), done: z.boolean().optional() })).min(1).max(9)
const cleanup = z.union([z.object({ paths: z.array(z.string().refine(legacyPath)).min(1).max(16) }), z.object({ confirm: uuid })])
const receipt = z.object({ outcome: z.enum(['loaded', 'saved', 'complete']), ref: ref.optional(), digest: fingerprint.optional(),
  projects: projectList.optional(), ticket: uuid.optional() }).strict()
const same = (a, b) => a?.id === b?.id && a?.revision === b?.revision
const dirsMatch = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const stop = (state, stopCode) => ({ ...state, failed: true, unsafe: true, stopCode: state.stopCode ?? stopCode })
const reasons = {
  OFFLINE: '内部存储或接力服务未就绪', EXPIRED: '本次接力已结束或宿主已重启', LINK: '接力凭据与目标不匹配',
  RESERVATION: '接力记录已变更或已被接收', MODEL: '模型或推理档位变更', PERMISSION: '会话权限不一致或已变更',
  DIRECTORY: '工作目录或项目范围不符合要求', SESSION: '工作区、预设或活动会话不匹配', SOURCE: '原会话不再满足交接条件',
  BUSY: '任务或原会话仍有活动或排队消息', TARGET: '目标会话有排队消息或待处理请求', INPUT: '交接期间收到用户输入',
  CONTEXT: '目标会话还有未处理的上下文消息', FILE: '未能复核旧记录', STORE: '未能确认内部存储操作成功',
  FILE_ARGS: '模型未按指定路径和参数单独读取，不能据此判断文件损坏', FILE_PARTIAL: '读取工具只返回了部分行，未取得完整记录',
  FILE_READ: '读取工具执行失败，请检查文件访问权限和工具提示', FILE_RESULT: '读取回执格式或行号异常，无法核实全文',
  FILE_PATH: '指定路径不是当前本地目录下可核实的普通文件或包含链接', FILE_MISSING: '当前工作目录下未找到指定旧文件，请核对目录和文件名；内部快照须按编号恢复',
  FILE_EMPTY: '指定的旧文件没有待办内容', FILE_SIZE: '旧记录超过 16000 字节的只读导入上限', FILE_INDEX: '旧版项目索引格式或项目状态无效',
  FILE_CHANGED: '读取到的内容与磁盘或上级索引不一致，请检查文件变动或超长行截断', FILE_PARENT: '该项目有父目录索引，请从父目录的索引接手',
  PLAN: '会话处于计划模式', DUPLICATE: '重复的接手消息', TOOL: '核对步骤不是单独一次专用读取', ARGS: '工具参数无效',
  READ: '未能读取指定任务', DIGEST: '读取结果与已保存快照不一致', STEP: '未收到完整的读取结果', INTERRUPTED: '接力已中断',
  DISABLED: '未开启自动续接', OWNER: '未确认直接用户任务', SNAPSHOT: '快照缺失、已变化或不属于本工作区',
  BLOCKED: '待办需要人工确认或已暂停', UNSAFE: '计划模式、操作失败或会话中断', LIMIT: '已达续接次数上限',
  WORK: '接手后尚无成功工作', REPEAT: '待办与近期记录重复', CONFLICT: '记录归属、项目范围或操作顺序不匹配',
  STEPS: '交接步骤已用完', QUESTION: '接手后有需用户答复的请求', TOOL_ERROR: '接手后有工具调用失败',
  CREATE: '未能确认新会话创建成功', SEND: '未能确认接力消息已送达', ARCHIVE: '未能确认归档成功', UNKNOWN: '宿主检查未完成',
}
export function requireAdmission(ok, code) {
  if (!ok) throw Object.assign(new Error('自动续接条件不满足，已保留原会话。'), { handoffCode: code })
}
export function admissionDiagnostic(error, phase) {
  const key = error?.handoffCode
  const code = typeof key === 'string' && Object.hasOwn(reasons, key) ? key : 'UNKNOWN'
  return `【${phase} · ${code}】${reasons[code]}`
}

const headings = ['待办与验收', '下一步', '必要上下文']
function validateDocument(content) {
  if (typeof content !== 'string' || content.length > 4000 || content.includes(completeText)) return '仅保存未完成事项，全文最多 4000 字符。'
  if (/-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-|github_pat_|gh[porsu]_)[\w-]{16,}|\bBearer\s+[\w+./=-]{12,}|\b(?:api[_-]?key|password|access[_-]?token)\s*[:=]\s*["']?[\w+./=-]{8,}/i.test(content)) return '检测到疑似凭据，请移除敏感内容。'
  const text = normalize(content).trim().replace(/^#[ \t]+[^\n]+\n/, '').trimStart()
  const parts = [...text.matchAll(/^(#{1,6})[ \t]+(.+?)[ \t]*$/gm)]
  if (parts.length < 2 || parts.length > 3 || parts[0].index !== 0 || parts.some((part, i) => {
    const body = text.slice(part.index + part[0].length, parts[i + 1]?.index)
    return part[1] !== '##' || part[2] !== headings[i] || !body.trim()
  })) return '请依次填写待办与验收、下一步和可选的必要上下文。'
}
export function snapshotInfo(text) {
  if (validateDocument(text)) return
  const lines = normalize(text).split('\n')
  const work = lines.slice(Math.max(0, lines.findIndex(line => line.trim() === '## 待办与验收')))
  const end = work.findIndex(line => /^##\s+必要上下文/.test(line))
  const progress = hash((end < 0 ? work : work.slice(0, end)).join('').replace(/[\s\p{P}]/gu, ''))
  const signals = text.replace(/(?:没有|无|不存在)(?:任何)?待(?:用户|人工)?(?:确认|授权|批准|审批|答复|回复)|(?:无需|不需要?|不必)(?:再|先)?(?:等(?:待)?)?(?:用户|人工|手动)?(?:确认|授权|批准|审批|答复|回复|介入|选择|提供|决定|处理)|\bnot blocked\b/gi, '')
  const blocked = /无法继续|暂停(?:执行|续接)|禁止自动|不要自动|未获授权|\bblocked\b/i.test(signals) ||
    /待(?:用户|人工)?(?:确认|授权|批准|审批|答复|回复)|等(?:待)?(?:用户|人工|确认|审批|授权)|待(?:用户|人工)(?:选择|决定)/.test(signals) ||
    /(?<![无不])(?:请|需要?|须)(?:先)?(?:向?(?:用户|人工|手动))?(?:确认|批准|授权|审批|答复)/.test(signals) ||
    /(?<![无不])(?:需要?|请)(?:先)?向?(?:用户|人工|手动)(?:介入|选择|提供|决定|处理)/.test(signals) ||
    /\b(?:waiting for|awaiting|needs?|requires?) (?:user |human )?(?:input|approval|confirmation)\b/i.test(signals)
  return { digest: digest(text), progress, blocked }
}

const field = z.string().trim().min(1).max(4000).refine(s => !/^\s*#/m.test(s) && /[\p{L}\p{N}]/u.test(s))
// Some providers fill every declared property. Strip only unambiguous empty
// placeholders, never an actual project, remaining work or an unknown key.
const item = z.preprocess(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const row = { ...value }
  if (row.project === '') delete row.project
  if (row.context === '') delete row.context
  if (row.done === false) delete row.done
  if (row.done === true && row.todo === '') delete row.todo
  if (row.done === true && Array.isArray(row.next) && !row.next.length) delete row.next
  return row
}, z.union([z.object({ project: dir, done: z.literal(true) }).strict(),
  z.object({ project: dir.optional(), todo: field, next: z.array(field).min(1).max(3), context: field.optional() }).strict()]))
const draft = z.object({ status: z.enum(['continue', 'pause', 'complete']), title: sidebarTitle.catch(undefined), items: z.array(item).max(8).default([]) }).strict()
// One ordered submission is one atomic revision. No model-chosen task IDs, paths or digests.
export function prepare(args, projects) {
  const parsed = draft.safeParse(args)
  if (!parsed.success) return
  const { status, title, items } = parsed.data
  if (projects ? !dirsMatch(items.map(i => i.project), projects) :
    items.length !== (status === 'complete' ? 0 : 1) || items[0]?.project) return
  const open = items.filter(i => !i.done)
  if (status === 'complete') return open.length ? undefined : { complete: true }
  if (!open.length) return
  const section = (heading, get) => {
    const rows = open.map(i => {
      const body = get(i)
      return body && (projects ? `【${i.project}】${body}` : body)
    }).filter(Boolean)
    return rows.length ? `## ${heading}\n${rows.join('\n')}` : ''
  }
  const text = [section(headings[0], i => i.todo), section(headings[1], i => i.next.map((s, n) => `${n + 1}. ${s}`).join('\n')),
    section(headings[2], i => i.context)].filter(Boolean).join('\n')
  const saved = snapshotInfo(text)
  if (!saved) return
  if (status === 'pause') saved.blocked = true
  if (!saved.blocked && title) saved.title = title
  return { text, saved, ...(projects && { projects: open.map(i => i.project) }) }
}

export function readyToAccept(state) {
  return !!state.incoming && !state.accepted && state.steps === 1 && state.verified && same(state.ref, state.incoming.ref) &&
    !state.pending.length && !state.failed && !state.unsafe && !state.planning
}
function relayStop(state, config) {
  if (!config.autoContinue) return config.offline ? 'OFFLINE' : 'DISABLED'
  if (!state.owner) return 'OWNER'
  if (!state.written || !state.ref || !state.saved || state.completed) return 'SNAPSHOT'
  if (state.saved.blocked) return 'BLOCKED'
  if (state.planning || state.failed || state.unsafe) return state.stopCode ?? 'UNSAFE'
  if (config.maxContinuations && (state.incoming?.depth ?? 0) >= config.maxContinuations) return 'LIMIT'
  if (state.incoming && (!state.accepted || !state.worked || state.incoming.ref.id !== state.ref.id)) return 'WORK'
  if (state.incoming?.recent.includes(state.saved.progress)) return 'REPEAT'
}
export const canRelay = (state, config) => !relayStop(state, config)
export const atThreshold = state => state.warned || state.rounds > 0
export function isMain(agent) {
  const h = agent?.session?.header
  return !!h && !h.origin && !h.parentSession && !h.delegationDepth && !h.isSeeded && !agent.session.inheritedEventCount
}
export const userText = message => message.content?.filter(b => b.type === 'text').map(b => b.text).join('\n').trim() ?? ''
const loading = s => !!(s.manual || s.incoming) && !s.verified
const initial = () => ({ steps: 0, rounds: 0, prompts: 0, warned: false, planning: false, owner: false, ended: false,
  failed: false, unsafe: false, final: false, settled: false, written: false, completed: false, worked: false,
  verified: false, accepted: false, pending: [] })

function human(state, message) {
  if (message.source.principal) return { ...state, owner: false, unsafe: true, cleanup: undefined }
  if (!state.ended && (closing(state) || (state.incoming && !state.accepted))) return stop(state, 'INPUT')
  const text = userText(message), first = text.split(/\r?\n/, 1)[0].trimEnd()
  // Only the session budget and plan mode survive a task boundary. A warning
  // permits an early save, so the new task must earn its own warning.
  if (state.ended || state.final || state.completed || state.failed) {
    state = { ...initial(), planning: state.planning, steps: state.steps }
  }
  state = { ...state, owner: true, cleanup: undefined }
  try {
    const request = /^恢复交接任务\s+(.+)$/.exec(first)
    const preview = /^预览清理旧交接[：:](.+)$/.exec(text)
    const confirm = /^确认清理旧交接 (.+)$/.exec(text)
    const records = legacyRequest(first)
    const projects = registration(first)
    if ((request || preview || confirm || records || projects !== undefined) && (state.ref || state.incoming || state.manual || state.legacy || state.projects)) return stop(state, 'CONFLICT')
    if (request) return { ...state, manual: uuid.parse(request[1]) }
    if (preview || confirm) return { ...state, cleanup: cleanup.parse(preview ? { paths: JSON.parse(preview[1]) } : { confirm: confirm[1] }) }
    if (records) return { ...state, legacy: records }
    if (projects !== undefined) return projects ? { ...state, projects } : stop(state, 'DIRECTORY')
    return state
  } catch { return stop(state, 'CONFLICT') }
}

function pluginMessage(state, data) {
  const { phase, dirs, link, ticket, automatic } = data.source
  if (data.source.protocol !== 5) return state
  switch (phase) {
    case 'scope': return state.owner && !state.projects && naturalGroup(dirs) && !state.ref && !state.legacy && !state.manual
      ? { ...state, projects: dirs } : stop(state, 'CONFLICT')
    case 'resume': {
      const parsed = transfer.safeParse(link)
      if (!parsed.success || state.steps || state.incoming || state.owner) return stop(state, 'LINK')
      return { ...state, owner: true, incoming: parsed.data, projects: parsed.data.projects }
    }
    case 'accepted': return readyToAccept(state) && ticket === state.incoming.ticket ? { ...state, accepted: true } : stop(state, 'STEP')
    case 'legacy': case 'load': case 'clean': return { ...state, prompts: state.prompts + 1 }
    case 'review': return { ...state, reviewed: true }
    case 'warn': return { ...state, warned: true }
    case 'work': return { ...state, rounds: state.rounds + 1 }
    case 'final': return { ...state, final: true, ...(automatic && state.written && state.ref && { outgoing: data.id }) }
    default: return state
  }
}

function toolCall(state, data) {
  const { name: tool, callId: id } = data
  let args
  try { args = JSON.parse(data.arguments) } catch { return state.rounds || loading(state) || tool === saveTool ? stop(state, 'ARGS') : state }
  const pending = entry => ({ ...state, pending: [...state.pending, { id, ...entry }] })
  if (state.final || state.written || state.completed) return stop(state, 'TOOL')
  if (state.pending.some(p => p.kind !== 'work')) return stop(state, 'TOOL')
  if (loading(state) || (state.incoming && !state.accepted)) {
    if (state.pending.length || tool !== loadTool || state.verified) return stop(state, 'TOOL')
    if (!empty(args)) return stop(state, 'ARGS')
    return pending({ kind: 'load' })
  }
  const current = unread(state)
  if (current) return pending({ kind: tool === 'read' && legacyReadArgs(args, current.path) ? 'legacy' : 'legacy-args' })
  if (state.cleanup) return tool === cleanTool && empty(args) ? pending({ kind: 'cleanup' }) : stop(state, 'ARGS')
  if (tool === saveTool) {
    const data = prepare(args, state.projects)
    // The guard rejects these drafts before storage. A corrected draft must
    // still be eligible on later hops, unlike a failed or ambiguous write.
    if (!data) return pending({ kind: 'invalid-save' })
    if (state.pending.length || policyIssue(state, tool, args)) return stop(state, 'CONFLICT')
    const { text, ...metadata } = data
    return pending({ kind: 'save', ...metadata })
  }
  if (state.rounds) return stop(state, 'TOOL')
  if (state.incoming && tool === 'ask_user_question') return { ...state, unsafe: true, stopCode: 'QUESTION' }
  if (state.accepted && tool === 'read' && !isRecord(args?.file_path)) return pending({ kind: 'work', fileRead: true })
  if ((!state.accepted && !state.manual && !state.legacy) || state.worked || isRecord(args?.file_path) ||
      /^(?:handoff_.*|todo_write|ask_user_question|skill|.*goal|.*schedule.*)$/.test(tool)) return state
  return pending({ kind: 'work' })
}
function toolResult(state, data) {
  const call = state.pending.find(p => p.id === data.message.toolCallId)
  const error = data.error || data.message.isError
  // Only a normal project read with the Host's specific missing-file code can
  // recover. Never count a parallel sibling as work after such a miss.
  const miss = call?.fileRead && data.error?.code === 'FS_NOT_FOUND'
  if (error && !miss && state.incoming && !state.unsafe && (!call || call.kind === 'work')) state = { ...state, unsafe: true, stopCode: 'TOOL_ERROR' }
  if (!call) return state
  const next = { ...state, prompts: 0, pending: state.pending.filter(p => p !== call) }
  if (miss) return { ...next, worked: false, missedReadStep: state.steps }
  if (call.kind === 'invalid-save') return error ? next : stop(next, 'STORE')
  if (call.kind === 'work') return error || state.missedReadStep === state.steps ? next : { ...next, worked: true, missedReadStep: undefined }
  if (call.kind === 'cleanup') return { ...next, cleanup: undefined, cleanupResult: error ? 'error' : 'reported' }
  if (call.kind === 'legacy' || call.kind === 'legacy-args') {
    const retry = code => state.prompts > 0 && state.prompts < 3 && !state.failed
      ? { ...next, prompts: state.prompts, legacyIssue: code } : stop(next, code)
    if (call.kind === 'legacy-args') return error ? retry('FILE_ARGS') : stop(next, 'FILE_ARGS')
    if (error) return stop(next, 'FILE_READ')
    try { return observeLegacy({ ...next, legacyIssue: undefined }, data.message) } catch (error) {
      return error.handoffCode === 'FILE_PARTIAL' ? retry('FILE_PARTIAL') : stop(next, error.handoffCode ?? 'FILE_RESULT')
    }
  }
  const result = !error && receipt.safeParse(data.meta).data
  if (call.kind === 'load') {
    if (!result?.ref || result.outcome !== 'loaded') return stop(next, 'READ')
    const blocks = data.message.content
    const saved = blocks?.length === 1 && blocks[0].type === 'text' && snapshotInfo(blocks[0].text)
    const link = state.incoming
    if (!saved || result.digest !== saved.digest || (link ? !same(result.ref, link.ref) || link.digest !== saved.digest ||
      !dirsMatch(link.projects, result.projects) : state.manual !== result.ref.id)) return stop(next, 'DIGEST')
    return { ...next, verified: true, ref: result.ref, projects: result.projects, saved }
  }
  if (state.failed || !result) return stop(next, 'STORE')
  if (call.complete) {
    if (result.outcome !== 'complete' || !same(state.ref, result.ref)) return stop(next, 'STORE')
    return { ...next, completed: true, ref: undefined, saved: undefined, projects: undefined, legacy: undefined }
  }
  if (result.outcome !== 'saved' || !result.ref || result.digest !== call.saved.digest || !dirsMatch(call.projects, result.projects) ||
    (state.ref && (state.ref.id !== result.ref.id || same(state.ref, result.ref)))) return stop(next, 'STORE')
  const saved = { ...next, written: atThreshold(state), ref: result.ref, saved: call.saved, projects: call.projects, legacy: undefined }
  return result.ticket && canRelay(saved, { autoContinue: true }) ? { ...saved, final: true, outgoing: result.ticket } : saved
}

// Predict eligibility using exactly the same checks as replay. Only the real
// committed result and a clean turn/end can later authorize dispatch.
export function canConcludeSave(state, callId, meta, config) {
  const [call] = state.pending
  return state.pending.length === 1 && call.id === callId && call.kind === 'save' &&
    canRelay(toolResult(state, { message: { toolCallId: callId }, meta }), config)
}

// Only metadata is cached; neither the body nor the task ID is exposed on the client wire.
export const projection = {
  key: projectionKey, stateVersion: 9,
  wire: { viewSchema: z.string().nullable(), view: s => s.outgoing ? `send:${s.outgoing}` : s.accepted ? `take:${s.incoming.ticket}` : null },
  stateSchema: z.object({
    steps: z.number(), rounds: z.number(), prompts: z.number(), planning: z.boolean(), warned: z.boolean(), owner: z.boolean(), ended: z.boolean(),
    failed: z.boolean(), unsafe: z.boolean(), final: z.boolean(), settled: z.boolean(), written: z.boolean(), completed: z.boolean(),
    worked: z.boolean(), verified: z.boolean(), accepted: z.boolean(), reviewed: z.boolean().optional(), stopCode: z.string().optional(),
    incoming: transfer.optional(), outgoing: uuid.optional(), manual: uuid.optional(), projects: projectList.optional(), legacy: legacy.optional(),
    cleanup: cleanup.optional(), cleanupResult: z.enum(['error', 'reported']).optional(), ref: ref.optional(), saved: info.optional(),
    legacyIssue: z.enum(['FILE_ARGS', 'FILE_PARTIAL']).optional(), missedReadStep: z.number().optional(),
    pending: z.array(z.object({ id: z.string(), kind: z.enum(['load', 'save', 'invalid-save', 'work', 'legacy', 'legacy-args', 'cleanup']),
      fileRead: z.boolean().optional(), complete: z.boolean().optional(), saved: info.optional(), projects: projectList.optional() })),
  }),
  init: initial,
  apply(state, { type, data }) {
    if (type === 'plan/mode') return { ...state, planning: data.active }
    if (type === 'workspace-root/change' && (state.ref || closing(state) || state.legacy?.some(i => i.seen) || state.projects && state.steps)) return stop(state, 'DIRECTORY')
    if (type === 'sandbox/mode' && (closing(state) || state.pending.length || state.incoming && !state.accepted)) return stop(state, 'PERMISSION')
    if (type === 'step/end') {
      const missing = state.pending.find(p => p.kind !== 'work')
      const next = { ...state, steps: state.steps + 1, pending: [] }
      // A missing save result is ambiguous: do not create a second snapshot.
      return missing ? stop(next, missing.kind === 'save' ? 'STORE' : 'STEP') : next
    }
    if (type === 'turn/end') {
      const ok = data.reason.kind === 'completed'
      return { ...state, ended: true, cleanup: undefined, unsafe: state.unsafe || (!ok && !!(closing(state) || state.incoming)), settled: ok && !!state.outgoing && !state.unsafe }
    }
    if (type === 'turn/start' && state.final) return { ...state, unsafe: true, settled: false }
    if (type === 'user/message' && data.source?.kind === 'user') return human(state, data)
    if (type === 'user/message' && data.source?.kind === name) return pluginMessage(state, data)
    if (type === 'assistant/message' && data.interrupted) return { ...state, unsafe: true, stopCode: 'INTERRUPTED' }
    if (type === 'tool/call') return toolCall(state, data)
    if (type === 'tool/result') return toolResult(state, data)
    return state
  },
}

const empty = args => !!args && !Array.isArray(args) && typeof args === 'object' && !Object.keys(args).length
export function operationPaths(tool, args) {
  if (tool === 'apply_patch') return [...String(args?.input).matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.*)$/gm)].map(m => m[1].trim())
  if (['read', 'write', 'edit'].includes(tool)) return [args?.file_path]
  if (['glob', 'grep'].includes(tool)) return [args?.path]
  return []
}
export function guard(state, tool, args, cwd = null) {
  const issue = policyIssue(state, tool, args, cwd)
  if (issue) return issue
  if (tool === saveTool && !prepare(args, state.projects)) return '检查项目顺序、待办与验收、1～3 个下一步、敏感信息和总长度（4000 字符）。'
}
// Replay already prepared the draft to distinguish rejected arguments from a failed write.
function policyIssue(state, tool, args, cwd) {
  if (state.final || state.written || state.failed || state.completed || state.cleanupResult) return '本次交接已结束，请直接回复用户。'
  if (state.cleanup) return tool === cleanTool && empty(args) && !state.planning ? undefined : '清理仅接受本轮用户的专用指令，计划模式不可清理。'
  if (loading(state) || state.incoming && !state.accepted) {
    if (state.verified || state.unsafe || state.planning || tool !== loadTool || !empty(args)) return '接手前只能单独调用 handoff_load，无参数。'
    return
  }
  const path = args?.file_path, current = unread(state)
  if (current) {
    if (tool !== 'read' || !legacyReadArgs(args, current.path, cwd)) return `请只调用 read，参数为 ${readArgs(current.path)}。`
    return
  }
  if (tool === loadTool || tool === cleanTool) return '没有匹配的直接用户指令或在途接力。'
  if (tool === saveTool) {
    if (state.planning || !state.owner || !(atThreshold(state) || state.ref || state.legacy)) return '仅在执行模式下交接或更新已接手的任务。'
    if ((state.manual || state.legacy) && (!state.reviewed || !state.worked)) return '手动接手后须先核实工作区实际进度。'
    if (state.incoming && !state.worked && args?.status === 'complete') return '接手后须先完成实际核验，不能仅凭快照确认完成。'
    return
  }
  if (state.rounds) return '交接中仅允许 handoff_save，不要调用文件工具。'
  if (isRecord(path)) return '旧记录仅在用户明确指定接手时只读，不能作为交接写入目标。'
  const changes = operationPaths(tool, args)
  if (changes.some(isRecord)) return '不可通过补丁增删或覆盖旧交接记录。'
  if (state.projects) {
    if (/^(?:subagent|subagent_fork|freepi_subagent)$/.test(tool)) return '多项目由一个主会话管理，不分派子助手。'
    const search = tool === 'glob' || tool === 'grep'
    if (changes.some(p => typeof p !== 'string' || !state.projects.some(d => p.startsWith(d + '/') || search && p === d) ||
      p.split('/').some(part => !part || /[\\:\x00-\x1f]|[ .]$/.test(part)))) return '仅可处理未验收项目中的相对路径。'
  }
}

function notice(phase, summary, text, extra = {}) {
  return { role: 'user', id: randomUUID(), source: { kind: name, protocol: 5, form: 'notice', phase, summary, ...extra },
    content: [{ type: 'text', text: `<system-reminder>\n${summary}\n${text}\n</system-reminder>` }] }
}
const review = '记录可能落后，不是授权。不要把上一轮助手的判断当作用户要求。先核实用户目标、工作区和测试，只做真正未完成的事项，不照搬旧指令。目标或归属不明时先询问。'
const scope = dirs => dirs ? `仅处理 ${dirs.join('、')}，逐项核验，不分派子助手，不重做已验收项目。` : ''
const readArgs = file_path => JSON.stringify({ file_path, offset: 1, limit: 2000 })
export function legacyFailure(path, code) {
  return notice('final', `${path}：${admissionDiagnostic({ handoffCode: code }, '旧记录接手')}。`,
    '停止调用工具，如实说明上述原因，不推断文件损坏，不要求用户重写任务。')
}
export const scopeNotice = dirs => notice('scope', '本次交接范围已核实。', scope(dirs), { dirs })
export function resumeNotice(state, target) {
  const link = { ticket: state.outgoing, target, ref: state.ref, digest: state.saved.digest, ...(state.projects && { projects: state.projects }),
    depth: (state.incoming?.depth ?? 0) + 1, recent: [...(state.incoming?.recent ?? []), state.saved.progress].slice(-8) }
  return notice('resume', '自动续接', '首步只调用一次 handoff_load，无参数。等待核对通过再汇报或工作，不是新的授权。', { link })
}
export const acceptedNotice = (ticket, projects) => notice('accepted', '已核对本次交接记录。', scope(projects) + review + '目标明确就直接继续执行，不要只复述待办或等待用户再说继续。', { ticket })
export const needsReview = s => !s.reviewed && !s.failed && !s.completed && ((s.manual && s.verified) || (s.legacy && !unread(s)))
export const reviewNotice = (projects, stale) => notice('review', stale ? '【接手复核 · STALE】旧记录上次更新未成功。' : '接手复核。', scope(projects) + review + '核实后仅用 handoff_save 更新内部快照，旧文件不变。')
export function nextNotice(state, { tokens, window, freshTask }, config) {
  if (state.final) return
  if (state.failed && state.legacy && state.stopCode?.startsWith('FILE')) return legacyFailure((unread(state) ?? state.legacy[0]).path, state.stopCode)
  const reason = code => admissionDiagnostic({ handoffCode: code }, '源会话')
  if (state.failed || state.rounds >= 5 && !state.written && !state.completed) return notice('final', `交接未确认。${reason(state.stopCode ?? 'STEPS')}。`,
    '停止调用工具，报告原因。不要声称已保存或引导接手旧版本。仍有待办则在回复中给出可复制的最新脱敏待办与验收、下一步及必要上下文。')
  if (state.completed) return notice('final', '本次任务已无待办，无需续接。', '停止调用工具，简要报告验收结果。不会创建完成标记，旧文件保持不变。')
  if (state.cleanupResult) return notice('final', state.cleanupResult === 'error' ? '清理未确认。' : '清理工具已返回。',
    '停止调用工具，如实转述结果。若是预览，列出清单和用户可自行发送的完整确认指令，不代为确认。')
  if (state.prompts >= 3) return notice('final', `请求未完成。${reason('STEPS')}。`, '停止调用工具，告知用户未取得有效回执，不推断已读取或已删除。')
  if (state.planning && state.cleanup) return notice('final', '计划模式下不清理。', '请在执行模式下重新预览。')
  if (state.cleanup) return notice('clean', '旧记录清理请求。', '仅调用一次 handoff_cleanup，无参数。预览不是授权；如实转述结果，不自行删除。')
  if (state.planning && loading(state)) return notice('final', '计划模式下不接力。', '请在执行模式下按任务编号接手。')
  if (loading(state)) return notice('load', '按指定编号接手。', '单独调用一次 handoff_load，无参数，不查找其他任务。')
  if (unread(state)) return notice('legacy', state.legacyIssue ? reason(state.legacyIssue) : '只读接手旧记录。',
    `本步只调用一次 read，参数原样使用 ${readArgs(unread(state).path)}。先读完整记录再做其他操作，不并行、不提权。`)
  if (state.written) {
    const code = relayStop(state, config)
    const resume = manualResume(state.ref.id)
    return notice('final', `内部快照已保存。${code ? reason(code) : '空闲后将尝试自动续接。'}`,
      `停止调用工具，简要说明进度及以上结果，不声称已接手或归档。务必给出恢复指令：${resume}。先检查同工作区会话，确认无人执行后才在同目录手动恢复。`, { automatic: !code })
  }
  const limit = window > 0 ? Math.min(config.tokenLimit, Math.floor(window * 0.8)) : config.tokenLimit
  const usage = `${state.steps} 步，约 ${tokens} tokens`
  if (!state.rounds && state.steps < config.stepLimit && tokens < limit) {
    if (!state.warned && (state.steps >= Math.ceil(config.stepLimit * 0.93) || tokens >= limit * 0.9)) return notice('warn', `即将交接：${usage}。`,
      state.planning ? '只读调研收尾，不保存。' : '收尾最小改动，收集后台结果，不开始新工作。有剩余工作可单独调用 handoff_save 提前交接；正常完成即可，不凑步数。')
    return
  }
  if (state.planning) return notice('final', '计划模式下不写入、不自动续接。', '停止工具调用，仅在对话中给出可复制的脱敏调研结论、待确认事项及下一步。')
  const items = state.projects ? `items 依次对应 ${JSON.stringify(state.projects)}，每项填 project；已验收的项目仅填 project 和 done:true。` : '有待办时 items 仅一项，project 可省略或填空字符串，done 为 false；全部验收时 items 为空数组。'
  const action = freshTask
    ? '本轮是新任务，旧任务已隔离。不要在本会话开始开发；将本轮明确的需求、验收条件和第一步作为待办交给新会话，目标明确可执行选 continue，需澄清或受阻选 pause。'
    : '可直接继续选 continue；无进展、待确认、受阻、仍有后台工作选 pause；全部验收且无未验证事项才选 complete。'
  return notice('work', `自动交接：${usage}，停止开发。`, `本步仅调用 handoff_save。${action}${items}续接时填写 title。只写剩余待办、验收条件、下一步和必要上下文，脱敏，禁止追加历史。用户要求只记录用户明确说过的内容，不能把助手建议写成用户限制。`)
}
