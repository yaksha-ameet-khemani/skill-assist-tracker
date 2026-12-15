import { must, supabase } from './supabase'

/**
 * History (2026-12-15): every change made in the portal is written to the `history` table (cloudflare/history_schema.sql)
 * and listed on the History page. Adds and bulk uploads can be undone there (removeItems).
 */

export type HistoryAction = 'add' | 'bulk' | 'edit' | 'delete'
/** An item as it was when the change was made, so the list stays readable after it is removed. */
export type HistoryItem = { id: number; name: string; client: string; track: string; type: string; day?: string | null }
export type HistoryChange = { field: string; from: string; to: string }
export type HistoryDetails = {
  items?: HistoryItem[]
  changes?: HistoryChange[]
  /** Items already undone from this entry, with the date. */
  removed?: { id: number; at: string }[]
}
export type HistoryRow = {
  id: number
  action: HistoryAction
  source: string | null
  summary: string | null
  content_ids: number[]
  topic_ids: number[]
  details: HistoryDetails
  created_at: string
  removed_at: string | null
}

/** Records a change. A failure here never stops the save itself: it is only reported in the console. */
export async function logHistory(entry: {
  action: HistoryAction
  source: string
  summary: string
  content_ids: number[]
  topic_ids?: number[]
  details: HistoryDetails
}) {
  try {
    must(await supabase.from('history').insert({ topic_ids: [], ...entry }).select('id'))
  } catch (e) {
    console.warn('History not saved:', (e as Error).message)
  }
}

/**
 * Undoes items of an add / bulk entry: deletes those still in the tracker (their topic links go with them), then the
 * topics this entry created that no other item uses. Marks them removed; the entry is "Removed" once all are.
 */
export async function removeItems(h: HistoryRow, ids: number[]): Promise<HistoryRow> {
  const at = new Date().toISOString()
  if (ids.length) must(await supabase.from('contents').delete().in('id', ids).select('id'))
  if (h.topic_ids.length) {
    const used: { toc_row_id: number }[] = must(
      await supabase.from('content_toc_links').select('toc_row_id').in('toc_row_id', h.topic_ids),
    )
    const unused = h.topic_ids.filter((t) => !used.some((u) => u.toc_row_id === t))
    if (unused.length) must(await supabase.from('toc_rows').delete().in('id', unused).select('id'))
  }
  const removed = [...(h.details.removed ?? []), ...ids.filter((id) => !isRemoved(h, id)).map((id) => ({ id, at }))]
  const details = { ...h.details, removed }
  const all = h.content_ids.every((id) => removed.some((r) => r.id === id))
  const removed_at = all ? at : null
  must(await supabase.from('history').update({ details, removed_at }).eq('id', h.id).select('id'))
  return { ...h, details, removed_at }
}

export function isRemoved(h: HistoryRow, id: number): boolean {
  return !!h.details.removed?.some((r) => r.id === id)
}
