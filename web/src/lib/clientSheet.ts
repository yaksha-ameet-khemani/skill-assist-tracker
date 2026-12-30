import * as XLSX from 'xlsx'
import { splitSubs, type BulkTopic } from './bulkFormats'
import { sheetToGrid } from './excel'
import { SUBTOPIC_KEY } from './similar'
import { fetchAll, must, supabase, type ContentRow, type ContentType, type LinkedTopic } from './supabase'

/**
 * Client sheet (2026-12-30): "Download client data" writes every item of one client to Excel (same layout as the
 * Sony DE upload: one row per item, its extra topics on rows below it), with a hidden ID and "Last changed" column.
 * Someone fixes rows in Excel and uploads it with Bulk Upload → "Client update": this file reads it back and lists
 * every difference from what the tracker has now, for approval one by one (ClientUpdate.tsx).
 */

/** Plain item fields, in sheet order: [key, Excel header]. Extra fields live in contents.extra under the same key. */
export const FIELDS = [
  ['track', 'Track'],
  ['type', 'Type'],
  ['day', 'Day'],
  ['date', 'Date'],
  ['name', 'Content name'],
  ['doc', 'Doc link'],
  ['solution', 'Solution link'],
  ['week', 'Week'],
  ['notes', 'Notes'],
  ['course', 'Course'],
  ['proficiency', 'Proficiency'],
  ['assessment', 'Assessment'],
  ['project', 'Project'],
  ['participant', 'Participant'],
] as const
export type FieldKey = (typeof FIELDS)[number][0]
export const EXTRA_KEYS = ['week', 'course', 'proficiency', 'assessment', 'project', 'participant'] as const
const HEADERS = [
  'ID',
  'Client',
  'Track',
  'CSM',
  ...FIELDS.slice(1).map(([, h]) => h),
  'Topics',
  'Sub - Topics',
  'Last changed',
]

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v))
export const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()

/** A topic as the sheet shows it: name + sub-topics (the sub-topic column of a TOC row, or a typed " · " list). */
export function sheetTopic(t: { topic: string | null; data: Record<string, unknown> }): BulkTopic {
  const sub = Object.entries(t.data ?? {}).find(([k]) => SUBTOPIC_KEY.test(k))?.[1]
  return { topic: (t.topic ?? '').trim(), subs: splitSubs(str(sub).replace(/\s+·\s+/g, '; ')) }
}
export const topicKey = (t: BulkTopic) => `${norm(t.topic)}|${t.subs.map(norm).join(';')}`

/** One tracker item as the sheet holds it. */
export type Current = {
  id: number
  row: ContentRow
  values: Record<FieldKey, string>
  csm: string
  topics: (BulkTopic & { id: number })[]
  updated_at: string
}

export async function loadClient(clientId: number): Promise<Current[]> {
  const rows = await fetchAll<ContentRow>(() =>
    supabase
      .from('v_contents')
      .select('*')
      .eq('client_id', clientId)
      .order('track_name')
      .order('type_order')
      .order('id'),
  )
  const stamps = await fetchAll<{ id: number; updated_at: string }>(() =>
    supabase.from('contents').select('id,updated_at').eq('client_id', clientId).order('id'),
  )
  const stamp = new Map(stamps.map((s) => [s.id, s.updated_at]))
  return rows.map((r) => {
    const x = r.extra ?? {}
    const links = (x.links && typeof x.links === 'object' ? x.links : {}) as Record<string, unknown>
    const values = {
      track: r.track_name ?? '',
      type: r.content_type,
      day: r.sequence_label ?? '',
      date: r.delivery_date ?? '',
      name: r.name,
      doc: str(links.doc),
      solution: str(links.solution),
      notes: r.notes ?? '',
      ...Object.fromEntries(EXTRA_KEYS.map((k) => [k, str(x[k])])),
    } as Record<FieldKey, string>
    return {
      id: r.id,
      row: r,
      values,
      csm: r.csm ?? '',
      topics: r.topics.map((t: LinkedTopic) => ({ ...sheetTopic(t), id: t.toc_row_id })),
      updated_at: stamp.get(r.id) ?? '',
    }
  })
}

/** One client's items as an Excel workbook (sheet "Items" + a short "Read me"). */
export async function clientWorkbook(client: { id: number; name: string }): Promise<XLSX.WorkBook> {
  const items = await loadClient(client.id)
  const aoa: string[][] = [HEADERS]
  for (const it of items) {
    const topics = it.topics.length ? it.topics : [{ topic: '', subs: [] }]
    topics.forEach((t, i) => {
      const blank = new Array(HEADERS.length - 3).fill('')
      const main = [String(it.id), client.name, it.values.track, it.csm, ...FIELDS.slice(1).map(([k]) => it.values[k])]
      aoa.push([
        ...(i === 0 ? main : blank.slice(0, main.length)),
        t.topic,
        t.subs.join('; '),
        i === 0 ? it.updated_at : '',
      ])
    })
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  ws['!cols'] = HEADERS.map((h) =>
    h === 'ID' || h === 'Last changed'
      ? { hidden: true }
      : { wch: h === 'Content name' || h === 'Topics' ? 40 : h === 'Sub - Topics' ? 60 : h.includes('link') ? 30 : 16 },
  )
  ws['!autofilter'] = {
    ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: aoa.length - 1, c: HEADERS.length - 1 } }),
  }
  const help = XLSX.utils.aoa_to_sheet([
    [`${client.name}: ${items.length} items, downloaded ${new Date().toLocaleString('en-GB')}`],
    [''],
    ['How to use'],
    ['1. Change any cell on the "Items" sheet: links, day, date, topics, sub-topics, notes...'],
    [
      "2. An item's extra topics are on the rows right below it (only Topics / Sub - Topics filled). Add or delete such rows to add or remove topics.",
    ],
    ['3. Sub-topics are separated by ";".'],
    ['4. A new item: add a row with Track, Type, Content name and its topics.'],
    ["5. Deleting an item's row does NOT delete the item."],
    ['6. Do not sort the sheet or change the hidden ID / Last changed columns: they tie each row to its item.'],
    ['7. Upload it with Bulk Upload → format "Client update", choose this client, then approve the changes.'],
  ])
  help['!cols'] = [{ wch: 110 }]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Items')
  XLSX.utils.book_append_sheet(wb, help, 'Read me')
  return wb
}

/** Downloads one client's items as Excel. */
export async function downloadClient(client: { id: number; name: string }) {
  XLSX.writeFile(
    await clientWorkbook(client),
    `${client.name} - all items - ${new Date().toISOString().slice(0, 10)}.xlsx`,
  )
}

/** One item read from an uploaded client sheet (id null = a new item). */
export type SheetItem = {
  row: number
  id: number | null
  stamp: string
  client: string
  csm: string
  values: Record<FieldKey, string>
  topics: BulkTopic[]
  problems: string[]
}

export async function readClientSheet(file: File): Promise<{ items: SheetItem[]; warnings: string[] }> {
  const wb = XLSX.read(await file.arrayBuffer(), { cellNF: true })
  const name = wb.SheetNames.includes('Items') ? 'Items' : wb.SheetNames[0]
  const grid = sheetToGrid(wb, name, false)
  const h = grid.rows.findIndex((r) => r.some((c) => norm(c) === 'content name') && r.some((c) => norm(c) === 'id'))
  if (h < 0)
    return {
      items: [],
      warnings: ['This is not a downloaded client sheet: no header row with "ID" and "Content name".'],
    }
  const header = grid.rows[h].map(norm)
  const col = (title: string) => header.indexOf(norm(title))
  const get = (r: string[], title: string) => {
    const c = col(title)
    return c >= 0 ? (r[c] ?? '').trim() : ''
  }
  const warnings: string[] = []
  const items: SheetItem[] = []
  for (let i = h + 1; i < grid.rows.length; i++) {
    const r = grid.rows[i]
    const idText = get(r, 'ID')
    const topic = get(r, 'Topics')
    const subs = splitSubs(get(r, 'Sub - Topics'))
    if (idText || get(r, 'Content name')) {
      const values = Object.fromEntries(FIELDS.map(([k, hd]) => [k, get(r, hd)])) as Record<FieldKey, string>
      const dc = col('Date')
      if (dc >= 0) values.date = grid.dates.get(`${i},${dc}`) ?? toIso(values.date) ?? values.date
      const it: SheetItem = {
        row: i + 1,
        id: null,
        stamp: get(r, 'Last changed'),
        client: get(r, 'Client'),
        csm: get(r, 'CSM'),
        values,
        topics: [],
        problems: [],
      }
      if (idText) {
        if (/^\d+$/.test(idText)) it.id = Number(idText)
        else it.problems.push(`ID "${idText}" was changed`)
      }
      if (!values.name) it.problems.push('Content name is empty')
      if (!values.track) it.problems.push('Track is empty')
      if (!values.type) it.problems.push('Type is empty')
      if (values.date && !/^\d{4}-\d{2}-\d{2}$/.test(values.date))
        it.problems.push(`Date "${values.date}" is not a date`)
      for (const u of [values.doc, values.solution])
        if (u && !/^https?:\/\//i.test(u)) it.problems.push(`Link must start with https://: ${u}`)
      items.push(it)
    } else if (!topic) {
      if (subs.length) warnings.push(`Row ${i + 1}: sub-topics without a topic name were skipped.`)
      continue
    } else if (!items.length) {
      warnings.push(`Row ${i + 1}: topic "${topic}" comes before any item and was skipped.`)
      continue
    }
    if (topic) {
      const last = items[items.length - 1]
      // Each row is its own topic: an item may have the same topic name twice (e.g. "Knowledge Check" of two days).
      last.topics.push({ topic, subs })
    }
  }
  return { items, warnings }
}

function toIso(s: string): string | null {
  let m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
  return null
}

/** A field that differs between the sheet and the tracker. */
export type FieldChange = { key: FieldKey | 'topics'; label: string; from: string; to: string }
export type ItemDiff = {
  item: SheetItem
  current: Current
  changes: FieldChange[]
  /** Changed on the site after the sheet was downloaded: its changes start unticked. */
  changedSince: boolean
  /** Topics as the sheet wants them, when they differ. */
  topics: BulkTopic[] | null
}
export type CsmChange = { trackId: number; track: string; from: string; to: string }
export type ClientDiff = {
  updates: ItemDiff[]
  added: (SheetItem & { typeName: string })[]
  csm: CsmChange[]
  errors: { row: number; text: string }[]
  unchanged: number
}

export const topicsText = (ts: BulkTopic[]) =>
  ts.map((t) => (t.subs.length ? `${t.topic}: ${t.subs.join('; ')}` : t.topic)).join('\n')

/** Compares a read sheet with the client's items now. */
export function diffClient(
  sheet: SheetItem[],
  current: Current[],
  types: ContentType[],
  client: string,
  tracks: { id: number; name: string; csm: string | null }[],
): ClientDiff {
  const byId = new Map(current.map((c) => [c.id, c]))
  const out: ClientDiff = { updates: [], added: [], csm: [], errors: [], unchanged: 0 }
  const seenIds = new Map<number, number>()
  for (const it of sheet) if (it.id != null) seenIds.set(it.id, (seenIds.get(it.id) ?? 0) + 1)
  // CSM is kept per track: collect what the sheet says for each track.
  const csmBy = new Map<string, Set<string>>()

  for (const it of sheet) {
    const problems = [...it.problems]
    const typeName = types.find((t) => norm(t.name) === norm(it.values.type))?.name
    if (it.values.type && !typeName) problems.push(`Unknown type "${it.values.type}"`)
    if (it.client && norm(it.client) !== norm(client)) problems.push(`Client is "${it.client}", not ${client}`)
    if (it.id != null && !byId.has(it.id))
      problems.push(`ID ${it.id} is not one of ${client}'s items (deleted, or another client's sheet)`)
    if (it.id != null && (seenIds.get(it.id) ?? 0) > 1) problems.push(`ID ${it.id} is on more than one row`)
    if (problems.length) {
      out.errors.push({ row: it.row, text: problems.join('; ') })
      continue
    }
    if (it.csm || it.id != null) {
      const k = norm(it.values.track)
      if (!csmBy.has(k)) csmBy.set(k, new Set())
      csmBy.get(k)!.add(it.csm)
    }
    if (it.id == null) {
      out.added.push({ ...it, typeName: typeName! })
      continue
    }
    const cur = byId.get(it.id)!
    const want = { ...it.values, type: typeName! }
    const changes: FieldChange[] = []
    for (const [k, label] of FIELDS) {
      const a = cur.values[k]
      const b = want[k]
      const same =
        k === 'track' || k === 'type'
          ? norm(a) === norm(b)
          : a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()
      if (!same) changes.push({ key: k, label, from: a, to: b })
    }
    // Order does not count: the site lists an item's topics in its own order.
    const curKeys = cur.topics.map(topicKey).sort().join('\n')
    const newKeys = it.topics.map(topicKey).sort().join('\n')
    const topicsChanged = curKeys !== newKeys
    if (topicsChanged) {
      // Only the topics that differ: removed / changed ones under "Now", added / changed ones from the sheet.
      const left = [...it.topics]
      const gone: BulkTopic[] = []
      for (const t of cur.topics) {
        const at = left.findIndex((x) => topicKey(x) === topicKey(t))
        if (at >= 0) left.splice(at, 1)
        else gone.push(t)
      }
      const same = it.topics.length - left.length
      const note = same ? `\n(${same} other topic${same === 1 ? '' : 's'} unchanged)` : ''
      changes.push({
        key: 'topics',
        label: 'Topics',
        from: (gone.length ? topicsText(gone) : '—') + note,
        to: (left.length ? topicsText(left) : '(removed)') + note,
      })
    }
    if (!changes.length) {
      out.unchanged++
      continue
    }
    out.updates.push({
      item: it,
      current: cur,
      changes,
      changedSince: !!it.stamp && !!cur.updated_at && it.stamp !== cur.updated_at,
      topics: topicsChanged ? it.topics : null,
    })
  }

  for (const [k, set] of csmBy) {
    const t = tracks.find((x) => norm(x.name) === k)
    if (!t) continue // a new track: its CSM is set when it is made
    const vals = [...set]
    if (vals.length > 1) {
      out.errors.push({
        row: 0,
        text: `Track "${t.name}" has different CSMs on its rows (${vals.map((v) => v || '(empty)').join(', ')}): CSM not changed`,
      })
      continue
    }
    if ((t.csm ?? '') !== vals[0]) out.csm.push({ trackId: t.id, track: t.name, from: t.csm ?? '', to: vals[0] })
  }
  return out
}

/** Re-reads the tracks of a client (for CSM). */
export async function loadTracks(clientId: number) {
  return must(await supabase.from('tracks').select('id,name,csm').eq('client_id', clientId).order('name')) as {
    id: number
    name: string
    csm: string | null
  }[]
}
