import { FIELDS, type RecordType } from './db.ts'
import { getValue, setLastSentValue, withTransaction } from './state.ts'
import type { RateLimiter } from './ratelimit.ts'

export type SendRequest =
  | { op: 'create'; recordType: RecordType; reference: string; fields: Record<string, string | null> }
  | { op: 'update'; recordType: RecordType; salesforceId: string; fields: Record<string, string | null> }

export type SendResult =
  | { kind: 'success'; salesforceId?: string }
  | { kind: 'already-exists'; salesforceId: string }
  | { kind: 'temporary' }
  | { kind: 'permanent'; reason: string }

export type Sender = (r: SendRequest) => Promise<SendResult>

const TABLE: Record<RecordType, string> = { customer: 'customers', contact: 'contacts' }

/**
 * The only place HTTP results become SendResult kinds, so the classification
 * lives in one testable function.
 *
 *   2xx                                -> success
 *   409                                -> already-exists  (a create whose response was lost)
 *   429, 5xx, refused, timeout         -> temporary       (we slow down, we keep the work)
 *   other 4xx                          -> permanent       (the request itself was refused)
 *
 * When in doubt it is temporary: a long needs-attention list is annoying,
 * silently discarded customer data is not.
 */
export function makeHttpSender(baseUrl: string): Sender {
  return async (r) => {
    const path = r.op === 'create'
      ? `/records/${r.recordType}`
      : `/records/${r.recordType}/${r.salesforceId}`
    const body = r.op === 'create'
      ? { reference: r.reference, fields: r.fields }
      : { fields: r.fields }

    let res: Response
    try {
      res = await fetch(baseUrl + path, {
        method: r.op === 'create' ? 'POST' : 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    } catch {
      return { kind: 'temporary' }        // refused, reset, timed out: we do not know
    }

    const text = await res.text()
    const payload = text ? JSON.parse(text) : {}

    if (res.status === 409) return { kind: 'already-exists', salesforceId: payload.id }
    if (res.ok) return { kind: 'success', salesforceId: payload.id }
    if (res.status === 429 || res.status >= 500) return { kind: 'temporary' }
    return { kind: 'permanent', reason: payload.error ?? `http ${res.status}` }
  }
}

function addSeconds(iso: string, seconds: number): string {
  return new Date(new Date(iso).getTime() + seconds * 1000).toISOString()
}

export class Worker {
  db: any
  send: Sender
  limiter: RateLimiter
  batch: number
  /** Test hook: simulate a crash after salesforce_id is written. */
  failAfterSalesforceId = false

  constructor(db: any, send: Sender, limiter: RateLimiter, batch = 50) {
    this.db = db
    this.send = send
    this.limiter = limiter
    this.batch = batch
  }

  async tick(now: string): Promise<number> {
    const rows = this.claim(now)
    let handled = 0
    // Different records are independent, so they go in parallel. Ordering is
    // per record, which the one-row-per-record key already guarantees.
    await Promise.all(rows.map(async (row: any) => {
      if (await this.sendOne(row, now)) handled += 1
    }))
    return handled
  }

  /**
   * In PostgreSQL this is
   *   SELECT ... WHERE status='pending' AND next_attempt_at <= now
   *   ORDER BY queued_at LIMIT n FOR UPDATE SKIP LOCKED
   * SQLite has no SKIP LOCKED, so we stamp a claim column in one UPDATE instead.
   */
  claim(now: string): any[] {
    return this.db.prepare(
      `UPDATE outbound_queue SET claimed_at = ?
        WHERE (record_type, record_id) IN (
          SELECT record_type, record_id FROM outbound_queue
           WHERE status = 'pending' AND next_attempt_at <= ?
           ORDER BY queued_at LIMIT ?
        )
        RETURNING *`,
    ).all(now, now, this.batch)
  }

  async sendOne(row: any, now: string): Promise<boolean> {
    const t: RecordType = row.record_type
    const id: number = row.record_id
    const pending: string[] = JSON.parse(row.fields_pending)
    const versionAtClaim: number = row.version

    const record = this.db.prepare(`SELECT * FROM ${TABLE[t]} WHERE id = ?`).get(id)
    if (!record) return false

    // Read the CURRENT values at send time. The queue row stores none, so a value
    // a newer edit has already replaced can never go out.
    const fields: Record<string, string | null> = {}
    for (const f of pending) {
      if (!FIELDS[t].includes(f)) continue
      let v = getValue(this.db, t, id, f)
      if (f === 'customer_id' && v !== null) {
        // A relationship goes out as the TARGET's salesforce_id, never our id.
        const customer = this.db.prepare('SELECT salesforce_id FROM customers WHERE id = ?')
          .get(Number(v))
        if (!customer?.salesforce_id) return false      // wait for the customer's create
        v = customer.salesforce_id
      }
      fields[f] = v
    }

    // Spec §6: a contact's CREATE waits for its customer's create, because until
    // then there is no Salesforce id for the relationship to point at. This is the
    // one ordering constraint between different records.
    if (record.salesforce_id === null && t === 'contact' && record.customer_id !== null) {
      const customer = this.db.prepare('SELECT salesforce_id FROM customers WHERE id = ?')
        .get(record.customer_id)
      if (!customer?.salesforce_id) {
        this.db.prepare(
          'UPDATE outbound_queue SET claimed_at = NULL WHERE record_type=? AND record_id=?',
        ).run(t, id)
        return false
      }
    }

    const request: SendRequest = record.salesforce_id === null
      ? { op: 'create', recordType: t, reference: String(id), fields }
      : { op: 'update', recordType: t, salesforceId: record.salesforce_id, fields }

    await this.limiter.take()
    const result = await this.send(request)

    this.handle(t, id, pending, versionAtClaim, request.op === 'create', result, now)
    return true
  }

  handle(
    t: RecordType, id: number, sent: string[], versionAtClaim: number,
    wasCreate: boolean, result: SendResult, now: string,
  ): void {
    const gotId = result.kind === 'success' || result.kind === 'already-exists'
      ? result.salesforceId
      : undefined

    // A-6 says a create always answers with an id. If one ever does not, the
    // record would be left with no salesforce_id and nothing owed — stranded,
    // with every contact pointing at it stuck too. Treat it as a temporary
    // failure so the row stays pending and we try again.
    if (wasCreate && !gotId
        && (result.kind === 'success' || result.kind === 'already-exists')) {
      result = { kind: 'temporary', error: 'create response carried no id' }
    }

    withTransaction(this.db, () => {
      // Everything about this outcome lands together, or none of it does.
      const current = this.db.prepare(
        'SELECT version FROM outbound_queue WHERE record_type=? AND record_id=?',
      ).get(t, id)

      // The one write that crosses the gate: a record that exists in Salesforce
      // with no id on our side is stuck forever, and that is true whatever the
      // version did while the call was in the air.
      if (wasCreate && gotId) {
        this.db.prepare(`UPDATE ${TABLE[t]} SET salesforce_id = ? WHERE id = ? AND salesforce_id IS NULL`)
          .run(gotId, id)
        if (this.failAfterSalesforceId) throw new Error('simulated crash after salesforce_id')
      }

      // THE GATE. A portal save landed mid-flight, so we know nothing about what
      // is still owed: clear nothing, stay pending, ignore the response.
      if (!current || current.version !== versionAtClaim) {
        this.db.prepare(
          'UPDATE outbound_queue SET claimed_at = NULL WHERE record_type=? AND record_id=?',
        ).run(t, id)
        return
      }

      switch (result.kind) {
        case 'success':
        case 'already-exists': {
          const row = this.db.prepare(
            'SELECT fields_pending FROM outbound_queue WHERE record_type=? AND record_id=?',
          ).get(t, id)
          const left = (JSON.parse(row.fields_pending) as string[]).filter((f) => !sent.includes(f))
          for (const f of sent) {
            setLastSentValue(this.db, t, id, f, getValue(this.db, t, id, f))
          }
          if (left.length === 0) {
            this.db.prepare('DELETE FROM outbound_queue WHERE record_type=? AND record_id=?')
              .run(t, id)
          } else {
            this.db.prepare(
              'UPDATE outbound_queue SET fields_pending=?, claimed_at=NULL WHERE record_type=? AND record_id=?',
            ).run(JSON.stringify(left), t, id)
          }
          return
        }
        case 'temporary': {
          const row = this.db.prepare(
            'SELECT attempts FROM outbound_queue WHERE record_type=? AND record_id=?',
          ).get(t, id)
          const attempts = (row.attempts as number) + 1
          this.db.prepare(
            `UPDATE outbound_queue
                SET attempts = ?, next_attempt_at = ?, claimed_at = NULL
              WHERE record_type=? AND record_id=?`,
          ).run(attempts, addSeconds(now, Math.min(2 ** attempts, 60)), t, id)
          return
        }
        case 'permanent': {
          this.db.prepare(
            `UPDATE outbound_queue
                SET status = 'needs_attention', last_error = ?, claimed_at = NULL
              WHERE record_type=? AND record_id=?`,
          ).run(result.reason, t, id)
        }
      }
    })
  }
}
