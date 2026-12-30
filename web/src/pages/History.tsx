import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Message } from '../components/common'
import { isRemoved, removeItems, undoUpdate, type HistoryAction, type HistoryRow } from '../lib/history'
import { fetchAll, must, supabase } from '../lib/supabase'

/**
 * History page (2026-12-15): every add, bulk upload, edit and delete made in the portal, newest first. An add or a bulk
 * upload can be undone here, as a whole or item by item: the items are deleted from the tracker (with the topics the
 * upload created, when nothing else uses them) and the entry stays, marked "Removed".
 */

const LABEL: Record<HistoryAction, string> = {
  add: 'Added',
  bulk: 'Bulk upload',
  update: 'Client update',
  edit: 'Edited',
  delete: 'Deleted',
}

function when(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function History() {
  const [rows, setRows] = useState<HistoryRow[] | null>(null)
  const [error, setError] = useState('')
  const [action, setAction] = useState<'' | HistoryAction>('')
  const [q, setQ] = useState('')
  const [open, setOpen] = useState<Set<number>>(new Set())
  // What waits for "Yes, remove": a whole entry (ids = all its items left) or one item.
  // undo: a Client update (puts its old values back) instead of removing items.
  const [confirm, setConfirm] = useState<{ entry: number; ids: number[]; undo?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  // Items of adds / uploads still in the tracker (one deleted later from its Edit popup can't be removed again).
  const [alive, setAlive] = useState<Set<number>>(new Set())

  useEffect(() => {
    ;(async () => {
      const all = await fetchAll<HistoryRow>(() =>
        supabase.from('history').select('*').order('id', { ascending: false }),
      )
      const ids = [
        ...new Set(all.filter((h) => h.action === 'add' || h.action === 'bulk').flatMap((h) => h.content_ids)),
      ]
      const found = new Set<number>()
      for (let i = 0; i < ids.length; i += 500)
        for (const r of must(
          await supabase
            .from('contents')
            .select('id')
            .in('id', ids.slice(i, i + 500)),
        ) as { id: number }[])
          found.add(r.id)
      setAlive(found)
      setRows(all)
    })().catch((e) => setError(e.message))
  }, [])

  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean)
    return (rows ?? []).filter((h) => {
      if (action && h.action !== action) return false
      if (!words.length) return true
      const hay = [h.summary, h.source, ...(h.details.items ?? []).map((i) => `${i.name} ${i.client} ${i.track}`)]
        .join(' ')
        .toLowerCase()
      return words.every((w) => hay.includes(w))
    })
  }, [rows, action, q])

  const toggle = (id: number) =>
    setOpen((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })

  const doRemove = async () => {
    if (!confirm) return
    const h = rows?.find((r) => r.id === confirm.entry)
    if (!h) return
    setBusy(true)
    setError('')
    try {
      const next = confirm.undo ? await undoUpdate(h) : await removeItems(h, confirm.ids)
      setRows((all) => all && all.map((r) => (r.id === h.id ? next : r)))
      setConfirm(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page stack">
      <header>
        <h1>History</h1>
        <p className="muted">
          Every item added (one by one or by Bulk Upload), edited or deleted in the portal, newest first. An add or a
          bulk upload can be removed here: its items are deleted from the tracker.{' '}
          <Link to="/">Back to the tracker</Link>
        </p>
      </header>

      <Message kind="error">{error}</Message>
      {rows === null && !error && <p className="muted">Loading…</p>}
      {rows && rows.length === 0 && (
        <p className="muted">Nothing recorded yet. Changes made from now on show up here.</p>
      )}

      {rows && rows.length > 0 && (
        <div className="filters">
          <input
            type="search"
            className="grow"
            placeholder="Search content, client, track or file"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <select value={action} onChange={(e) => setAction(e.target.value as '' | HistoryAction)} aria-label="Action">
            <option value="">All changes</option>
            {(Object.keys(LABEL) as HistoryAction[]).map((a) => (
              <option key={a} value={a}>
                {LABEL[a]}
              </option>
            ))}
          </select>
        </div>
      )}

      {shown.map((h) => {
        const items = h.details.items ?? []
        const canUndo = h.action === 'add' || h.action === 'bulk'
        const left = h.content_ids.filter((id) => !isRemoved(h, id) && alive.has(id))
        const gone = h.content_ids.filter((id) => isRemoved(h, id)).length
        const deletedLater = canUndo ? h.content_ids.filter((id) => !isRemoved(h, id) && !alive.has(id)).length : 0
        const isOpen = open.has(h.id)
        const isUpdate = h.action === 'update'
        return (
          <section key={h.id} className={`card history-entry${h.removed_at ? ' removed' : ''}`}>
            <div className="history-head">
              <span className={`history-badge ${h.action}`}>{LABEL[h.action]}</span>
              <div className="grow">
                <div className="strong">{h.summary}</div>
                <div className="muted">
                  {when(h.created_at)} · {h.source}
                  {h.removed_at && (
                    <>
                      {' '}
                      · {isUpdate ? 'Undone' : 'Removed'} {when(h.removed_at)}
                    </>
                  )}
                  {!h.removed_at && gone > 0 && (
                    <>
                      {' '}
                      · {gone} of {h.content_ids.length} removed
                    </>
                  )}
                  {deletedLater > 0 && (
                    <> · {deletedLater === h.content_ids.length ? 'deleted' : `${deletedLater} deleted`} later</>
                  )}
                </div>
              </div>
              <button className="small" onClick={() => toggle(h.id)}>
                {isOpen
                  ? 'Hide'
                  : h.action === 'edit' || isUpdate
                    ? `Show changes${isUpdate ? ` (${h.details.changes?.length ?? 0})` : ''}`
                    : `Show items (${items.length})`}
              </button>
              {isUpdate && !h.removed_at && (
                <button
                  className="small danger"
                  disabled={busy}
                  onClick={() => setConfirm({ entry: h.id, ids: [], undo: true })}
                >
                  Undo
                </button>
              )}
              {canUndo && left.length > 0 && (
                <button className="small danger" disabled={busy} onClick={() => setConfirm({ entry: h.id, ids: left })}>
                  Remove {left.length > 1 ? `all ${left.length}` : ''}
                </button>
              )}
            </div>

            {confirm?.entry === h.id && (
              <div className="history-confirm">
                {confirm.undo ? (
                  <span>
                    Put back the values and topics these items had before this update, and delete the items it added?
                    Changes made to these items after the update are overwritten. This cannot be undone.
                  </span>
                ) : (
                  <span>
                    Delete {confirm.ids.length === 1 ? 'this item' : `these ${confirm.ids.length} items`} from the
                    tracker, with
                    {confirm.ids.length === 1 ? ' its' : ' their'} topic links? Topics this upload created are deleted
                    too, if no other item uses them. This cannot be undone.
                  </span>
                )}
                <button className="small danger" disabled={busy} onClick={doRemove}>
                  {busy ? 'Working…' : confirm.undo ? 'Yes, undo' : 'Yes, remove'}
                </button>
                <button className="small" disabled={busy} onClick={() => setConfirm(null)}>
                  Cancel
                </button>
              </div>
            )}

            {isOpen && (
              <div className="history-body">
                {items.length > 0 && !isUpdate && (
                  <table className="history-items">
                    <thead>
                      <tr>
                        <th>Client</th>
                        <th>Track</th>
                        <th>Type · Day</th>
                        <th>Content</th>
                        {canUndo && <th />}
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((i) => {
                        const off = isRemoved(h, i.id)
                        const later = canUndo && !off && !alive.has(i.id)
                        return (
                          <tr key={i.id} className={off || later ? 'removed' : undefined}>
                            <td>{i.client}</td>
                            <td>{i.track}</td>
                            <td>
                              {i.type}
                              {i.day && <div className="muted">{i.day}</div>}
                            </td>
                            <td>{i.name}</td>
                            {canUndo && (
                              <td>
                                {off || later ? (
                                  <span className="muted">{off ? 'Removed' : 'Deleted later'}</span>
                                ) : (
                                  items.length > 1 && (
                                    <button
                                      className="small"
                                      disabled={busy}
                                      onClick={() => setConfirm({ entry: h.id, ids: [i.id] })}
                                    >
                                      Remove
                                    </button>
                                  )
                                )}
                              </td>
                            )}
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
                {(h.details.changes ?? []).length > 0 && (
                  <table className="history-items">
                    <thead>
                      <tr>
                        <th>Field</th>
                        <th>Before</th>
                        <th>After</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(h.details.changes ?? []).map((c, n) => (
                        <tr key={n}>
                          <td>{c.field}</td>
                          <td className="history-val">{c.from || '—'}</td>
                          <td className="history-val">{c.to || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </section>
        )
      })}
      {rows && rows.length > 0 && shown.length === 0 && <p className="muted">No changes match.</p>}
    </div>
  )
}
