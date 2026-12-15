import * as XLSX from 'xlsx'
import { sheetToGrid, type Grid } from './excel'

/**
 * Bulk Upload (2026-12-15): Excel formats the home page's "Bulk Upload" button can read. Each client may send its own
 * layout, so every format has a name and its own reader; add a new entry to FORMATS for a new layout.
 */

/** One topic of an item: its sub-topics are one bullet each on the portal. */
export type BulkTopic = { topic: string; subs: string[] }

/** One content item read from the sheet. `row` = its Excel row number (for messages). */
export type BulkItem = {
  row: number
  client: string
  track: string
  csm: string
  type: string
  day: string
  date: string | null
  name: string
  doc: string
  solution: string
  week: string
  notes: string
  topics: BulkTopic[]
  /** Problems that stop this item from being saved. */
  problems: string[]
}

export type BulkFormat = {
  name: string
  description: string
  read: (grid: Grid) => { items: BulkItem[]; warnings: string[] }
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/** Column index of the first header matching one of the names (spaces, dashes and case ignored). */
function findCol(header: string[], ...names: string[]): number {
  const want = names.map(norm)
  return header.findIndex((h) => want.includes(norm(h)))
}

/** "a; b; c" → ["a", "b", "c"] (one sub-topic per line in the cell works too). */
export function splitSubs(text: string): string[] {
  return text
    .split(/;|\n/)
    .map((s) => s.trim().replace(/\.$/, ''))
    .filter(Boolean)
}

/**
 * "Sony DE" (Sony De-WebTracker): header row with #, Client, Track, CSM, Type, Day, Date, Content name, Doc link,
 * Solution link, Has week, Notes, Topics, Sub - Topics. An item's first row has its details and first topic; each
 * further topic sits on its own row below with only Topics / Sub - Topics filled in.
 */
const sonyDE: BulkFormat = {
  name: 'Sony DE',
  description:
    '#, Client, Track, CSM, Type, Day, Date, Content name, Doc link, Solution link, Has week, Notes, Topics, Sub - Topics',
  read(grid) {
    const warnings: string[] = []
    const items: BulkItem[] = []
    const h = grid.rows.findIndex((r) => r.some((c) => norm(c) === 'contentname'))
    if (h < 0) return { items, warnings: ['No header row with a "Content name" column was found.'] }
    const header = grid.rows[h]
    const col = {
      client: findCol(header, 'Client'),
      track: findCol(header, 'Track'),
      csm: findCol(header, 'CSM'),
      type: findCol(header, 'Type'),
      day: findCol(header, 'Day'),
      date: findCol(header, 'Date'),
      name: findCol(header, 'Content name'),
      doc: findCol(header, 'Doc link'),
      solution: findCol(header, 'Solution link'),
      week: findCol(header, 'Has week', 'Week'),
      notes: findCol(header, 'Notes'),
      topic: findCol(header, 'Topics', 'Topic'),
      subs: findCol(header, 'Sub - Topics', 'Sub-Topics', 'Sub Topics', 'Subtopics'),
    }
    for (const k of ['client', 'track', 'type', 'name', 'topic', 'subs'] as const)
      if (col[k] < 0) warnings.push(`Column "${k === 'subs' ? 'Sub - Topics' : k}" not found.`)
    if (col.name < 0) return { items, warnings }

    const get = (r: string[], c: number) => (c >= 0 ? (r[c] ?? '').trim() : '')
    for (let i = h + 1; i < grid.rows.length; i++) {
      const r = grid.rows[i]
      const topic = get(r, col.topic)
      const subs = splitSubs(get(r, col.subs))
      const name = get(r, col.name)
      if (name) {
        const it: BulkItem = {
          row: i + 1,
          client: get(r, col.client),
          track: get(r, col.track),
          csm: get(r, col.csm),
          type: get(r, col.type),
          day: get(r, col.day),
          date: col.date >= 0 ? (grid.dates.get(`${i},${col.date}`) ?? parseText(get(r, col.date))) : null,
          name,
          doc: get(r, col.doc),
          solution: get(r, col.solution),
          week: get(r, col.week),
          notes: get(r, col.notes),
          topics: [],
          problems: [],
        }
        if (!it.client) it.problems.push('Client is empty')
        if (!it.track) it.problems.push('Track is empty')
        if (!it.type) it.problems.push('Type is empty')
        if (col.date >= 0 && get(r, col.date) && !it.date) it.problems.push(`Date "${get(r, col.date)}" is not a date`)
        for (const u of [it.doc, it.solution])
          if (u && !/^https?:\/\//i.test(u)) it.problems.push(`Link must start with https://: ${u}`)
        items.push(it)
      } else if (!topic && subs.length) {
        warnings.push(`Row ${i + 1}: sub-topics without a topic name were skipped.`)
        continue
      } else if (!topic) continue
      else if (!items.length) {
        warnings.push(`Row ${i + 1}: topic "${topic}" comes before any content name and was skipped.`)
        continue
      }
      if (topic) {
        const last = items[items.length - 1]
        const same = last.topics.find((t) => norm(t.topic) === norm(topic))
        if (same) same.subs.push(...subs.filter((s) => !same.subs.includes(s)))
        else last.topics.push({ topic, subs })
      }
    }
    for (const it of items) if (!it.topics.length) it.problems.push('No topics')
    return { items, warnings }
  },
}

/** Text dates: DD-MM-YYYY / DD/MM/YYYY / DD.MM.YYYY or YYYY-MM-DD. */
function parseText(s: string): string | null {
  let m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/)
  if (m) return iso(+m[3], +m[2], +m[1])
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (m) return iso(+m[1], +m[2], +m[3])
  return null
}
function iso(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

export const FORMATS: BulkFormat[] = [sonyDE]

/** Reads a file with a format: the first sheet that has items (or the named sheet). */
export async function readBulkFile(file: File, format: BulkFormat, sheet?: string) {
  // cellNF keeps each cell's number format, so real Excel dates are recognised as dates.
  const wb = XLSX.read(await file.arrayBuffer(), { cellNF: true })
  const names = sheet ? [sheet] : wb.SheetNames
  let first: ReturnType<BulkFormat['read']> & { sheet: string } = {
    items: [],
    warnings: [],
    sheet: wb.SheetNames[0] ?? '',
  }
  for (const s of names) {
    const res = format.read(sheetToGrid(wb, s, false))
    if (res.items.length) return { ...res, sheet: s, sheets: wb.SheetNames }
    if (s === names[0]) first = { ...res, sheet: s }
  }
  return { ...first, sheets: wb.SheetNames }
}
