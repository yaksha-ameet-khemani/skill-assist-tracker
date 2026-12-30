import { useEffect, useMemo, useState } from 'react'
import { Message } from './common'
import { applyClientUpdate, type ApplyResult } from '../lib/clientApply'
import {
  diffClient,
  downloadClient,
  loadClient,
  loadTracks,
  readClientSheet,
  type ClientDiff,
  type FieldKey,
} from '../lib/clientSheet'
import { must, supabase, type ContentType } from '../lib/supabase'

/**
 * Client update (2026-12-30): the "Client update" format of Bulk Upload. Choose the client and the sheet downloaded
 * with "Download client data" (after fixing rows in Excel); every difference from the tracker is listed, ticked, and
 * only the ticked ones are saved. Items changed on the site after the download start unticked.
 */

type Client = { id: number; name: string }
type Key = FieldKey | 'topics'

function useClients() {
  const [clients, setClients] = useState<Client[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    supabase
      .from('clients')
      .select('id,name')
      .order('name')
      .then((r) => setClients(must(r)))
      .catch((e: Error) => setError(e.message))
  }, [])
  return { clients, error }
}

export function ClientUpdate({ onSaved, onClose }: { onSaved: (ids: number[]) => void; onClose: () => void }) {
  const { clients, error: clientsError } = useClients()
  const [clientId, setClientId] = useState(0)
  const client = clients.find((c) => c.id === clientId)
  const [file, setFile] = useState<File | null>(null)
  const [diff, setDiff] = useState<ClientDiff | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [sel, setSel] = useState<Map<number, Set<Key>>>(new Map())
  const [selAdded, setSelAdded] = useState<Set<number>>(new Set())
  const [selCsm, setSelCsm] = useState<Set<number>>(new Set())
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [error, setError] = useState('')
  const [result, setResult] = useState<ApplyResult | null>(null)

  const load = async (c: Client, f: File) => {
    setBusy(true)
    setError('')
    setDiff(null)
    setResult(null)
    try {
      const [read, current, tracks, types] = await Promise.all([
        readClientSheet(f),
        loadClient(c.id),
        loadTracks(c.id),
        supabase
          .from('content_types')
          .select('name,sort_order')
          .then((r) => must(r) as ContentType[]),
      ])
      setWarnings(read.warnings)
      const d = diffClient(read.items, current, types, c.name, tracks)
      setDiff(d)
      setSel(new Map(d.updates.map((u) => [u.current.id, new Set(u.changedSince ? [] : u.changes.map((x) => x.key))])))
      setSelAdded(new Set(d.added.map((a) => a.row)))
      setSelCsm(new Set(d.csm.map((x) => x.trackId)))
    } catch (e) {
      setError(`Could not read the file: ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (client && file) load(client, file)
  }, [clientId, file]) // eslint-disable-line react-hooks/exhaustive-deps

  const count = useMemo(
    () => [...sel.values()].reduce((n, s) => n + s.size, 0) + selAdded.size + selCsm.size,
    [sel, selAdded, selCsm],
  )
  const total = diff ? diff.updates.reduce((n, u) => n + u.changes.length, 0) + diff.added.length + diff.csm.length : 0

  const setAll = (on: boolean) => {
    if (!diff) return
    setSel(new Map(diff.updates.map((u) => [u.current.id, new Set(on ? u.changes.map((x) => x.key) : [])])))
    setSelAdded(new Set(on ? diff.added.map((a) => a.row) : []))
    setSelCsm(new Set(on ? diff.csm.map((x) => x.trackId) : []))
  }
  const toggleField = (id: number, k: Key) =>
    setSel((m) => {
      const n = new Map(m)
      const s = new Set(n.get(id))
      if (s.has(k)) s.delete(k)
      else s.add(k)
      n.set(id, s)
      return n
    })
  const toggleItem = (id: number, keys: Key[], on: boolean) =>
    setSel((m) => new Map(m).set(id, new Set(on ? keys : [])))
  const toggleIn = <T,>(set: Set<T>, v: T) => {
    const n = new Set(set)
    if (n.has(v)) n.delete(v)
    else n.add(v)
    return n
  }

  const apply = async () => {
    if (!client || !diff) return
    setBusy(true)
    setError('')
    try {
      const res = await applyClientUpdate(
        client,
        diff,
        { updates: sel, added: selAdded, csm: selCsm },
        file?.name ?? '',
        setProgress,
      )
      setResult(res)
      if (res.failed.some((f) => /passcode/i.test(f)))
        setError('Enter the team passcode (🔒 at the top right) to save changes.')
      // [] = re-read every item (fields, tracks, topics and new items may all have changed).
      if (res.done.length) onSaved([])
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setProgress('')
      setBusy(false)
    }
  }

  return (
    <>
      <div className="form-row">
        <label className="week-field">
          Client
          <select value={clientId} disabled={busy} onChange={(e) => setClientId(Number(e.target.value))}>
            <option value={0}>Choose the client…</option>
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="week-field grow">
          Client sheet (from “Download client data”)
          <input
            type="file"
            accept=".xlsx,.xls"
            disabled={busy || !client}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </label>
      </div>
      <p className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
        Every difference between the sheet and the tracker is listed below; only the ticked ones are saved. History
        keeps an Undo for the whole update.
      </p>

      <Message kind="error">{clientsError || error}</Message>
      {warnings.map((w) => (
        <Message key={w} kind="error">
          {w}
        </Message>
      ))}
      {busy && !diff && <p className="muted">Reading and comparing…</p>}

      {diff && !result && (
        <>
          <p>
            <strong>{diff.updates.length}</strong> items changed · <strong>{diff.added.length}</strong> new ·{' '}
            <strong>{diff.csm.length}</strong> CSM changes · {diff.unchanged} unchanged
            {diff.errors.length > 0 && (
              <>
                {' '}
                · <span className="danger">{diff.errors.length} rows with problems (not saved)</span>
              </>
            )}
            {total > 0 && (
              <>
                {' '}
                ·{' '}
                <button className="link-like" onClick={() => setAll(true)}>
                  tick all
                </button>{' '}
                /{' '}
                <button className="link-like" onClick={() => setAll(false)}>
                  untick all
                </button>
              </>
            )}
          </p>
          {total === 0 && diff.errors.length === 0 && (
            <p className="muted">No changes: the sheet matches the tracker.</p>
          )}

          {diff.errors.length > 0 && (
            <div className="update-block">
              <h3>Rows with problems (fix them in the sheet and upload again)</h3>
              <ul>
                {diff.errors.map((e, i) => (
                  <li key={i}>
                    {e.row ? `Row ${e.row}: ` : ''}
                    {e.text}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {diff.csm.length > 0 && (
            <div className="update-block">
              <h3>CSM (applies to every item of the track)</h3>
              <table className="update-table">
                <tbody>
                  {diff.csm.map((c) => (
                    <tr key={c.trackId}>
                      <td className="tick">
                        <input
                          type="checkbox"
                          checked={selCsm.has(c.trackId)}
                          onChange={() => setSelCsm((s) => toggleIn(s, c.trackId))}
                        />
                      </td>
                      <td className="field">{c.track}</td>
                      <td className="old">{c.from || '—'}</td>
                      <td className="new">{c.to || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {diff.updates.map((u) => {
            const keys = u.changes.map((c) => c.key)
            const s = sel.get(u.current.id) ?? new Set()
            return (
              <div key={u.current.id} className={`update-block${u.changedSince ? ' warn' : ''}`}>
                <label className="update-item">
                  <input
                    type="checkbox"
                    checked={s.size === keys.length}
                    ref={(el) => {
                      if (el) el.indeterminate = s.size > 0 && s.size < keys.length
                    }}
                    onChange={(e) => toggleItem(u.current.id, keys, e.target.checked)}
                  />
                  <strong>{u.current.row.name}</strong>
                  <span className="muted">
                    Row {u.item.row} · {u.current.values.track} · {u.current.values.type}
                    {u.current.values.day && ` · ${u.current.values.day}`}
                  </span>
                </label>
                {u.changedSince && (
                  <p className="danger" style={{ margin: '4px 0' }}>
                    ⚠ Changed on the site after this sheet was downloaded: ticking a field here overwrites that change.
                  </p>
                )}
                <table className="update-table">
                  <thead>
                    <tr>
                      <th />
                      <th>Field</th>
                      <th>Now</th>
                      <th>From the sheet</th>
                    </tr>
                  </thead>
                  <tbody>
                    {u.changes.map((c) => (
                      <tr key={c.key}>
                        <td className="tick">
                          <input
                            type="checkbox"
                            checked={s.has(c.key)}
                            onChange={() => toggleField(u.current.id, c.key)}
                          />
                        </td>
                        <td className="field">{c.label}</td>
                        <td className="old">{c.from || '—'}</td>
                        <td className="new">{c.to || '(empty)'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          })}

          {diff.added.length > 0 && (
            <div className="update-block">
              <h3>New items (rows without an ID)</h3>
              <table className="update-table">
                <thead>
                  <tr>
                    <th />
                    <th>Row</th>
                    <th>Track</th>
                    <th>Type · Day</th>
                    <th>Content</th>
                    <th>Topics</th>
                  </tr>
                </thead>
                <tbody>
                  {diff.added.map((a) => (
                    <tr key={a.row}>
                      <td className="tick">
                        <input
                          type="checkbox"
                          checked={selAdded.has(a.row)}
                          onChange={() => setSelAdded((s) => toggleIn(s, a.row))}
                        />
                      </td>
                      <td>{a.row}</td>
                      <td>{a.values.track}</td>
                      <td>
                        {a.typeName}
                        {a.values.day && <div className="muted">{a.values.day}</div>}
                      </td>
                      <td className="new">{a.values.name}</td>
                      <td className="new">{a.topics.map((t) => t.topic).join('; ') || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {result && (
        <div className="update-block">
          <h3>
            Saved {result.done.length}
            {result.failed.length > 0 && `, ${result.failed.length} failed`}
          </h3>
          {result.failed.length > 0 && (
            <ul className="danger">
              {result.failed.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          )}
          <p className="muted">Undo the whole update from the History page if something is wrong.</p>
        </div>
      )}

      <footer className="form-row" style={{ justifyContent: 'flex-end' }}>
        {progress && <span className="muted grow">{progress}</span>}
        {result ? (
          <button className="primary" onClick={onClose}>
            Done
          </button>
        ) : (
          <button className="primary" disabled={busy || !count} onClick={apply}>
            {count ? `Save ${count} ticked change${count === 1 ? '' : 's'}` : 'Save'}
          </button>
        )}
      </footer>
    </>
  )
}

/** "Download client data" popup: one client's every item as Excel, to fix and upload back with Client update. */
export function DownloadClient({ initial, onClose }: { initial?: string; onClose: () => void }) {
  const { clients, error: clientsError } = useClients()
  const [name, setName] = useState(initial ?? '')
  const client = clients.find((c) => c.name === name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const go = async () => {
    if (!client) return
    setBusy(true)
    setError('')
    try {
      await downloadClient(client)
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="overlay" onClick={busy ? undefined : onClose}>
      <div className="panel card stack" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <header className="form-row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>Download client data</h2>
          <button className="small" onClick={onClose} disabled={busy}>
            Close
          </button>
        </header>
        <p className="muted" style={{ margin: 0 }}>
          Every item of the client in one Excel, with its topics and sub-topics. Fix any cells, then upload it with Bulk
          Upload → “Client update” to review and approve each change.
        </p>
        <Message kind="error">{clientsError || error}</Message>
        <div className="form-row">
          <select value={name} onChange={(e) => setName(e.target.value)} disabled={busy} className="grow">
            <option value="">Choose the client…</option>
            {clients.map((c) => (
              <option key={c.id}>{c.name}</option>
            ))}
          </select>
          <button className="primary" disabled={!client || busy} onClick={go}>
            {busy ? 'Preparing…' : 'Download Excel'}
          </button>
        </div>
      </div>
    </div>
  )
}
