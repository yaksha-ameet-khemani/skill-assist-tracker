import type { BulkTopic } from './bulkFormats'
import { fetchAll, must, supabase } from './supabase'

/**
 * Saving helpers shared by Bulk Upload and Client update (2026-12-30): link kinds and the client's hand-written topic
 * list ("(Added manually)"), where typed topics go with their sub-topics as a " · " list (one bullet each on the site).
 */

export const MANUAL = '(Added manually)'
export const SUB_HEADER = 'Sub-topics'
const low = (s: string) => s.trim().toLowerCase()

export type TopicFile = { id: number; columns: { letter: string; header: string }[] | string }
export type TopicRow = { id: number; topic: string | null; data: Record<string, unknown> }
/** Per client: its hand-written topic list and the topics already in it (loaded once per save). */
export type TopicLists = Map<number, { file: TopicFile; topics: TopicRow[]; lastRow: number }>

export function linkKind(url: string): string {
  if (url.includes('/drive/folders/')) return 'folder'
  if (url.includes('docs.google.com/document')) return 'doc'
  if (url.includes('docs.google.com/spreadsheets')) return 'sheet'
  return 'file'
}

/**
 * Topic row ids for an item's topics in the client's "(Added manually)" list: an existing topic with the same name and
 * sub-topics is reused, otherwise a new row is added. The list (and its Sub-topics column) is created when missing.
 */
export async function topicRows(
  client: { id: number; name: string },
  topics: BulkTopic[],
  lists: TopicLists,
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
