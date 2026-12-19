import { assertKnownField, type RecordType, type Source } from './db.ts'
import {
  applyChange, recordSuperseded, touchChangedAt, getValue, getFieldState, wasSentByUs,
  type Change,
} from './state.ts'

export type Incoming = {
  recordType: RecordType
  recordId: number
  fieldName: string
  value: string | null
  changedBy: string
  occurredAt: string
  approximate: boolean       // true for whole-record payloads and sweep rows
  eventId?: string | null
  source?: Source            // 'salesforce' (a webhook) or 'reconciliation' (a sweep row)
  note?: string | null       // carried onto the history row
}

export type Outcome = 'same-value' | 'locked' | 'late-echo' | 'stale' | 'applied'

const TABLE: Record<RecordType, string> = { customer: 'customers', contact: 'contacts' }

function toChange(i: Incoming, note?: string): Change {
  return {
    recordType: i.recordType,
    recordId: i.recordId,
    fieldName: i.fieldName,
    newValue: i.value,
    changedBy: i.changedBy,
    changedAt: i.occurredAt,
    source: i.source ?? 'salesforce',
    timeIsApproximate: i.approximate,
    causedByEventId: i.eventId ?? null,
    note: note ?? i.note ?? null,
  }
}

/** A field is locked while we still owe Salesforce a change for it. */
function isLocked(db: any, t: RecordType, id: number, field: string): boolean {
  const row = db.prepare(
    `SELECT fields_pending FROM outbound_queue
      WHERE record_type=? AND record_id=? AND status IN ('pending','needs_attention')`,
  ).get(t, id)
  if (!row) return false
  return (JSON.parse(row.fields_pending as string) as string[]).includes(field)
}

/**
 * The one rule for every incoming change: a webhook naming its changed fields, a
 * whole-record webhook, and every row the reconciliation sweep returns. Spec §5.
 *
 * It NEVER writes to outbound_queue -- that is the whole loop rule (§9) -- and it
 * NEVER writes last_sent_values, which is what keeps step 3 honest.
 */
export function applyIncomingField(db: any, incoming: Incoming): Outcome {
  assertKnownField(incoming.recordType, incoming.fieldName)
  const { recordType: t, recordId: id, fieldName: f } = incoming
  const current = getValue(db, t, id, f)
  const state = getFieldState(db, t, id, f)

  // 1. Same value as ours? Our own echo, or a re-type we cannot tell apart from
  //    one. No history row. Advance the clock if the time is newer AND precise --
  //    freezing it would let a genuinely older event win afterwards.
  if (current === incoming.value) {
    if (state && !incoming.approximate && incoming.occurredAt > state.changed_at) {
      touchChangedAt(db, t, id, f, incoming.occurredAt)
    }
    return 'same-value'
  }

  // 2. Locked by a queue row? We still owe Salesforce a change for this field.
  if (isLocked(db, t, id, f)) {
    recordSuperseded(db, toChange(incoming, 'field locked by a pending outbound change'))
    return 'locked'
  }

  // 3. Is the incoming value one WE sent recently, while ours is something
  //    else? A late echo of a write we have already replaced.
  if (state && wasSentByUs(db, t, id, f, incoming.value)) {
    recordSuperseded(db, toChange(incoming, 'late echo of a value we already replaced'))
    return 'late-echo'
  }

  // 4. Ordering.
  if (!state) {
    applyChange(db, toChange(incoming))
    return 'applied'
  }

  if (incoming.approximate) {
    // A whole-record payload carries one time for the WHOLE record, which is only
    // an upper bound on when this field changed. Ordering on it is unsound, so we
    // do not. We reached here only because the field is unlocked, and unlocked
    // means Salesforce accepted our value. It now differs, so it changed after us.
    applyChange(db, toChange(incoming))
    return 'applied'
  }

  if (state.time_is_approximate) {
    applyChange(db, toChange(incoming))      // a fact beats a guess
    return 'applied'
  }
  if (incoming.occurredAt > state.changed_at) {
    applyChange(db, toChange(incoming))
    return 'applied'
  }
  if (incoming.occurredAt < state.changed_at) {
    recordSuperseded(db, toChange(incoming, 'stale: older than the value we hold'))
    return 'stale'
  }

  // Equal times. Salesforce may round to the second, so a tie is real and needs a
  // stated rule. Spec §7: against a portal incumbent Salesforce wins; against a
  // Salesforce incumbent the first applied stands, which keeps ordering inside
  // Salesforce's own stream correct when two of its edits arrive out of order.
  if (state.source === 'portal') {
    applyChange(db, toChange(incoming))
    return 'applied'
  }
  recordSuperseded(db, toChange(incoming, 'stale: tie, first applied stands'))
  return 'stale'
}

/**
 * The three-step record lookup, spec §5. Tasks 8 and 9 both need it.
 * Matching our own reference before creating is what stops the echo of our own
 * create racing the create response and making a second copy of the record.
 */
export function resolveRecordId(
  db: any, t: RecordType, salesforceId: string, ourReference?: string,
): number {
  const bySf = db.prepare(`SELECT id FROM ${TABLE[t]} WHERE salesforce_id = ?`).get(salesforceId)
  if (bySf) return bySf.id as number

  if (ourReference !== undefined) {
    const ours = db.prepare(`SELECT id, salesforce_id FROM ${TABLE[t]} WHERE id = ?`)
      .get(Number(ourReference))
    // Only a record we have NOT yet linked can be the one this create is about.
    // A row that already carries a different salesforce_id belongs to another
    // Salesforce record, and grafting these fields onto it would merge two.
    if (ours && ours.salesforce_id === null) {
      db.prepare(`UPDATE ${TABLE[t]} SET salesforce_id = ? WHERE id = ?`)
        .run(salesforceId, ours.id)
      return ours.id as number
    }
  }

  const r = db.prepare(
    `INSERT INTO ${TABLE[t]} (salesforce_id, created_at, updated_at) VALUES (?, ?, ?)`,
  ).run(salesforceId, 'unknown', 'unknown')
  return Number(r.lastInsertRowid)
}

/**
 * One shape for an incoming event, whatever it was called on the wire.
 *
 * The brief's sample webhook says objectType and changedFields; our own fake
 * and our tests grew up saying recordType and fields. Both are accepted and
 * everything past this point sees one shape. Returns null if the body is not a
 * webhook we can act on, which is what the front door turns into a 400.
 */
export type NormalEvent = {
  eventId: string
  recordType: RecordType
  recordId: string
  fields: Record<string, string>
  changedBy?: string
  occurredAt: string
  reference?: string
}

export function normalizeEvent(e: any): NormalEvent | null {
  if (!e || typeof e !== 'object') return null
  const type = String(e.recordType ?? e.objectType ?? '').toLowerCase()
  const fields = e.changedFields ?? e.fields
  if (type !== 'customer' && type !== 'contact') return null
  if (typeof e.eventId !== 'string' || typeof e.recordId !== 'string') return null
  if (typeof e.occurredAt !== 'string') return null
  if (!fields || typeof fields !== 'object') return null
  return {
    eventId: e.eventId,
    recordType: type as RecordType,
    recordId: e.recordId,
    fields: fields as Record<string, string>,
    changedBy: e.changedBy,
    occurredAt: e.occurredAt,
    reference: e.reference === undefined || e.reference === null
      ? undefined : String(e.reference),
  }
}

/** A contact's customer link. Creates a stub holding only the salesforce_id. */
export function resolveCustomerId(db: any, salesforceCustomerId: string): number {
  return resolveRecordId(db, 'customer', salesforceCustomerId)
}
