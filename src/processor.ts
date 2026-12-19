import type { RecordType } from './db.ts'
import { withTransaction } from './state.ts'
import { applyIncomingField, resolveRecordId, resolveCustomerId, normalizeEvent } from './inbound.ts'

const MAX_ATTEMPTS = 3

function addSeconds(iso: string, seconds: number): string {
  return new Date(new Date(iso).getTime() + seconds * 1000).toISOString()
}

/**
 * Turn stored webhooks into changes. Each event is applied and marked in ONE
 * transaction, so an event can never be applied and then forgotten.
 *
 * Returns how many events it handled.
 */
export function processStoredEvents(db: any, limit: number, now: string): number {
  const rows = db.prepare(
    `SELECT * FROM inbound_events
      WHERE status = 'stored' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
      ORDER BY received_at LIMIT ?`,
  ).all(now, limit)

  let handled = 0
  for (const row of rows) {
    try {
      withTransaction(db, () => {
        const e = normalizeEvent(JSON.parse(row.raw_body))
        if (!e) throw new Error('stored body is not a webhook we can act on')
        const t = e.recordType

        // Spec §5: salesforce_id, then OUR reference, then create. Matching the
        // reference is what stops the echo of our own create duplicating it.
        const id = resolveRecordId(db, t, e.recordId, e.reference)

        const outcomes: string[] = []
        for (const [field, value] of Object.entries(e.fields)) {
          let v: string | null = value
          if (t === 'contact' && field === 'customer_id' && v !== null) {
            v = String(resolveCustomerId(db, v))      // their id -> ours
          }
          outcomes.push(applyIncomingField(db, {
            recordType: t, recordId: id, fieldName: field, value: v,
            changedBy: e.changedBy, occurredAt: e.occurredAt,
            approximate: false, eventId: e.eventId,
          }))
        }

        const applied = outcomes.some((o) => o === 'applied')
        db.prepare(
          `UPDATE inbound_events SET status = ?, processed_at = ?, note = ? WHERE event_id = ?`,
        ).run(
          applied ? 'processed' : 'ignored',
          now,
          applied ? null : `no field applied: ${outcomes.join(',')}`,
          row.event_id,
        )
      })
      handled += 1
    } catch (e: any) {
      // A poison event must not stall the ones behind it. Back off, and give up
      // after MAX_ATTEMPTS with the reason on the row.
      const attempts = (row.attempts as number) + 1
      db.prepare(
        `UPDATE inbound_events
            SET attempts = ?, status = ?, next_attempt_at = ?, note = ?
          WHERE event_id = ?`,
      ).run(
        attempts,
        attempts >= MAX_ATTEMPTS ? 'failed' : 'stored',
        addSeconds(now, Math.min(2 ** attempts, 60)),
        String(e?.message ?? e),
        row.event_id,
      )
    }
  }
  return handled
}

/**
 * Events rejected as stale by less than five seconds. We cannot measure clock
 * skew directly — the gap between occurredAt and our receive time mixes clock
 * difference with network delay and Salesforce's own queuing. This is the
 * symptom we CAN see, and it is honest about what it measures (spec §11).
 */
export function nearMissStaleCount(db: any): number {
  return db.prepare(
    `SELECT count(*) AS c FROM field_history
      WHERE outcome = 'superseded' AND note LIKE 'stale%'
        AND caused_by_event_id IS NOT NULL
        AND (julianday((SELECT changed_at FROM field_state
                         WHERE record_type = field_history.record_type
                           AND record_id = field_history.record_id
                           AND field_name = field_history.field_name))
             - julianday(changed_at)) * 86400 < 5`,
  ).get().c
}
