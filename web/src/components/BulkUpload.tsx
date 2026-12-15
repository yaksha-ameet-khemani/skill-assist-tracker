import { useEffect, useState } from 'react'
import { Message } from './common'
import { FORMATS, readBulkFile, type BulkItem, type BulkTopic } from '../lib/bulkFormats'
import { logHistory, type HistoryItem } from '../lib/history'
import { fetchAll, findOrCreateClient, findOrCreateTrack, must, supabase, type ContentType } from '../lib/supabase'

/**
 * "Bulk Upload" popup on the home page (2026-12-15): pick a format (one per client layout, lib/bulkFormats.ts) and an
 * Excel file, check the preview, then save. Each item is added like "+ Add content" does: client / track created when
 * new, CSM stored on the track, Doc / Solution links, and its topics typed into the client's hand-written topic list
 * ("(Added manually)") with the sub-topics as a " · " list, so the home page shows one bullet per sub-topic. A topic
 * already in that list with the same sub-topics is reused (one topic, linked to every item that covers it).
 */

const MANUAL = '(Added manually)'
const SUB_HEADER = 'Sub-topics'
const low = (s: string) => s.trim().toLowerCase()
const key = (client: string, track: string, type: string, day: string, name: string) =>
  [client, track, type, day, name].map(low).join('|')

type Status = { kind: 'new' | 'exists' | 'error' | 'saved' | 'failed'; text: string }
type Row = BulkItem & { typeName: string; status: Status }
type TopicFile = { id: number; columns: { letter: string; header: string }[] | string }
type TopicRow = { id: number; topic: string | null; data: Record<string, unknown> }

function linkKind(url: string): string {
  if (url.includes('/drive/folders/')) return 'folder'
  if (url.includes('docs.google.com/document')) return 'doc'
  if (url.includes('docs.google.com/spreadsheets')) return 'sheet'
  return 'file'
}

export function BulkUpload({ onClose, onSaved }: { onClose: () => void; onSaved: (ids: number[]) => void }) {
  const [formatName, setFormatName] = useState(FORMATS[0].name)
  const format = FORMATS.find((f) => f.name === formatName) ?? FORMATS[0]
  const [file, setFile] = useState<File | null>(null)
  const [sheets, setSheets] = useState<string[]>([])
  const [sheet, setSheet] = useState('')
  const [rows, setRows] = useState<Row[] | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [types, setTypes] = useState<ContentType[]>([])
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)

  useEffect(() => {
    supabase
      .from('content_types')
      .select('name,sort_order')
      .order('sort_order')
      .then((r) => setTypes(must(r)))
      .catch((e: Error) => setError(e.message))
  }, [])

  /** Reads the file and marks each item new / already in the tracker / not savable. */
  const load = async (f: File, s?: string) => {
    setError('')
    setDone(false)
    setRows(null)
    setBusy(true)
    try {
      const res = await readBulkFile(f, format, s)
      setSheets(res.sheets)
      setSheet(res.sheet)
      setWarnings(res.warnings)
      const clients = [...new Set(res.items.map((i) => i.client).filter(Boolean))]
      // What the tracker already has for these clients, to skip items uploaded before.
      const existing = new Set<string>()
      for (const c of clients) {
        const have = await fetchAll<{
          client_name: string
          track_name: string | null
          content_type: string
          sequence_label: string | null
          name: string
        }>(() =>
          supabase
            .from('v_contents')
            .select('client_name,track_name,content_type,sequence_label,name')
            .ilike('client_name', c),
        )
        for (const h of have)
          existing.add(key(h.client_name, h.track_name ?? '', h.content_type, h.sequence_label ?? '', h.name))
      }
      const seen = new Set<string>()
      setRows(
        res.items.map((it) => {
          const typeName = types.find((t) => low(t.name) === low(it.type))?.name ?? ''
          const problems = [...it.problems]
          if (it.type && !typeName)
            problems.push(`Unknown type "${it.type}" (use one of: ${types.map((t) => t.name).join(', ')})`)
          const k = key(it.client, it.track, typeName, it.day, it.name)
          let status: Status
          if (problems.length) status = { kind: 'error', text: problems.join('; ') }
          else if (existing.has(k)) status = { kind: 'exists', text: 'Already in the tracker: skipped' }
          else if (seen.has(k)) status = { kind: 'exists', text: 'Same item twice in the file: skipped' }
          else status = { kind: 'new', text: 'New' }
          seen.add(k)
          return { ...it, typeName, status }
        }),
      )
    } catch (e) {
      setError(`Could not read the file: ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  const toSave = (rows ?? []).filter((r) => r.status.kind === 'new')

  const save = async () => {
    if (!rows) return
    setBusy(true)
    setError('')
    const ids: number[] = []
    const next = [...rows]
    // Per client: its hand-written topic list and the topics already in it.
    const lists = new Map<number, { file: TopicFile; topics: TopicRow[]; lastRow: number }>()
    // For the History entry: the items saved and the topics this upload created.
    const saved: HistoryItem[] = []
    const createdTopics: number[] = []
    for (let i = 0; i < next.length; i++) {
      const it = next[i]
      if (it.status.kind !== 'new') continue
      setProgress(`Saving ${ids.length + 1} of ${toSave.length}: ${it.name}`)
      try {
        const client = await findOrCreateClient(it.client)
        const track = await findOrCreateTrack(client.id, it.track)
        if (it.csm) must(await supabase.from('tracks').update({ csm: it.csm }).eq('id', track.id).select('id'))
        const today = new Date().toISOString().slice(0, 10)
        const extra: Record<string, unknown> = { source: { bulk: format.name, file: file?.name, date: today } }
        if (it.week) extra.week = it.week
        if (it.doc || it.solution)
          extra.links = {
            ...(it.doc && { doc: it.doc, doc_kind: linkKind(it.doc) }),
            ...(it.solution && { solution: it.solution }),
            manual: true,
            source: { manual: true, date: today },
          }
        const id: number = must(
          await supabase
            .from('contents')
            .insert({
              client_id: client.id,
              track_id: track.id,
              content_type: it.typeName,
              sequence_label: it.day || null,
              name: it.name,
              delivery_date: it.date,
              notes: it.notes || null,
              extra,
            })
            .select('id')
            .single(),
        ).id
        const topicIds = await topicRows(client, it.topics, lists, createdTopics)
        if (topicIds.length)
          must(
            await supabase
              .from('content_toc_links')
              .insert(topicIds.map((toc_row_id) => ({ content_id: id, toc_row_id })))
              .select('content_id'),
          )
        ids.push(id)
        saved.push({ id, name: it.name, client: client.name, track: track.name, type: it.typeName, day: it.day || null })
        next[i] = {
          ...it,
          status: { kind: 'saved', text: `Saved with ${topicIds.length} topic${topicIds.length === 1 ? '' : 's'}` },
        }
      } catch (e) {
        const m = (e as Error).message
        next[i] = {
          ...it,
          status: { kind: 'failed', text: m.includes('contents_identity') ? 'Already in the tracker' : m },
        }
        if (/passcode/i.test(m)) {
          setError(m)
          break
        }
      }
      setRows([...next])
    }
    setRows([...next])
    setProgress('')
    setBusy(false)
    setDone(true)
    if (ids.length) {
      await logHistory({
        action: 'bulk',
        source: `Bulk Upload · ${format.name} · ${file?.name ?? ''}`,
        summary: `${ids.length} item${ids.length === 1 ? '' : 's'} added (${[...new Set(saved.map((x) => x.client))].join(', ')})`,
        content_ids: ids,
        topic_ids: createdTopics,
        details: { items: saved },
      })
      onSaved(ids)
    }
  }

  return (
    <div className="overlay" onClick={busy ? undefined : onClose}>
      <div className="panel card stack bulk-panel" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <header className="form-row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>Bulk Upload</h2>
          <button className="small" onClick={onClose} disabled={busy}>
            Close
          </button>
        </header>

        <div className="form-row">
          <label className="week-field">
            Format
            <select
              value={formatName}
              onChange={(e) => {
                setFormatName(e.target.value)
                setRows(null)
                setFile(null)
              }}
              disabled={busy}
            >
              {FORMATS.map((f) => (
                <option key={f.name}>{f.name}</option>
              ))}
            </select>
          </label>
          <label className="week-field grow">
            Excel file
            <input
              type="file"
              accept=".xlsx,.xls,.csv"
              disabled={busy || !types.length}
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null
                setFile(f)
                if (f) load(f)
              }}
            />
          </label>
          {sheets.length > 1 && (
            <label className="week-field">
              Sheet
              <select value={sheet} disabled={busy} onChange={(e) => file && load(file, e.target.value)}>
                {sheets.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
          )}
        </div>
        <p className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
          Columns: {format.description}
        </p>

        <Message kind="error">{error}</Message>
        {warnings.map((w) => (
          <Message key={w} kind="error">
            {w}
          </Message>
        ))}
        {busy && !rows && <p className="muted">Reading…</p>}
        {rows && rows.length === 0 && <p className="muted">No items found in this sheet.</p>}

        {rows && rows.length > 0 && (
          <>
            <p>
              <strong>{rows.length}</strong> items in the file · <strong>{toSave.length}</strong> to add
              {rows.length - toSave.length > 0 && !done && <> · {rows.length - toSave.length} skipped (see Status)</>}
            </p>
            <div className="table-wrap">
              <table className="bulk-table">
                <thead>
                  <tr>
                    <th>Row</th>
                    <th>Client / Track</th>
                    <th>Type · Day</th>
                    <th>Content</th>
                    <th>Date</th>
                    <th>Topics and sub-topics</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.row}>
                      <td>{r.row}</td>
                      <td>
                        {r.client}
                        <div className="muted">{r.track}</div>
                        {r.csm && <div className="muted">CSM: {r.csm}</div>}
                      </td>
                      <td>
                        {r.typeName || r.type}
                        <div className="muted">{r.day}</div>
                      </td>
                      <td>
                        {r.name}
                        <div className="muted">
                          {r.doc && 'Doc link'}
                          {r.doc && r.solution && ' · '}
                          {r.solution && 'Solution link'}
                        </div>
                      </td>
                      <td>{r.date ?? '—'}</td>
                      <td>
                        {r.topics.map((t) => (
                          <div key={t.topic} className="bulk-topic">
                            <strong>{t.topic}</strong>
                            {t.subs.length > 0 && (
                              <ul className="merged-topics">
                                {t.subs.map((s) => (
                                  <li key={s}>{s}</li>
                                ))}
                              </ul>
                            )}
                          </div>
                        ))}
                      </td>
                      <td className={`bulk-status ${r.status.kind}`}>{r.status.text}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        <footer className="form-row" style={{ justifyContent: 'flex-end' }}>
          {progress && <span className="muted grow">{progress}</span>}
          {done ? (
            <button className="primary" onClick={onClose}>
              Done
            </button>
          ) : (
            <button className="primary" disabled={busy || !toSave.length} onClick={save}>
              {toSave.length ? `Save ${toSave.length} item${toSave.length === 1 ? '' : 's'}` : 'Save'}
            </button>
          )}
        </footer>
      </div>
    </div>
  )
}

/**
 * Topic row ids for an item's topics in the client's "(Added manually)" list: an existing topic with the same name and
 * sub-topics is reused, otherwise a new row is added. The list (and its Sub-topics column) is created when missing.
 */
async function topicRows(
  client: { id: number; name: string },
  topics: BulkTopic[],
  lists: Map<number, { file: TopicFile; topics: TopicRow[]; lastRow: number }>,
  /** Ids of topics made here are added to this list (History undoes them with the upload). */
  created: number[],
): Promise<number[]> {
  if (!topics.length) return []
  let list = lists.get(client.id)
  if (!list) {
    const files: TopicFile[] = must(
      await supabase
        .from('toc_files')
        .select('id,columns')
        .eq('client_id', client.id)
        .eq('file_name', MANUAL)
        .order('id'),
    )
    const file: TopicFile =
      files[0] ??
      must(
        await supabase
          .from('toc_files')
          .insert({
            client_id: client.id,
            file_name: MANUAL,
            sheet_name: `${client.name} topics`,
            header_row: 1,
            columns: [
              { letter: 'A', header: 'Module' },
              { letter: 'B', header: 'Topic' },
              { letter: 'C', header: SUB_HEADER },
            ],
            topic_column: 'B',
            notes: 'Topics typed in the portal (no TOC file).',
          })
          .select('id,columns')
          .single(),
      )
    // Older lists only had a Topic column.
    const cols = typeof file.columns === 'string' ? JSON.parse(file.columns) : file.columns
    if (!cols.some((c: { header: string }) => c.header === SUB_HEADER))
      must(
        await supabase
          .from('toc_files')
          .update({ columns: [...cols, { letter: String.fromCharCode(65 + cols.length), header: SUB_HEADER }] })
          .eq('id', file.id)
          .select('id'),
      )
    const have: (TopicRow & { row_number: number })[] = await fetchAll(() =>
      supabase.from('toc_rows').select('id,topic,data,row_number').eq('toc_file_id', file.id).order('row_number'),
    )
    list = { file, topics: have, lastRow: have.reduce((m, r) => Math.max(m, r.row_number), 1) }
    lists.set(client.id, list)
  }

  const ids: number[] = []
  for (const t of topics) {
    const sub = t.subs.join(' · ')
    const found = list.topics.find(
      (r) =>
        low(r.topic ?? '') === low(t.topic) && low(String(r.data?.[SUB_HEADER] ?? '')) === low(sub) && !r.data?.Module,
    )
    if (found) {
      if (!ids.includes(found.id)) ids.push(found.id)
      continue
    }
    const data = { Topic: t.topic, ...(sub && { [SUB_HEADER]: sub }) }
    const made: TopicRow = must(
      await supabase
        .from('toc_rows')
        .insert({ toc_file_id: list.file.id, row_number: ++list.lastRow, topic: t.topic, data })
        .select('id,topic,data')
        .single(),
    )
    list.topics.push(made)
    created.push(made.id)
    ids.push(made.id)
  }
  return ids
}
