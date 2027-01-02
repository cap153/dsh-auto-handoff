window.__ModuleLoader__.load({
  id: '@local/dsh-auto-handoff',
  factory(require) {
    const inputKey = 'localAutoHandoffInputV1'
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
    const dispatchMs = 15000, activeMs = 300000
    const strings = {
      zh: {
        write: '正在保存交接进度，暂时无法发送消息。',
        wait: '正在创建接手会话，暂时无法发送消息。',
        read: '正在核对交接记录，核对完成后即可发送。',
        failed: '交接已中断，已恢复发送。请先检查原会话的回执和消息队列，避免重复执行。',
        timeout: '交接状态更新超时，已恢复发送。请先确认是否已有会话接手。',
      },
      en: {
        write: 'Saving handoff progress. Sending is temporarily disabled.',
        wait: 'Starting the next session. Sending is temporarily disabled.',
        read: 'Verifying the handoff. Sending will resume after verification.',
        failed: 'Handoff interrupted. Sending restored. Check the original receipt and queue before retrying.',
        timeout: 'Handoff status timed out. Sending restored. Check for a successor before sending.',
      },
    }
    function valueOf(snapshot, id, key) {
      const row = snapshot.byId[id]
      if (!row || row.origin || row.parentId) return null
      const live = snapshot.projectionsBySession?.[id]?.values
      return live && Object.hasOwn(live, key) ? live[key] : row.projectionValues?.[key]
    }

    // Keep the short, idle dispatch gap separate from a running save or read.
    // Replayed send receipts alone (even recent ones) are not evidence of work.
    function locksFor(snapshot, archived, owned, now) {
      const desired = new Map(), failed = new Set(), peers = new Map(), queued = new Map(), waiting = []
      for (const id of snapshot.ids) {
        const receipt = valueOf(snapshot, id, 'localAutoHandoffV5')
        if (typeof receipt === 'string' && receipt.startsWith('take:')) peers.set(receipt.slice(5), 'done')
        const phase = valueOf(snapshot, id, inputKey)
        if (typeof phase !== 'string') continue
        const [stage, stamp, ticket, extra] = phase.split(':')
        const at = Number(stamp)
        if (extra !== undefined || !Number.isSafeInteger(at) || at <= 0 || at > now + 30000) continue
        if (stage === 'failed') {
          failed.add(id)
          if (uuid.test(ticket)) peers.set(ticket, 'failed')
          continue
        }
        if (archived.has(id)) continue
        if (stage === 'read' && uuid.test(ticket) && receipt !== `take:${ticket}`) {
          if (!snapshot.byId[id].running) {
            queued.set(ticket, id)
            continue
          }
          const lock = { stage, until: at + activeMs, check: id }
          desired.set(id, lock)
          peers.set(ticket, lock)
          continue
        }
        // Status, input phase and receipt can arrive independently. Bridge a
        // partial update only for a sender we already saw saving. Never use an
        // unconfirmed ticket to lock a second session or restart the deadline.
        const previous = owned.get(id)
        const observed = previous?.stage === 'write' || previous?.stage === 'wait'
        if (stage === 'write' && (ticket === undefined || uuid.test(ticket))) {
          if (snapshot.byId[id].running) desired.set(id, { stage, until: at + activeMs, check: id })
          else if (observed) desired.set(id, { stage: 'wait', until: Math.min(previous.until, now + dispatchMs), check: id })
        } else if (stage === 'wait' && uuid.test(ticket)) {
          const until = at + dispatchMs
          if (receipt === `send:${ticket}`) waiting.push({ id, ticket, until, observed })
          else if (observed) desired.set(id, { stage, until, check: id })
        }
      }
      for (const { id, ticket, until, observed } of waiting) {
        const peer = peers.get(ticket)
        if (peer === 'failed') failed.add(id)
        else if (peer && peer !== 'done') desired.set(id, peer)
        else if (!peer && observed) {
          desired.set(id, { stage: 'wait', until, check: id })
          const target = queued.get(ticket)
          if (target) desired.set(target, { stage: 'read', until, check: target })
        }
      }
      return { desired, failed }
    }

    function installInputLock(ctx) {
      const { blocks } = ctx.conversation
      const list = ctx.sessions.list, workspaces = ctx.workspaces.list
      const owned = new Map(), t = ctx.locale.bind('auto-handoff-input')
      ctx.effect(() => ctx.locale.register('auto-handoff-input', strings))
      // A native block keeps the editor, attachments and Stop action in place.
      // Its placeholder is hidden by non-empty drafts, so also announce it above them.
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock', id: 'auto-handoff-input', order: 1,
      }, function HandoffStatus({ sessionId }) {
        const React = require('react'), store = blocks.storeFor(sessionId)
        const block = React.useSyncExternalStore(fn => store.subscribe(fn), () => store.getSnapshot())
        if (!block || owned.get(sessionId)?.block !== block) return null
        return React.createElement('div', { role: 'status', style: {
          display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', fontSize: 13,
        } }, React.createElement('progress', { 'aria-hidden': true, style: { width: 42, height: 6 } }), block.reason)
      }))
      function release(id, note) {
        const entry = owned.get(id)
        owned.delete(id)
        entry.unsubscribe()
        // The registry is shared. Never clear another plugin's replacement.
        if (!entry.block || blocks.storeFor(id).getSnapshot() !== entry.block) return
        blocks.set(id, undefined)
        const scope = note && ctx.sessions.scope(id)
        if (scope) ctx.conversation.input.for(scope).notify('info', t(note))
      }
      function hold(id, lock) {
        const store = blocks.storeFor(id)
        let entry = owned.get(id)
        if (entry?.store !== store) {
          entry?.unsubscribe()
          entry = { store, unsubscribe: store.subscribe(() => {
            if (!store.getSnapshot() && owned.get(id) === entry) publish(id, entry)
          }) }
          owned.set(id, entry)
        }
        if (entry.until !== lock.until || entry.stage !== lock.stage) entry.review = undefined
        Object.assign(entry, lock)
        publish(id, entry)
      }
      function publish(id, entry) {
        const current = entry.store.getSnapshot()
        if (current && current !== entry.block) return
        const reason = t(entry.stage)
        if (current?.reason === reason) return
        entry.block = { reason }
        blocks.set(id, entry.block)
      }
      ctx.effect(() => {
        let timer, disposed = false
        function reconcile() {
          if (disposed) return
          clearTimeout(timer)
          const snapshot = list.getSnapshot(), workspace = workspaces.getSnapshot()
          if (snapshot.phase !== 'ready' || workspace.phase === 'pending') {
            for (const id of owned.keys()) release(id)
            return
          }
          const now = Date.now()
          const { desired, failed } = locksFor(snapshot, new Set(workspace.archivedSessionIds), owned, now)
          for (const id of owned.keys()) {
            if (!desired.has(id)) release(id, failed.has(id) ? 'failed' : null)
          }
          let deadline = Infinity
          const refresh = new Set()
          for (const [id, lock] of desired) {
            if (lock.until > now) {
              hold(id, lock)
              deadline = Math.min(deadline, lock.until)
              continue
            }
            // Don't acquire expired history. Give an existing lock one bounded
            // refresh; a newer stage or a receipt wins over this old deadline.
            const entry = owned.get(id)
            if (!entry) continue
            if (!entry.review) {
              entry.review = now + 3000
              refresh.add(lock.check)
            }
            if (entry.review <= now) release(id, 'timeout')
            else deadline = Math.min(deadline, entry.review)
          }
          if (deadline !== Infinity) timer = setTimeout(reconcile, Math.max(1, deadline - Date.now()))
          for (const id of refresh) void ctx.sessions.refreshProjections(id).catch(() => {})
        }
        const off = [list.subscribe(reconcile), workspaces.subscribe(reconcile), ctx.locale.subscribe(reconcile)]
        reconcile()
        return () => {
          disposed = true
          off.forEach(unsubscribe => unsubscribe())
          clearTimeout(timer)
          for (const id of owned.keys()) release(id)
        }
      })
    }
    return {
      inject: ['sessions', 'workspaces', 'uiWorkspace', 'layout'],
      apply(ctx) {
        ctx.inject(['conversation', 'slots', 'locale'], installInputLock)
        // Archiving clears mainView and unmounts the composer. Keep the listener
        // at page scope so the workspace and session feeds may arrive either way.
        ctx.effect(() => {
          const list = ctx.sessions.list, workspaces = ctx.workspaces.list, panel = ctx.layout.panelInfo
          // A receipt can precede the sender projection. Bind its first sighting
          // to the uninterrupted selection, never to a later visit to that row.
          const seen = new Map()
          let baseline = true, source, ticket, selection = 0
          function changed() {
            const snapshot = list.getSnapshot()
            const { byId, ids, phase } = snapshot
            const { archivedSessionIds: archived, phase: workspacePhase } = workspaces.getSnapshot()
            if (phase !== 'ready' || workspacePhase === 'pending') {
              baseline = true
              source = ticket = undefined
              return
            }
            // byId also contains retained children outside the Host catalog (ids).
            const main = Object.keys(byId).filter(id => byId[id].retainedBy?.mainView > 0)
            const view = id => valueOf(snapshot, id, 'localAutoHandoffV5')
            // Only an archive of the exact selection may bridge an empty main view.
            // Never adopt a different archived row, even when it has a live receipt.
            const previous = source
            if (panel.getSnapshot().activePanelId !== null || main.length > 1) source = ticket = undefined
            else if (main.length === 1 && !archived.includes(main[0])) source = main[0]
            else if ((main.length && main[0] !== source) || !archived.includes(source)) source = ticket = undefined
            if (source !== previous) selection++
            if (source && byId[source]) {
              const from = view(source)
              ticket = typeof from === 'string' && from.startsWith('send:') && uuid.test(from.slice(5))
                ? from.slice(5) : undefined
            }
            let target
            for (const id of ids) {
              const value = view(id)
              if (typeof value !== 'string' || !value.startsWith('take:')) continue
              const receipt = value.slice(5)
              if (!seen.has(receipt)) seen.set(receipt, !baseline && source && id !== source ? { selection, id } : null)
              const first = seen.get(receipt)
              if (!first) continue
              // The old send ticket can linger until a reused source catches up.
              // Only ambiguity, navigation or archival invalidates an early receipt.
              if (first.id !== id || first.selection !== selection || archived.includes(id)) {
                seen.set(receipt, null)
              } else if (receipt === ticket) target = id
            }
            baseline = false
            if (!target || !seen.get(ticket)) return
            seen.set(ticket, null)
            source = ticket = undefined
            ctx.uiWorkspace.openSession(target)
          }
          changed()
          const offList = list.subscribe(changed), offWorkspaces = workspaces.subscribe(changed)
          let active = panel.getSnapshot().activePanelId
          const offPanel = panel.subscribe(() => {
            const next = panel.getSnapshot().activePanelId
            if (next === active) return
            active = next
            changed()
          })
          return () => { offList(); offWorkspaces(); offPanel() }
        })
      },
    }
  },
})
