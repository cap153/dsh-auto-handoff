window.__ModuleLoader__.load({
  id: '@local/dsh-auto-handoff',
  factory() {
    return {
      inject: ['sessions', 'workspaces', 'uiWorkspace', 'layout'],
      apply(ctx) {
        // Archiving clears mainView and unmounts the composer. Keep the listener
        // at page scope so the workspace and session feeds may arrive either way.
        ctx.effect(() => {
          const list = ctx.sessions.list, workspaces = ctx.workspaces.list, panel = ctx.layout.panelInfo
          // A receipt can precede the sender projection. Bind its first sighting
          // to the uninterrupted selection, never to a later visit to that row.
          const seen = new Map()
          let baseline = true, source, ticket, selection = 0
          function changed() {
            const { byId, ids, phase, projectionsBySession } = list.getSnapshot()
            const { archivedSessionIds: archived, phase: workspacePhase } = workspaces.getSnapshot()
            if (phase !== 'ready' || workspacePhase === 'pending') {
              baseline = true
              source = ticket = undefined
              return
            }
            // byId also contains retained children outside the Host catalog (ids).
            const main = Object.keys(byId).filter(id => byId[id].retainedBy?.mainView > 0)
            const view = id => {
              const row = byId[id]
              if (!row || row.origin || row.parentId) return null
              const live = projectionsBySession?.[id]?.values
              return live && Object.hasOwn(live, 'localAutoHandoffV5')
                ? live.localAutoHandoffV5 : row.projectionValues?.localAutoHandoffV5
            }
            // Only an archive of the exact selection may bridge an empty main view.
            // Never adopt a different archived row, even when it has a live receipt.
            const previous = source
            if (panel.getSnapshot().activePanelId !== null || main.length > 1) source = ticket = undefined
            else if (main.length === 1 && !archived.includes(main[0])) {
              source = main[0]
              ticket = undefined
            } else if ((main.length && main[0] !== source) || !archived.includes(source)) source = ticket = undefined
            if (source !== previous) selection++
            if (source && byId[source]) {
              const from = view(source)
              ticket = typeof from === 'string' && /^send:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(from)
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
