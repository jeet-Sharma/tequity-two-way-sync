import { assertKnownField, type RecordType, type Source } from './db.ts'

export type Change = {
  recordType: RecordType
  recordId: number
  fieldName: string
  newValue: string | null
  changedBy: string
  changedAt: string                 // ISO-8601, compared as text
  source: Source
  timeIsApproximate?: boolean       // default false
  causedByEventId?: string | null
  note?: string | null
}

export type FieldState = {
  changed_at: string
  changed_by: string
  source: Source
  time_is_approximate: 0 | 1
  last_sent_values: string        // JSON array, most recent first
}

const TABLE: Record<RecordType, string> = { customer: 'customers', contact: 'contacts' }

// Re-entrant transactions. applyChange needs its three writes to be atomic, and
// savePortalEdit needs several applyChange calls plus a queue row to be atomic
// together. SQLite has no nested BEGIN, so inner calls join the outer transaction.
const depth = new WeakMap<object, number>()

export function withTransaction<T>(db: any, fn: () => T): T {
  const d = depth.get(db) ?? 0
  if (d > 0) { depth.set(db, d + 1); try { return fn() } finally { depth.set(db, d) } }
  db.exec('BEGIN')
  depth.set(db, 1)
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  } finally {
    depth.set(db, 0)
  }
}

function requireRecord(db: any, t: RecordType, id: number): void {
  const row = db.prepare(`SELECT id FROM ${TABLE[t]} WHERE id = ?`).get(id)
  if (!row) throw new Error(`no ${t} with id ${id}`)
}

export function getValue(db: any, t: RecordType, id: number, field: string): string | null {
  assertKnownField(t, field)
  const row = db.prepare(`SELECT ${field} AS v FROM ${TABLE[t]} WHERE id = ?`).get(id)
  if (!row || row.v === null || row.v === undefined) return null
  // customer_id is an INTEGER column, so SQLite hands it back as a number.
  // Every comparison in this codebase is a string comparison — values, echoes,
  // last_sent_values — so the declared type has to be true at runtime too.
  return String(row.v)
}

export function getFieldState(
  db: any, t: RecordType, id: number, field: string,
): FieldState | undefined {
  return db.prepare(
    'SELECT * FROM field_state WHERE record_type=? AND record_id=? AND field_name=?',
  ).get(t, id, field) as FieldState | undefined
}

function writeHistory(db: any, c: Change, oldValue: string | null, outcome: string): void {
  db.prepare(
    `INSERT INTO field_history
       (record_type, record_id, field_name, old_value, new_value,
        changed_by, changed_at, source, outcome, caused_by_event_id, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    c.recordType, c.recordId, c.fieldName, oldValue, c.newValue,
    c.changedBy, c.changedAt, c.source, outcome,
    c.causedByEventId ?? null, c.note ?? null,
  )
}

/**
 * The value wins. Writes the value, the record's updated_at, the field_state row
 * and an 'applied' history row carrying both the old and the new value — all in
 * one transaction.
 */
export function applyChange(db: any, c: Change): void {
  assertKnownField(c.recordType, c.fieldName)
  requireRecord(db, c.recordType, c.recordId)
  const oldValue = getValue(db, c.recordType, c.recordId, c.fieldName)

  withTransaction(db, () => {
    db.prepare(
      `UPDATE ${TABLE[c.recordType]} SET ${c.fieldName} = ?, updated_at = ? WHERE id = ?`,
    ).run(c.newValue, c.changedAt, c.recordId)

    db.prepare(
      `INSERT INTO field_state
         (record_type, record_id, field_name, changed_at, changed_by, source, time_is_approximate)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (record_type, record_id, field_name) DO UPDATE SET
         changed_at = excluded.changed_at,
         changed_by = excluded.changed_by,
         source = excluded.source,
         time_is_approximate = excluded.time_is_approximate`,
    ).run(
      c.recordType, c.recordId, c.fieldName, c.changedAt, c.changedBy, c.source,
      c.timeIsApproximate ? 1 : 0,
    )

    writeHistory(db, c, oldValue, 'applied')
  })
}

/**
 * The change lost. Nothing but a history row is written — the brief counts a
 * dropped earlier value as a lost change, so the loser stays on record with its
 * real author and time.
 */
export function recordSuperseded(db: any, c: Change): void {
  assertKnownField(c.recordType, c.fieldName)
  const keptValue = getValue(db, c.recordType, c.recordId, c.fieldName)
  writeHistory(db, c, keptValue, 'superseded')
}

/**
 * Move the ordering clock only. changed_by and source are deliberately left
 * alone: spec §4 — changed_at says when this value was last confirmed, not who
 * did something. Authorship lives in field_history.
 *
 * It also clears time_is_approximate, because this is only ever called with a
 * precise time that is newer than the one we hold: spec §4's "the next real
 * webhook replaces the approximation with a known time". Leaving the flag set
 * would keep the field marked a guess at a time we now know exactly, and step 4
 * lets any later-arriving fact beat a guess — including an OLDER one.
 */
export function touchChangedAt(
  db: any, t: RecordType, id: number, field: string, at: string,
): void {
  db.prepare(
    `UPDATE field_state SET changed_at = ?, time_is_approximate = 0
       WHERE record_type=? AND record_id=? AND field_name=?`,
  ).run(at, t, id, field)
}

/**
 * Only the worker calls this. Nothing on the inbound path may.
 *
 * It keeps a short LIST, not one value. One value is not enough: Salesforce can
 * apply our first write after the user has already saved a second one, so the
 * first echo arrives stamped later than the newer portal edit it would revert.
 * By then a single column has moved on to the second value and cannot recognise
 * the first. Five is far more sends than can be outstanding at once.
 */
export const SENT_HISTORY = 5

export function setLastSentValue(
  db: any, t: RecordType, id: number, field: string, v: string | null,
): void {
  const state = getFieldState(db, t, id, field)
  const list: (string | null)[] = state ? JSON.parse(state.last_sent_values) : []
  const next = [v, ...list.filter((x) => x !== v)].slice(0, SENT_HISTORY)
  db.prepare(
    'UPDATE field_state SET last_sent_values = ? WHERE record_type=? AND record_id=? AND field_name=?',
  ).run(JSON.stringify(next), t, id, field)
}

/** Did we send this exact value recently? Then Salesforce is echoing us. */
export function wasSentByUs(
  db: any, t: RecordType, id: number, field: string, v: string | null,
): boolean {
  const state = getFieldState(db, t, id, field)
  if (!state) return false
  return (JSON.parse(state.last_sent_values) as (string | null)[]).includes(v)
}
