-- History (2026-12-15): one row per change made in the portal: "+ Add content" (add), Bulk Upload (bulk), the Edit
-- popup (edit) and Delete (delete). Adds and bulk uploads can be undone from the History page: that deletes the items
-- still there (and topics only they created and nothing else uses), then sets removed_at; the row itself is kept.
-- No foreign keys on purpose: scripts/restore_data.py empties and re-fills `contents`, which must not wipe this.
-- Safe to re-run: (cd cloudflare && npx wrangler d1 execute skill-assist-tracker --local --file=history_schema.sql)
--                 and with --remote for the live database.

create table if not exists history (
  id           integer primary key autoincrement,
  action       text not null,                   -- add | bulk | edit | delete
  source       text,                            -- e.g. "Bulk Upload · Sony DE · file.xlsx", "+ Add content"
  summary      text,                            -- one line for the list
  content_ids  text not null default '[]',      -- items this change made / touched
  topic_ids    text not null default '[]',      -- topics this change created (removed on undo when unused)
  details      text not null default '{}',      -- items [{id,name,client,track,type,day}], changes [{field,from,to}], removed [ids]
  created_at   text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  removed_at   text
);
create index if not exists history_created_at_idx on history (created_at);
