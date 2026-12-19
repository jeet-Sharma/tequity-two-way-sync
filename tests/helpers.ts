// Small readers and stubs shared by every test file.
// One SELECT each. insertQueueRow and the two make* functions are the only
// writers here; everything else only reads. Do not grow logic in this file.
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let n = 0
export function tmpFile(): string {
  n += 1
  return join(tmpdir(), `tws-${process.pid}-${Date.now()}-${n}.db`)
}

// --- writers, for test setup only ---------------------------------------

export function makeCustomer(db: any, id: number, salesforceId: string | null = null): number {
  db.prepare('INSERT INTO customers (id, salesforce_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(id, salesforceId, 'T0', 'T0')
  return id
}

export function makeContact(
  db: any, id: number, customerId: number | null = null, salesforceId: string | null = null,
): number {
  db.prepare(
    'INSERT INTO contacts (id, salesforce_id, customer_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, salesforceId, customerId, 'T0', 'T0')
  return id
}

export function insertQueueRow(
  db: any, recordType: string, recordId: number, fields: string[], status = 'pending',
): void {
  db.prepare(
    `INSERT INTO outbound_queue
       (record_type, record_id, fields_pending, version, queued_at, attempts, next_attempt_at, status)
     VALUES (?, ?, ?, 1, 'T0', 0, 'T0', ?)`,
  ).run(recordType, recordId, JSON.stringify(fields), status)
}

// --- readers -------------------------------------------------------------

export function queueRow(db: any, recordType: string, recordId: number): any {
  return db.prepare('SELECT * FROM outbound_queue WHERE record_type=? AND record_id=?')
    .get(recordType, recordId)
}

export function queueRowCount(db: any): number {
  return db.prepare('SELECT count(*) AS c FROM outbound_queue').get().c
}

export function lastHistory(db: any): any {
  return db.prepare('SELECT * FROM field_history ORDER BY id DESC LIMIT 1').get()
}

export function allHistory(db: any, recordType: string, recordId: number, field: string): any[] {
  return db.prepare(
    'SELECT * FROM field_history WHERE record_type=? AND record_id=? AND field_name=? ORDER BY id',
  ).all(recordType, recordId, field)
}

export function historyCount(db: any): number {
  return db.prepare('SELECT count(*) AS c FROM field_history').get().c
}

export function eventRow(db: any, eventId: string): any {
  return db.prepare('SELECT * FROM inbound_events WHERE event_id=?').get(eventId)
}

export function eventCount(db: any): number {
  return db.prepare('SELECT count(*) AS c FROM inbound_events').get().c
}

export function getCustomer(db: any, id: number): any {
  return db.prepare('SELECT * FROM customers WHERE id=?').get(id)
}

export function getContact(db: any, id: number): any {
  return db.prepare('SELECT * FROM contacts WHERE id=?').get(id)
}

export function contactCount(db: any): number {
  return db.prepare('SELECT count(*) AS c FROM contacts').get().c
}
