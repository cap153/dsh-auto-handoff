import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { inputProjection } from './protocol.js'
import { admissionDiagnostic, atThreshold, canRelay, digest, isMain, loadTool, name, prepare, projection, readyToAccept, requireAdmission as check, resumeNotice } from './handoff.js'
import { handoffTitle } from './title.js'
import { file, fingerprint, hash } from './projects.js'
import { verifyLegacy, verifyProjects } from './records.js'
import { createSnapshots, snapshotDomain, taskScope } from './snapshots.js'

export const inject = ['storageDomain', 'sessionProjections', 'sessionController', 'workspaceController',
  'workspaceRegistry', 'agents', 'agentPresets', 'permissionPresets', 'workingDirectory', 'fs']

// Protocol upgrades retain the v1 reservation ledger. Never replay an ambiguous dispatch.
export const domainSpec = {
  name: 'localautohandoff', version: 1,
  tables: { transfers: { valueSchema: z.object({
    ticket: z.string().uuid(), target: z.string().optional(),
    stage: z.enum(['reserved', 'sent', 'accepted', 'archived', 'retained']),
  }) } },
}
const failureSpec = { name: 'localautohandoffupdates', version: 1, tables: { unsaved: { valueSchema: fingerprint } } }
async function checked(code, operation) {
  try { return await operation() } catch (error) {
    if (error?.handoffCode) throw error
    check(false, code)
  }
}
function sameModel(a, b) {
  return !!a?.provider && !!a.model && a.provider === b?.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
}
function pathKey(cwd, dir = '.') {
  const path = resolve(cwd, dir)
  return process.platform === 'win32' ? path.toLowerCase() : path
}
function quiet(agent) {
  return agent.status === 'idle' && !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length
}

// Tool declarations are captured before pre-step. Restrict this target only,
// until the first complete model step. Admission still checks the actual receipt.
function offerLoadOnly(target, signal) {
  const restore = target.ctx.tools.restrict({ allow: [loadTool] })
  let stop
  function release() {
    if (!stop) return
    stop()
    stop = undefined
    signal.removeEventListener('abort', release)
    restore()
  }
  try {
    stop = target.ctx.on('session/event', (session, event) => {
      if (session === target.session && ['turn/end', 'step/end'].includes(event.type)) release()
    })
  } catch (error) { restore(); throw error }
  signal.addEventListener('abort', release, { once: true })
  return release
}

export function createRelay(ctx, progress, table, signal, store) {
  const starting = new Map(), busy = new Map(), leases = new Map(), pending = new Map()
  const stateOf = agent => progress.stateOf(agent.session)
  const { workspaceRegistry: registry, workingDirectory: directory, sessionController: sessions } = ctx
  const warn = (error, phase = '启动复核') => ctx.logger.warn(`自动交接未完成。${admissionDiagnostic(error, phase)}。请检查会话，确认未在运行后再手动接手。`)
  function local(agent, workspaceId) {
    return !signal.aborted && !!workspaceId && isMain(agent) && ctx.agents.get(agent.id) === agent &&
      !directory.host(agent.session) && ctx.agentPresets.presetForSession(agent.session) === name &&
      registry.resolveBySession(agent.id)?.id === workspaceId && !registry.archivedSessionIds.includes(agent.id)
  }
  function location(agent) {
    const workspaceId = registry.resolveBySession(agent.id)?.id, cwd = directory.get(agent.session)
    check(local(agent, workspaceId) && cwd, 'SESSION')
    return { workspaceId, cwd, scope: taskScope(workspaceId, cwd) }
  }
  function claim(id, cwd, projects) {
    const keys = ['task:' + id, ...[cwd, ...(projects ?? []).map(d => resolve(cwd, d))].map(d => 'dir:' + pathKey(d))]
    // A lease moves from the sender to the recipient. Reopening the sender
    // must not let it borrow or release the recipient's reservation.
    check(keys.every(key => !busy.has(key)), 'BUSY')
    const owner = Symbol()
    for (const key of keys) busy.set(key, owner)
    return () => { for (const key of keys) if (busy.get(key) === owner) busy.delete(key) }
  }
  function release(agent) {
    leases.get(agent)?.release()
    leases.delete(agent)
  }
  async function acquire(area, id, revision) {
    const lease = await checked('SNAPSHOT', () => store.acquire(area.scope, id, revision))
    try {
      const unlock = claim(id, area.cwd, lease.projects)
      return { ...lease, release() { unlock(); lease.release() } }
    } catch (error) { lease.release(); throw error }
  }
  function sourceIssue(pair) {
    const { source, workspaceId, cwd, model, ticket } = pair
    if (!quiet(source)) return 'BUSY'
    if (!local(source, workspaceId)) return 'SESSION'
    if (directory.get(source.session) !== cwd) return 'DIRECTORY'
    if (ctx.permissionPresets.current(source.session) !== pair.permission) return 'PERMISSION'
    if (!sameModel(model, source.model.current())) return 'MODEL'
    const state = stateOf(source)
    if (state.outgoing !== ticket || !state.settled || state.unsafe || state.planning || !isDeepStrictEqual(state.ref, pair.ref)) return 'SOURCE'
  }
  function targetIssue(pair, target) {
    if (pair.target !== target || !local(target, pair.workspaceId)) return 'SESSION'
    if (directory.get(target.session) !== pair.cwd) return 'DIRECTORY'
    if (!sameModel(pair.model, target.model.current())) return 'MODEL'
    if (ctx.permissionPresets.current(target.session) !== pair.permission) return 'PERMISSION'
  }
  function checkPair(pair, target) {
    const issue = sourceIssue(pair) ?? targetIssue(pair, target)
    check(!issue, issue)
  }
  function checkSource(pair) {
    const issue = sourceIssue(pair)
    check(!issue, issue)
  }
  async function idleSource(pair) {
    checkSource(pair)
    const request = { sessionId: pair.source.id }
    const status = await checked('SOURCE', () => sessions.state(request, signal))
    check(status.active && !status.running && !status.pendingInput.length && status.queue?.length === 0, 'BUSY')
    const activity = await checked('SOURCE', () => ctx.waterfall('workspace/session-activity', request, async () => []))
    check(!activity.length, 'BUSY')
    checkSource(pair)
  }
  async function checkTarget(target) {
    const status = await checked('TARGET', () => sessions.state({ sessionId: target.id }, signal))
    check(status.active && !status.pendingInput.length && Array.isArray(status.queue), 'TARGET')
    check(!status.queue.length, status.queue.every(item => item?.placement === 'context') ? 'CONTEXT' : 'TARGET')
  }
  // Only the revision reserved at dispatch can be used to load, name or archive.
  async function current(pair) {
    await checked('DIRECTORY', () => verifyProjects(ctx.fs, pair.cwd, pair.projects, signal))
    const row = await checked('SNAPSHOT', () => store.acquire(pair.scope, pair.ref.id, pair.ref.revision))
    try {
      check(digest(row.text) === pair.digest && isDeepStrictEqual(row.projects, pair.projects), 'SNAPSHOT')
      return row.text
    } finally { row.release() }
  }
  function verify(target, link, model) {
    const pair = pending.get(target.id)
    check(pair, 'EXPIRED')
    check(isDeepStrictEqual(link, pair.link), 'LINK')
    check(sameModel(model, pair.model), 'MODEL')
    checkPair(pair, target)
    const record = table.get(pair.key)
    check(record?.target === target.id && record.ticket === link.ticket && record.stage === 'sent', 'RESERVATION')
    return pair
  }
  function ensureLive(agent, area, turnSignal) {
    turnSignal?.throwIfAborted()
    const state = stateOf(agent)
    check(location(agent).scope === area.scope && !state.failed && !state.planning && !state.final && state.owner, 'SESSION')
  }
  async function load(agent, turnSignal) {
    const state = stateOf(agent), area = location(agent)
    ensureLive(agent, area, turnSignal)
    check(!state.verified && !leases.has(agent), 'DUPLICATE')
    if (state.incoming) {
      const pair = verify(agent, state.incoming, agent.model.current())
      const text = await current(pair)
      ensureLive(agent, area, turnSignal)
      verify(agent, state.incoming, agent.model.current())
      return { text, ref: pair.ref, projects: pair.projects }
    }
    check(state.manual, 'OWNER')
    const lease = await acquire(area, state.manual)
    try {
      await checked('DIRECTORY', () => verifyProjects(ctx.fs, area.cwd, lease.projects, turnSignal))
      ensureLive(agent, area, turnSignal)
      check(stateOf(agent).manual === state.manual && !stateOf(agent).verified, 'LINK')
      leases.set(agent, lease)
      return { text: lease.text, ref: lease.ref, projects: lease.projects }
    } catch (error) { lease.release(); throw error }
  }
  async function save(agent, args, turnSignal) {
    // Do not replace the version being checked by an in-flight archive.
    const archiving = pending.get(agent.id)?.archiving
    if (archiving) await archiving
    const state = stateOf(agent), area = location(agent)
    ensureLive(agent, area, turnSignal)
    const data = prepare(args, state.projects)
    check(data && (atThreshold(state) || state.ref || state.legacy), 'ARGS')
    await checked('DIRECTORY', () => verifyProjects(ctx.fs, area.cwd, state.projects, turnSignal))
    await checked('FILE', () => verifyLegacy(ctx.fs, area.cwd, state.legacy, turnSignal))
    const pair = pending.get(agent.id)
    if (pair) {
      checkPair(pair, agent)
      check(state.accepted && state.ref?.id === pair.ref.id, 'LINK')
    } else if (state.ref && !leases.has(agent)) {
      leases.set(agent, await acquire(area, state.ref.id, state.ref.revision))
    }
    // A sweep or another write can hold the storage queue past cancellation.
    // Recheck live authority in the queue, immediately before the mutation.
    function beforeCommit() {
      ensureLive(agent, area, turnSignal)
      check(isDeepStrictEqual(stateOf(agent).ref, state.ref) && !stateOf(agent).completed, 'SNAPSHOT')
    }
    beforeCommit()
    if (data.complete) {
      if (state.ref) await checked('STORE', () => store.complete(area.scope, state.ref, beforeCommit))
      return { outcome: 'complete', ...(state.ref && { ref: state.ref }) }
    }
    const ref = await checked('STORE', () => store.save(area.scope, data.text, data.projects, state.ref, beforeCommit))
    check(await checked('STORE', () => store.verify(area.scope, ref)) === data.text, 'STORE')
    ensureLive(agent, area, turnSignal)
    return { outcome: 'saved', ref, digest: data.saved.digest, ...(data.projects && { projects: data.projects }) }
  }
  async function start(source, config) {
    const state = stateOf(source)
    if (!state.settled || !state.outgoing || !canRelay(state, config)) return
    const active = starting.get(source.id)
    if (active) {
      if (active.ticket === state.outgoing) return
      // A later turn may finish while the old launch is still in storage or
      // session creation. Wait for its lease cleanup, then recheck THIS ticket.
      await active.done
      if (stateOf(source).outgoing === state.outgoing) return start(source, config)
      return
    }
    // Keep the original v1 row intact, including uncertain deliveries. A new
    // ticket from a later turn gets its own durable, replay-safe reservation.
    const first = table.get(source.id)
    if (first?.ticket === state.outgoing) return
    const key = first ? hash(JSON.stringify([source.id, state.outgoing])) : source.id
    if (first && table.get(key)) return
    const area = location(source), permission = ctx.permissionPresets.current(source.session)
    check(permission && permission !== 'custom', 'PERMISSION')
    const { promise, resolve: finished } = Promise.withResolvers()
    starting.set(source.id, { ticket: state.outgoing, done: promise, until: Date.now() + 15000 })
    let lease, dispatched = false
    try {
      lease = await acquire(area, state.ref.id, state.ref.revision)
      const pair = { source, key, ...area, lease, permission, model: source.model.current(), ticket: state.outgoing,
        ref: state.ref, digest: state.saved.digest, projects: state.projects }
      await idleSource(pair)
      await current(pair)
      checkSource(pair)
      await checked('STORE', () => table.put(key, { ticket: pair.ticket, stage: 'reserved' }))
      await current(pair)
      checkSource(pair)
      const created = await checked('CREATE', () => sessions.create({ workspaceId: area.workspaceId, agentPreset: name }))
      check(created.agentPreset === name && created.sessionId !== source.id, 'SESSION')
      const { agent: target } = await checked('CREATE', () => sessions.resolveAgent(created.sessionId))
      check(target && target.id === created.sessionId && local(target, area.workspaceId) && quiet(target), 'SESSION')
      check(!target.session.surface.nodes.length && !stateOf(target).steps && !stateOf(target).planning, 'SESSION')
      checkSource(pair)
      check(ctx.permissionPresets.current(target.session) === permission, 'PERMISSION')
      pair.target = target
      if (directory.get(target.session) !== pair.cwd) await checked('DIRECTORY', () => directory.set(target, pair.cwd, signal))
      checkSource(pair)
      check(target.status === 'idle' && !target.inbox.nextTurn.length && !target.session.surface.nodes.length, 'TARGET')
      target.model.select(pair.model) // Agent-local; never change the profile default.
      await checked('STORE', () => table.put(key, { ticket: pair.ticket, target: target.id, stage: 'sent' }))
      await idleSource(pair)
      await current(pair)
      checkPair(pair, target)
      check(target.status === 'idle' && !target.inbox.nextTurn.length && !target.session.surface.nodes.length &&
        target.inbox.nextStep.every(m => m.source.kind === 'working-directory'), 'TARGET')
      const message = resumeNotice(state, target.id)
      pair.link = structuredClone(message.source.link)
      pair.until = Date.now() + 300000
      pair.restoreTools = offerLoadOnly(target, signal)
      pending.set(target.id, pair)
      try { target.followup(message) } catch { forget(target); check(false, 'SEND') }
      dispatched = true
      return target
    } finally {
      starting.delete(source.id)
      finished()
      if (!dispatched) lease?.release()
    }
  }
  async function accept(target, state, model, turnSignal) {
    check(readyToAccept(state), 'STEP')
    const pair = verify(target, state.incoming, model)
    await current(pair)
    await idleSource(pair)
    await checkTarget(target)
    const latest = stateOf(target)
    check(readyToAccept(latest), 'INTERRUPTED')
    verify(target, latest.incoming, model)
    turnSignal?.throwIfAborted()
    const record = { ticket: pair.ticket, target: target.id, stage: 'accepted' }
    await checked('STORE', () => table.put(pair.key, record))
    try {
      await current(pair)
      // The durable write may have yielded to new source-side activity that
      // is only visible to the controller or workspace providers, not the inbox.
      await idleSource(pair)
      await checkTarget(target)
      turnSignal?.throwIfAborted()
      checkPair(pair, target)
      check(pending.get(target.id) === pair && readyToAccept(stateOf(target)), 'INTERRUPTED')
      pair.turnSignal = turnSignal
    } catch (error) {
      await checked('STORE', () => table.put(pair.key, { ...record, stage: 'retained' }))
      throw error
    }
  }
  function forget(target) {
    release(target)
    const pair = pending.get(target.id)
    if (pair?.target !== target) return
    pending.delete(target.id)
    pair.lease.release()
    pair.restoreTools()
  }
  function readyToArchive(state) {
    return state.accepted && state.verified && state.missedReadStep === undefined && !state.unsafe && !state.planning && !state.failed
  }
  async function finish(target, turnSignal) {
    const pair = pending.get(target.id)
    if (!pair || pair.target !== target) return
    if (pair.archiving) return pair.archiving
    if (!readyToArchive(stateOf(target))) {
      if (target.status === 'idle') forget(target)
      return
    }
    pair.archiving = archive(pair, turnSignal ?? pair.turnSignal)
    return pair.archiving
  }
  function nameTarget(session, text, incoming) {
    // The native title service is optional. Its synchronous get/rename keeps a
    // manual rename authoritative, without a second request or a chat message.
    try {
      const titles = ctx.get?.('sessionTitle')
      if (titles && !titles.get(session)) titles.rename(session, handoffTitle(text, incoming))
    } catch { ctx.logger?.warn('自动交接：未能设置新会话标题，继续交接。') }
  }
  async function archive(pair, turnSignal) {
    const { target } = pair
    const id = pair.source.id
    function checkLive() {
      const latest = stateOf(target)
      check(pending.get(target.id) === pair && !turnSignal?.aborted && readyToArchive(latest) &&
        isDeepStrictEqual(latest.ref, pair.ref) && isDeepStrictEqual(latest.incoming, pair.link), 'INTERRUPTED')
      checkPair(pair, target)
    }
    try {
      const record = table.get(pair.key)
      check(record?.stage === 'accepted' && record.target === target.id && record.ticket === pair.ticket, 'RESERVATION')
      try {
        await idleSource(pair)
        const text = await current(pair)
        await checkTarget(target)
        checkLive()
        nameTarget(target.session, text, pair.link)
        // rename publishes a synchronous session event. Listeners can cancel
        // the turn, dispose the pair or resume the source before we return.
        checkLive()
        const result = await checked('ARCHIVE', () => ctx.workspaceController.archiveSession({ sessionId: id }))
        check(result.archivedSessionIds.includes(id), 'ARCHIVE')
      } catch (error) {
        await table.put(pair.key, { ...record, stage: 'retained' })
        throw error
      }
      await table.put(pair.key, { ...record, stage: 'archived' })
    } finally {
      if (pending.get(target.id) === pair) {
        pending.delete(target.id)
        if (target.status === 'idle') pair.lease.release()
        else leases.set(target, pair.lease)
      }
    }
  }
  // Check live activity at deletion time, not from a stale startup snapshot.
  function sweep() {
    return store.sweep(id => {
      if (signal.aborted || busy.has('task:' + id)) return false
      for (const agent of ctx.agents.list()) {
        if (!isMain(agent) || ctx.agentPresets.presetForSession(agent.session) !== name) continue
        const s = stateOf(agent)
        if (!s) return false
        if (!quiet(agent) && [s.ref?.id, s.incoming?.ref.id, s.manual].includes(id)) return false
        for (const m of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
          if (m.source?.link?.ref?.id === id || m.content?.some(b => b.text?.includes(id))) return false
        }
      }
      return true
    })
  }
  function transferring(agent) {
    // Bound the extra admission guard too. A late launch still has to prove
    // source idleness and a settled, unchanged ticket before it can proceed.
    if (signal.aborted) return false
    const now = Date.now()
    if (starting.get(agent.id)?.until > now) return true
    for (const pair of pending.values()) {
      if (pair.source === agent && !pair.archiving && pair.until > now && !stateOf(pair.target).accepted) return true
    }
    return false
  }
  return { start, verify, accept, finish, warn, forget, release, load, save, location, sweep, transferring }
}

export async function apply(ctx) {
  const progress = await ctx.sessionProjections.register(projection)
  await ctx.sessionProjections.register(inputProjection)
  const lifetime = new AbortController()
  const open = async spec => {
    const domain = await ctx.storageDomain.open(spec)
    ctx.effect(() => () => domain.close())
    return domain
  }
  const domain = await open(domainSpec)
  const tasks = await open(snapshotDomain)
  const relay = createRelay(ctx, progress, domain.table('transfers'), lifetime.signal, createSnapshots(tasks.table('tasks')))
  // Read v1.0.2's stale markers but never modify legacy records.
  try {
    const unsaved = (await open(failureSpec)).table('unsaved')
    relay.failedVersion = (session, path = file) => unsaved.get(hash(pathKey(ctx.workingDirectory.get(session), path)))
  } catch { ctx.logger.warn('无法复核旧记录上次更新结果，请按实际进度接手。') }
  ctx.provide('handoffRelay', relay)
  // The committed acceptance, not a page subscription or a later tool, is the
  // handoff boundary. Only a live reserved pair can act on this projection.
  ctx.sessionProjections.onChanged((session, key, value) => {
    if (key !== projection.key || typeof value !== 'string' || !value.startsWith('take:')) return
    const agent = ctx.agents.get(session.id)
    if (agent?.session === session) void relay.finish(agent).catch(error => relay.warn(error, '归档复核'))
  })
  ctx.on('agent/disposed', ({ agent }) => relay.forget(agent))
  const sweep = () => relay.sweep().catch(() => ctx.logger.warn('未确认过期交接清理，保留无法核实的任务。'))
  const timer = setInterval(sweep, 24 * 60 * 60 * 1000)
  timer.unref?.()
  ctx.effect(() => () => { clearInterval(timer); lifetime.abort() })
  await sweep()
}
