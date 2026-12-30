import type { BulkTopic } from './bulkFormats'
import { linkKind, topicRows, type TopicLists } from './bulkSave'
import { EXTRA_KEYS, sheetTopic, topicKey, type ClientDiff, type FieldKey } from './clientSheet'
import { logHistory, type HistoryChange, type HistoryItem, type UndoContent } from './history'
import { fetchAll, findOrCreateTrack, must, supabase } from './supabase'

/**
 * Saves the approved part of a Client update (2026-12-30) and writes one History entry that can undo it: the items'
 * values and topic links from before, the tracks' CSMs from before, the items it added and the topics it made.
 */

export type Approved = {
  /** Item id → the approved fields ('topics' for its topic list). */
  updates: Map<number, Set<FieldKey | 'topics'>>
  /** Sheet rows of new items to add. */
  added: Set<number>
  /** Track ids whose CSM change is approved. */
  csm: Set<number>
}
export type ApplyResult = { done: string[]; failed: string[] }

export async function applyClientUpdate(
  client: { id: number; name: string },
  diff: ClientDiff,
  ok: Approved,
  fileName: string,
  progress: (text: string) => void,
): Promise<ApplyResult> {
  const res: ApplyResult = { done: [], failed: [] }
  const lists: TopicLists = new Map()
  const created: number[] = []
  const undo: UndoContent[] = []
  const undoTracks: { id: number; csm: string | null }[] = []
  const items: HistoryItem[] = []
  const changes: HistoryChange[] = []
  const addedIds: number[] = []
  const today = new Date().toISOString().slice(0, 10)

  // Topics the client already has (any TOC file), to link to instead of typing a copy.
  let known: Map<string, number> | null = null
  const topicId = async (t: BulkTopic): Promise<number> => {
    if (!known) {
      const rows = await fetchAll<{ id: number; topic: string | null; data: Record<string, unknown> }>(() =>
        supabase.from('v_toc_rows').select('id,topic,data').eq('client_id', client.id).order('id'),
      )
      known = new Map()
      for (const r of rows) if (!known.has(topicKey(sheetTopic(r)))) known.set(topicKey(sheetTopic(r)), r.id)
    }
    const hit = known.get(topicKey(t))
    if (hit) return hit
    const [id] = await topicRows(client, [t], lists, created)
    known.set(topicKey(t), id)
    return id
  }

  /** contents.extra with the sheet's links / extra fields applied (only the approved ones). */
  const newExtra = (old: Record<string, unknown>, v: Record<FieldKey, string>, keys: Set<string>) => {
    const extra: Record<string, unknown> = { ...old }
    for (const k of EXTRA_KEYS)
      if (keys.has(k)) {
        if (v[k]) extra[k] = v[k]
        else delete extra[k]
      }
    if (keys.has('doc') || keys.has('solution')) {
      const links: Record<string, unknown> = { ...((old.links as object) ?? {}) }
      if (keys.has('doc')) {
        if (v.doc) Object.assign(links, { doc: v.doc, doc_kind: linkKind(v.doc) })
        else {
          delete links.doc
          delete links.doc_kind
        }
      }
      if (keys.has('solution')) {
        if (v.solution) links.solution = v.solution
        else delete links.solution
      }
      Object.assign(links, { manual: true, source: { manual: true, date: today } })
      if (links.doc || links.solution) extra.links = links
      else delete extra.links
    }
    return extra
  }

  for (const c of diff.csm) {
    if (!ok.csm.has(c.trackId)) continue
    try {
      must(
        await supabase
          .from('tracks')
          .update({ csm: c.to || null })
          .eq('id', c.trackId)
          .select('id'),
      )
      undoTracks.push({ id: c.trackId, csm: c.from || null })
      changes.push({ field: `Track “${c.track}” — CSM`, from: c.from, to: c.to })
      res.done.push(`CSM of ${c.track}`)
    } catch (e) {
      res.failed.push(`CSM of ${c.track}: ${(e as Error).message}`)
    }
  }

  let n = 0
  for (const d of diff.updates) {
    const keys = ok.updates.get(d.current.id)
    if (!keys?.size) continue
    const cur = d.current
    const v = { ...d.item.values, type: d.changes.find((c) => c.key === 'type')?.to ?? cur.values.type }
    progress(`Saving ${++n}: ${cur.row.name}`)
    try {
      const r = cur.row
      const before: UndoContent = {
        id: cur.id,
        fields: {
          track_id: r.track_id,
          content_type: r.content_type,
          sequence_label: r.sequence_label,
          name: r.name,
          delivery_date: r.delivery_date,
          notes: r.notes,
          extra: r.extra,
        },
        topic_ids: cur.topics.map((t) => t.id),
      }
      const fields: Record<string, unknown> = {}
      if (keys.has('track')) fields.track_id = (await findOrCreateTrack(client.id, v.track)).id
      if (keys.has('type')) fields.content_type = v.type
      if (keys.has('day')) fields.sequence_label = v.day || null
      if (keys.has('date')) fields.delivery_date = v.date || null
      if (keys.has('name')) fields.name = v.name
      if (keys.has('notes')) fields.notes = v.notes || null
      if ([...keys].some((k) => k === 'doc' || k === 'solution' || (EXTRA_KEYS as readonly string[]).includes(k)))
        fields.extra = newExtra(r.extra ?? {}, v, keys as Set<string>)
      if (Object.keys(fields).length) must(await supabase.from('contents').update(fields).eq('id', cur.id).select('id'))

      if (keys.has('topics') && d.topics) {
        const want: number[] = []
        // The item's own topics are matched one to one (it may have two topics with the same name).
        const pool = [...cur.topics]
        for (const t of d.topics) {
          const at = pool.findIndex((x) => topicKey(x) === topicKey(t))
          const id = at >= 0 ? pool.splice(at, 1)[0].id : await topicId(t)
          if (!want.includes(id)) want.push(id)
        }
        const have = cur.topics.map((t) => t.id)
        const drop = have.filter((id) => !want.includes(id))
        const add = want.filter((id) => !have.includes(id))
        if (drop.length)
          must(
            await supabase
              .from('content_toc_links')
              .delete()
              .eq('content_id', cur.id)
              .in('toc_row_id', drop)
              .select('content_id'),
          )
        if (add.length)
          must(
            await supabase
              .from('content_toc_links')
              .insert(add.map((toc_row_id) => ({ content_id: cur.id, toc_row_id })))
              .select('content_id'),
          )
      }
      undo.push(before)
      items.push({
        id: cur.id,
        name: v.name || r.name,
        client: client.name,
        track: v.track,
        type: v.type,
        day: v.day || null,
      })
      for (const c of d.changes)
        if (keys.has(c.key)) changes.push({ field: `${r.name} — ${c.label}`, from: c.from, to: c.to })
      res.done.push(r.name)
    } catch (e) {
      const m = (e as Error).message
      res.failed.push(
        `${cur.row.name}: ${m.includes('contents_identity') ? 'another item in that track already has this type, day and name' : m}`,
      )
      if (/passcode/i.test(m)) break
    }
  }

  for (const it of diff.added) {
    if (!ok.added.has(it.row)) continue
    const v = it.values
    progress(`Adding: ${v.name}`)
    try {
      const track = await findOrCreateTrack(client.id, v.track)
      if (it.csm && !diff.csm.some((c) => c.trackId === track.id))
        must(await supabase.from('tracks').update({ csm: it.csm }).eq('id', track.id).is('csm', null).select('id'))
      const extra = newExtra(
        { source: { client_update: fileName, date: today } },
        v,
        new Set(['doc', 'solution', ...EXTRA_KEYS]),
      )
      if (!v.doc && !v.solution) delete extra.links
      const id: number = must(
        await supabase
          .from('contents')
          .insert({
            client_id: client.id,
            track_id: track.id,
            content_type: it.typeName,
            sequence_label: v.day || null,
            name: v.name,
            delivery_date: v.date || null,
            notes: v.notes || null,
            extra,
          })
          .select('id')
          .single(),
      ).id
      const ids: number[] = []
      for (const t of it.topics) {
        const tid = await topicId(t)
        if (!ids.includes(tid)) ids.push(tid)
      }
      if (ids.length)
        must(
          await supabase
            .from('content_toc_links')
            .insert(ids.map((toc_row_id) => ({ content_id: id, toc_row_id })))
            .select('content_id'),
        )
      addedIds.push(id)
      items.push({ id, name: v.name, client: client.name, track: track.name, type: it.typeName, day: v.day || null })
      changes.push({
        field: `${v.name} — Added`,
        from: '',
        to: `${it.typeName}${v.day ? ` · ${v.day}` : ''} · ${track.name}`,
      })
      res.done.push(`${v.name} (new)`)
    } catch (e) {
      const m = (e as Error).message
      res.failed.push(`${v.name}: ${m.includes('contents_identity') ? 'already in the tracker' : m}`)
      if (/passcode/i.test(m)) break
    }
  }

  if (undo.length || addedIds.length || undoTracks.length) {
    const parts = [
      undo.length && `${undo.length} item${undo.length === 1 ? '' : 's'} changed`,
      addedIds.length && `${addedIds.length} added`,
      undoTracks.length && `${undoTracks.length} CSM${undoTracks.length === 1 ? '' : 's'}`,
    ].filter(Boolean)
    await logHistory({
      action: 'update',
      source: `Client update · ${fileName}`,
      summary: `${client.name}: ${parts.join(', ')}`,
      content_ids: [...undo.map((u) => u.id), ...addedIds],
      topic_ids: created,
      details: { items, changes, undo: { contents: undo, tracks: undoTracks }, added: addedIds },
    })
  }
  return res
}
