import type { RecordType } from './db.ts'
import { applyIncomingField, resolveRecordId, resolveCustomerId } from './inbound.ts'
import { withTransaction } from './state.ts'
import type { RateLimiter } from './ratelimit.ts'

export type ChangedRecord = {
  type: RecordType
  id: string                             // Salesforce's id
  fields: Record<string, string>
  changedAt: string                      // ONE record-level time (A-3b)
  changedBy: string
}

export type ChangedSince = (
  sinceIso: string, cursor?: string,
) => Promise<{ records: ChangedRecord[]; cursor?: string }>

const NOTE = 'recovered by reconciliation; intermediate history unavailable for this window'

/** The real reader, against Salesforce's changed-since API (assumption A-3). */
export function makeChangedSince(baseUrl: string): ChangedSince {
  return async (since, cursor) => {
    const url = new URL('/changed-since', baseUrl)
    url.searchParams.set('since', since)
    if (cursor) url.searchParams.set('cursor', cursor)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`changed-since failed: ${res.status}`)
    return res.json() as Promise<{ records: ChangedRecord[]; cursor?: string }>
  }
}

function minusHours(iso: string, hours: number): string {
  return new Date(new Date(iso).getTime() - hours * 3600 * 1000).toISOString()
}

/**
 * Ask Salesforce for everything changed in a FIXED rolling window and feed every
 * field through the one inbound rule as an approximate change. Spec §10.
 *
 * There is no watermark and no outage mode: a 24-hour window already spans a
 * 6-hour outage, so the next routine sweep repairs it with no special code.
 *
 * Returns how many records it handled.
 */
export async function runSweep(
  db: any,
  fetchChangedSince: ChangedSince,
  now: string,
  limiter: RateLimiter,
  windowHours = 24,
): Promise<number> {
  const since = minusHours(now, windowHours)
  let cursor: string | undefined
  let handled = 0

  do {
    await limiter.take()                 // sweep reads come out of the SAME budget
    const page = await fetchChangedSince(since, cursor)

    for (const record of page.records) {
      withTransaction(db, () => {
        // Same three-step lookup as the webhook path, so a sweep row for a record
        // we have not seen is resolved rather than duplicated.
        const id = resolveRecordId(db, record.type, record.id)

        for (const [field, value] of Object.entries(record.fields)) {
          let v: string | null = value
          if (record.type === 'contact' && field === 'customer_id' && v !== null) {
            v = String(resolveCustomerId(db, v))
          }
          applyIncomingField(db, {
            recordType: record.type, recordId: id, fieldName: field, value: v,
            changedBy: record.changedBy,
            occurredAt: record.changedAt,
            // The record-level time is an upper bound on when any one field
            // changed, so it is marked and §5 never orders on it.
            approximate: true,
            eventId: null,
            source: 'reconciliation',
            note: NOTE,
          })
        }
      })
      handled += 1
    }
    // Sweep rows are NOT written to inbound_events: hundreds of megabytes a
    // sweep of raw bodies we would never replay (spec §10).
    cursor = page.cursor
  } while (cursor)

  return handled
}

/** The note every recovered field carries, so the limitation stays visible. */
export const RECONCILIATION_NOTE = NOTE
