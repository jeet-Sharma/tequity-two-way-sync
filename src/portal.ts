import { assertKnownField, type RecordType } from './db.ts'
import { applyChange, withTransaction } from './state.ts'

/**
 * A finance user presses Save. Spec §6.
 *
 * Everything happens in one transaction: the values, the history, and the
 * outbound_queue row. The user is never told "saved" unless the obligation to
 * tell Salesforce is already on disk.
 *
 * `now` is the caller's database clock and `actorEmail` the logged-in session
 * user. `claimedEditor` is the sample payload's `editedBy` — recorded in the
 * history note so it is not lost, and never used as the author (A-5).
 */
export function savePortalEdit(
  db: any,
  t: RecordType,
  id: number,
  fields: Record<string, string | null>,
  actorEmail: string,
  now: string,
  claimedEditor?: string,
): void {
  const names = Object.keys(fields)
  if (names.length === 0) return
  for (const f of names) assertKnownField(t, f)   // fail before anything is written

  const note = claimedEditor ? `body claimed editedBy=${claimedEditor}` : null

  withTransaction(db, () => {
    for (const f of names) {
      applyChange(db, {
        recordType: t, recordId: id, fieldName: f, newValue: fields[f],
        changedBy: actorEmail, changedAt: now, source: 'portal', note,
      })
    }

    const existing = db.prepare(
      'SELECT fields_pending, version FROM outbound_queue WHERE record_type=? AND record_id=?',
    ).get(t, id)

    if (existing) {
      const merged = [...new Set([...JSON.parse(existing.fields_pending as string), ...names])]
      db.prepare(
        `UPDATE outbound_queue
            SET fields_pending = ?, version = version + 1, status = 'pending',
                next_attempt_at = ?, attempts = 0, last_error = NULL, claimed_at = NULL
          WHERE record_type = ? AND record_id = ?`,
      ).run(JSON.stringify(merged), now, t, id)
      // Back to pending even from needs_attention: this save may well be the
      // correction to whatever Salesforce refused.
    } else {
      db.prepare(
        `INSERT INTO outbound_queue
           (record_type, record_id, fields_pending, version, queued_at,
            attempts, next_attempt_at, status)
         VALUES (?, ?, ?, 1, ?, 0, ?, 'pending')`,
      ).run(t, id, JSON.stringify(names), now, now)
    }
  })
}
