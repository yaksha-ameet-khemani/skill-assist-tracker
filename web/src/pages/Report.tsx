import { useEffect, useMemo, useState } from 'react'
import { Message } from '../components/common'
import { downloadXlsx } from '../lib/excel'
import { fetchAll, must, supabase } from '../lib/supabase'

/**
 * Report page (2026-12-18): hands-on content delivered per client, split by type (Daily Assignment, Milestone
 * Assessment, Capstone, …), by delivery date. On top: one table for any From / To dates (empty From = from the start);
 * below: one table per week (Monday–Sunday), newest first. Each table shows only the types it has.
 * Daily Assignment is shown as Assignment and Milestone Assessment as Assessment.
 * Platform is always Skill Assist: T1 work is not in the tracker.
 */

/** Report-only merge: Daily Assignment counts as Assignment, Milestone Assessment as Assessment (tracker keeps both). */
const MERGE: Record<string, string> = { 'Daily Assignment': 'Assignment', 'Milestone Assessment': 'Assessment' }
const merged = (t: string) => MERGE[t] ?? t

type Row = { client_id: number; content_type: string; delivery_date: string | null }
type Line = { name: string; total: number; byType: Map<string, number> }
type Week = { start: Date; rows: Row[] }

/** Monday of the week the yyyy-mm-dd date falls in (UTC, so no time-zone shifts). */
function monday(iso: string): Date {
  const d = new Date(iso.slice(0, 10) + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d
}

function fmt(d: Date, year = false): string {
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' })
}

export function Report() {
  const [rows, setRows] = useState<Row[] | null>(null)
  const [names, setNames] = useState<Map<number, string>>(new Map())
  const [typeOrder, setTypeOrder] = useState<string[]>([])
  const [error, setError] = useState('')
  const [count, setCount] = useState(8)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [client, setClient] = useState<number | ''>('')

  useEffect(() => {
    ;(async () => {
      const clients = must(await supabase.from('clients').select('id,name')) as { id: number; name: string }[]
      const types = must(await supabase.from('content_types').select('name,sort_order').order('sort_order')) as { name: string }[]
      setNames(new Map(clients.map((c) => [c.id, c.name])))
      setTypeOrder([...new Set(types.map((t) => merged(t.name)))])
      setRows(
        (await fetchAll<Row>(() => supabase.from('contents').select('client_id,content_type,delivery_date').order('id')))
          .filter((r) => r.delivery_date)
          .map((r) => ({ ...r, content_type: merged(r.content_type) })),
      )
    })().catch((e) => setError(e.message))
  }, [])

  const clientName = (id: number) => names.get(id) ?? `Client ${id}`

  // Clients that have delivered content, for the filter; the rows of the chosen one (or all).
  const clientOptions = useMemo(
    () => [...new Set((rows ?? []).map((r) => r.client_id))].map((id) => ({ id, name: clientName(id) })).sort((a, b) => a.name.localeCompare(b.name)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, names],
  )
  const shown = useMemo(() => (rows ?? []).filter((r) => client === '' || r.client_id === client), [rows, client])

  const weeks = useMemo(() => {
    const byWeek = new Map<string, Row[]>()
    for (const r of shown) {
      const key = monday(r.delivery_date!).toISOString().slice(0, 10)
      byWeek.set(key, [...(byWeek.get(key) ?? []), r])
    }
    return [...byWeek.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([key, rs]): Week => ({ start: new Date(key + 'T00:00:00Z'), rows: rs }))
  }, [shown])

  const inRange = useMemo(
    () =>
      shown.filter((r) => {
        const d = r.delivery_date!.slice(0, 10)
        return !(from && d < from) && !(to && d > to)
      }),
    [shown, from, to],
  )

  /** Excel of exactly the From / To table shown (same columns, Total row last). */
  function exportExcel() {
    const { types, sorted, all } = summarize(inRange, clientName, typeOrder)
    const out: Record<string, unknown>[] = sorted.map((l) => ({
      Client: l.name,
      ...Object.fromEntries(types.map((t) => [t, l.byType.get(t) ?? 0])),
      Total: l.total,
      Platform: 'Skill Assist',
    }))
    out.push({ Client: 'Total', ...Object.fromEntries(types.map((t) => [t, all.get(t) ?? 0])), Total: inRange.length, Platform: '' })
    downloadXlsx(`skill-assist-report-${client === '' ? '' : clientName(client).replace(/[^\w-]+/g, '_') + '-'}${from || 'start'}-to-${to || new Date().toISOString().slice(0, 10)}.xlsx`, [
      { name: 'Report', rows: out },
    ])
  }

  const rangeLabel =
    from || to
      ? `${from ? fmt(new Date(from + 'T00:00:00Z'), true) : 'Start'} – ${to ? fmt(new Date(to + 'T00:00:00Z'), true) : 'today'}`
      : 'From the start (all dates)'

  if (error) return <div className="page"><Message kind="error">{error}</Message></div>
  if (!rows) return <div className="page muted">Loading…</div>

  return (
    <div className="page stack">
      <header>
        <h1>Report</h1>
        <p className="muted">Hands-on content per client and type, by delivery date (weeks run Monday–Sunday).</p>
      </header>
      <section className="stack">
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <label>
            Client{' '}
            <select value={client} onChange={(e) => setClient(e.target.value ? Number(e.target.value) : '')}>
              <option value="">All clients</option>
              {clientOptions.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            From <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            To <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          {(from || to) && (
            <button onClick={() => { setFrom(''); setTo('') }}>From the start</button>
          )}
          <button onClick={exportExcel} disabled={!inRange.length}>
            Export to Excel
          </button>
        </div>
        <h3>
          {client !== '' && `${clientName(client)} · `}
          {rangeLabel} <span className="muted small">· {inRange.length} total</span>
        </h3>
        {inRange.length ? (
          <ClientTable rows={inRange} clientName={clientName} typeOrder={typeOrder} />
        ) : (
          <p className="muted">Nothing delivered in these dates.</p>
        )}
      </section>
      <h2>Week by week</h2>
      {weeks.slice(0, count).map((w) => {
        const end = new Date(w.start)
        end.setUTCDate(end.getUTCDate() + 6)
        return (
          <section key={w.start.toISOString()} className="stack">
            <h3>
              {fmt(w.start)} – {fmt(end, true)} <span className="muted small">· {w.rows.length} total</span>
            </h3>
            <ClientTable rows={w.rows} clientName={clientName} typeOrder={typeOrder} />
          </section>
        )
      })}
      {weeks.length > count && <button onClick={() => setCount((c) => c + 8)}>Show older weeks</button>}
    </div>
  )
}

/** Client | one column per type present | Total | Platform, biggest client first, with a Total row. */
/** Per-client counts by type: the types present (tracker order), clients biggest first, and the column totals. */
function summarize(rows: Row[], clientName: (id: number) => string, typeOrder: string[]) {
  const lines = new Map<string, Line>()
  const all = new Map<string, number>()
  for (const r of rows) {
    const name = clientName(r.client_id)
    const l = lines.get(name) ?? { name, total: 0, byType: new Map() }
    l.total++
    l.byType.set(r.content_type, (l.byType.get(r.content_type) ?? 0) + 1)
    lines.set(name, l)
    all.set(r.content_type, (all.get(r.content_type) ?? 0) + 1)
  }
  const rank = (t: string) => (typeOrder.indexOf(t) + 1 || 999)
  const types = [...all.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  const sorted = [...lines.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
  return { types, sorted, all }
}

function ClientTable({ rows, clientName, typeOrder }: { rows: Row[]; clientName: (id: number) => string; typeOrder: string[] }) {
  const { types, sorted, all } = summarize(rows, clientName, typeOrder)
  const num = { textAlign: 'right' as const }

  return (
    <div className="table-wrap" style={{ width: 'fit-content', maxWidth: '100%' }}>
      <table className="data">
        <thead>
          <tr>
            <th>Client</th>
            {types.map((t) => (
              <th key={t} style={num}>{t}</th>
            ))}
            <th style={num}>Total</th>
            <th>Platform</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((l) => (
            <tr key={l.name}>
              <td>{l.name}</td>
              {types.map((t) => (
                <td key={t} style={num} className={l.byType.get(t) ? '' : 'muted'}>
                  {l.byType.get(t) ?? '–'}
                </td>
              ))}
              <td style={num}><b>{l.total}</b></td>
              <td>Skill Assist</td>
            </tr>
          ))}
          {sorted.length > 1 && (
            <tr>
              <td><b>Total</b></td>
              {types.map((t) => (
                <td key={t} style={num}><b>{all.get(t)}</b></td>
              ))}
              <td style={num}><b>{rows.length}</b></td>
              <td />
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
