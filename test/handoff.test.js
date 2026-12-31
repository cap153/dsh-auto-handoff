import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { projection, guard, saveTool, loadTool, cleanTool, manualResume, prepare, nextNotice, isMain, canRelay, canConcludeSave } from '../src/v5/handoff.js'
import { handoffTitle } from '../src/v5/title.js'
const config = { autoContinue: true, stepLimit: 78, tokenLimit: 180000 }
const tick = (s,type,data) => projection.stateSchema.parse(JSON.parse(JSON.stringify(projection.apply(s,{type,data}))))
const user = (text,s=projection.init()) => tick(s,'user/message',{source:{kind:'user'},content:[{type:'text',text}]})
const args = {status:'continue',items:[{todo:'导出测试通过',next:['运行测试']}]}
const start = {...user('task'),rounds:1}
const ref = {id:randomUUID(),revision:randomUUID()}
const meta = {outcome:'saved',ref,digest:prepare(args).saved.digest}
const pending = tick(start,'tool/call',{name:saveTool,arguments:JSON.stringify(args),callId:'call'})
const result = (meta,isError=false,toolCallId='call') => tick(pending,'tool/result',{message:{toolCallId,isError},meta})
const notice = (state,tokens=0,window) => nextNotice(state,{tokens,window},config)
for (const [steps,tokens,window,phase] of [[72,0,0,undefined],[73,0,0,'warn'],[78,0,0,'work'],[1,180000,0,'work'],[1,80000,100000,'work']]) {
  test(`threshold ${steps}/${tokens}`,()=>assert.equal(notice({...user('task'),steps},tokens,window)?.source.phase,phase))
}
for (const tool of ['read','write','pwsh','apply_patch',loadTool,cleanTool]) test(`no ${tool} during handoff`,()=>assert.ok(guard(start,tool,{})))
for (const header of [{origin:'subagent'},{origin:'side'},{parentSession:'other'},{delegationDepth:1}]) test('main only '+JSON.stringify(header),()=>assert.ok(!isMain({session:{header}})))
for (const [index, bad] of [{}, {status:'complete',items:args.items},{...args,sandbox_permissions:'workspace-write'},{...args,items:[]},{...args,items:[{todo:'x',next:[]}]},{...args,items:[{todo:'x'.repeat(4000),next:['check']}]},{...args,items:[{todo:'Bearer '+'x'.repeat(20),next:['check']}]}].entries()) test('invalid payload #'+index,()=>assert.ok(guard(start,saveTool,bad)))
test('only committed matching receipt authorizes continuation; cached state contains no body',()=>{
  for(const s of [pending,result(meta,true),result(meta,false,'other'),result(),result({...meta,digest:'0'.repeat(64)})]) assert.ok(!canRelay(s,config))
  const saved=result(meta)
  assert.ok(canRelay(saved,config));assert.ok(!JSON.stringify(saved).includes('导出测试'))
  assert.ok(notice(saved).content[0].text.includes(manualResume(ref.id)))
  assert.equal(notice(result(meta,true)).source.phase,'final')
})
test('completion and failure do not close a new direct task',()=>{
  for(const s of [{completed:true},{failed:true},{written:true,ref}]) {
    const next=user('new',{...start,...s,ended:true,final:true})
    assert.equal(guard(next,'write',{file_path:'a'}),undefined);assert.ok(!next.ref && !next.rounds)
  }
})

test('three turns share one step budget even after a terminal task and a projection reload', () => {
  for (const terminal of [{}, { final: true }, { completed: true }, { failed: true, unsafe: true }]) {
    let s = user('first')
    const advance = n => { for (let i = 0; i < n; i++) s = tick(s, 'step/end') }
    const nextTurn = () => {
      s = tick(s, 'turn/end', { reason: { kind: 'completed' } })
      s = user('new', tick(s, 'turn/start', {}))
    }
    advance(30)
    s = { ...s, ...terminal, ref, projects: ['A'] }
    nextTurn()
    assert.ok(!s.ref && !s.projects && !s.failed && !s.final && !s.completed)
    advance(30)
    nextTurn()
    advance(13)
    assert.equal(s.steps, 73)
    assert.equal(notice(s).source.phase, 'warn')
    advance(5)
    assert.equal(notice(s).source.phase, 'work')
    assert.equal(projection.init().steps, 0)
  }
})
test('sidebar titles use only a short readable opening clause from the remaining work', () => {
  function title(todo) {
    const { text } = prepare({ status: 'continue', items: [{ todo, next: ['核实测试'], context: '旧任务说明' }] })
    return handoffTitle(text, { depth: 2 })
  }
  assert.equal(title('请继续修复空表导出，验收时检查表头。'), '修复空表导出 · 续2')
  assert.equal(title('1. 任务：优化搜索筛选。另一件事。'), '优化搜索筛选 · 续2')
  assert.equal(title('Fix  search. Run tests.'), 'Fix search · 续2')
  assert.equal(title('修复 HTTP 404 响应。'), '修复 HTTP 404 响应 · 续2')
  const long = title('修复导出空表时表头缺失并补充多个格式的回归测试')
  assert.match(long, /^修复导出.*… · 续2$/)
  assert.ok([...long].length <= 21)
  for (const unsafe of ['检查 src/backups/report.js', `核实 ${randomUUID()}`, '检查工单 12345678', '修复\u202e异常',
    '核对编号 １２３４５６', '核对编号 ١٢٣٤٥٦', '检查工单 123-456-789', '核实 123 456', '更新 ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲ']) {
    assert.equal(title(unsafe), '交接任务 · 续2')
  }
})

test('a title never folds a second line into the first task', () => {
  for (const separator of ['\n', '\r\n', '\r', '\u0085', '\u2028', '\u2029']) {
    const todo = `核对导出结果${separator}其他说明`
    const { text } = prepare({ status: 'continue', items: [{ todo, next: ['验证'] }] })
    assert.equal(handoffTitle(text, { depth: 1 }), '核对导出结果 · 续1')
  }
})

test('a new title skips completed projects and counts only remaining ones', () => {
  const open = (project, todo) => ({ project, todo, next: ['检查结果'] })
  const { text, projects } = prepare({ status: 'continue', items: [
    { project: 'A', done: true }, open('B', '修复搜索分页。'), open('C', '检查图片缩放。'),
  ] }, ['A', 'B', 'C'])
  assert.equal(handoffTitle(text, { depth: 3, projects }), '修复搜索分页等2项 · 续3')
  assert.equal(handoffTitle(text.replaceAll('\n', '\r\n'), { depth: 3, projects }), '修复搜索分页等2项 · 续3')
  assert.equal(handoffTitle(text, { depth: 3, projects: ['A', 'C'] }), '交接任务等2项 · 续3')
})

test('a warning belongs to the current task, not the next direct request', () => {
  for (const [steps, tokens] of [[73, 0], [2, 162000]]) {
    const before = { ...user('first'), steps }
    const warned = tick(before, 'user/message', notice(before, tokens))
    assert.equal(notice(warned, tokens), undefined)
    const end = tick(tick(warned, 'step/end'), 'turn/end', { reason: { kind: 'completed' } })
    const next = user('second', tick(end, 'turn/start'))
    assert.equal(next.steps, steps + 1)
    assert.ok(guard(next, saveTool, args), 'no early save on the previous warning')
    assert.equal(notice(next, tokens).source.phase, 'warn')
    if (tokens) assert.equal(notice(next, 0), undefined)
  }
})

test('plan and owner checks',()=>{
  const plan=tick(start,'plan/mode',{active:true})
  assert.ok(guard(plan,saveTool,args));assert.equal(notice(plan).source.phase,'final')
  assert.ok(guard({...start,owner:false},saveTool,args));assert.ok(guard(user('new'),saveTool,args))
})
test('manual recovery has no model-selected id or remote authority',()=>{
  const s=user(manualResume(ref.id));assert.equal(guard(s,loadTool,{}),undefined)
  assert.ok(guard(s,loadTool,{id:ref.id}));assert.ok(guard(user('example '+manualResume(ref.id)),loadTool,{}))
  assert.ok(user('恢复交接任务 invalid').failed)
})
test('pause and repeated inaction never launch',()=>{
  assert.ok(prepare({...args,status:'pause'}).saved.blocked)
  assert.equal(notice({...start,rounds:5}).source.phase,'final')
})

test('a model can save at the warning, but not before a threshold notice', () => {
  for (const [steps, tokens] of [[73, 0], [2, 162000]]) {
    const before = { ...user('task'), steps }
    assert.ok(guard(before, saveTool, args))
    const warned = tick(before, 'user/message', notice(before, tokens))
    assert.equal(guard(warned, saveTool, args), undefined)
    const call = tick(warned, 'tool/call', { name: saveTool, arguments: JSON.stringify(args), callId: 'call' })
    const saved = tick(call, 'tool/result', { message: { toolCallId: 'call' }, meta })
    assert.ok(canRelay(saved, config))
    assert.ok(guard({ ...warned, planning: true }, saveTool, args))
    assert.ok(guard({ ...warned, owner: false }, saveTool, args))
    for (const interrupted of [user('新消息', saved), tick(saved, 'sandbox/mode'), tick(saved, 'workspace-root/change'),
      tick(saved, 'turn/end', { reason: { kind: 'aborted' } })]) assert.ok(!canRelay(interrupted, config))
  }
})

test('only an eligible matching commit may conclude the turn; dispatch still waits for a clean end', () => {
  const ticket = randomUUID()
  assert.ok(canConcludeSave(pending, 'call', meta, config))
  assert.ok(!canConcludeSave(pending, 'other', meta, config))
  assert.ok(!canConcludeSave(pending, 'call', meta, { ...config, autoContinue: false }))
  assert.ok(!canConcludeSave(pending, 'call', { ...meta, digest: '0'.repeat(64) }, config))
  assert.ok(!canConcludeSave({ ...pending, unsafe: true }, 'call', meta, config))
  const pause = tick(start, 'tool/call', { name: saveTool, arguments: JSON.stringify({ ...args, status: 'pause' }), callId: 'call' })
  assert.ok(!canConcludeSave(pause, 'call', meta, config))
  const committed = result({ ...meta, ticket })
  assert.ok(committed.final && !committed.settled)
  assert.equal(projection.wire.view(committed), `send:${ticket}`)
  assert.ok(!result({ ...meta, ticket }, true).outgoing)
  assert.ok(!result({ ...meta, ticket, digest: '0'.repeat(64) }).outgoing)
  for (const kind of ['completed', 'error', 'aborted', 'blocked', 'max-tokens']) {
    const end = tick(committed, 'turn/end', { reason: { kind } })
    assert.equal(end.settled, kind === 'completed')
  }
})

test('default-filled optional fields are inert, never a project, a completion or a way around validation', () => {
  const open = { ...args.items[0], project: '', done: false, context: '' }
  const closed = { project: 'A', done: true, todo: '', next: [], context: '' }
  const withItems = (...items) => ({ ...args, items })
  assert.deepEqual(prepare(withItems(open)), prepare(args))
  assert.deepEqual(prepare(withItems(closed, { ...open, project: 'B' }), ['A', 'B']),
    prepare(withItems({ project: 'A', done: true }, { ...args.items[0], project: 'B' }), ['A', 'B']))
  assert.ok(!prepare(withItems(open), ['A']))
  assert.ok(!prepare(withItems({ ...open, project: 'B' })))
  assert.ok(!prepare(withItems({ ...open, done: true })))
  assert.ok(!prepare(withItems({ ...open, unknown: '' })))
  assert.ok(!prepare({ status: 'complete', items: [{ ...closed, todo: '未完成' }] }, ['A']))
})
