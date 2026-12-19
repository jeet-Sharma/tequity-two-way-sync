import test from 'node:test'
import assert from 'node:assert/strict'
import { unlinkSync } from 'node:fs'
import { openDb } from '../src/db.ts'
import { tmpFile, insertQueueRow } from './helpers.ts'

test('openDb creates all six tables', () => {
  const db = openDb(':memory:')
  const names = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((r: any) => r.name)
  assert.deepEqual(names, [
    'contacts', 'customers', 'field_history', 'field_state', 'inbound_events', 'outbound_queue',
  ])
  // The NOT LIKE matters: AUTOINCREMENT makes SQLite add its own sqlite_sequence
  // table. Without the filter this assertion fails on the very first run.
})

test('reopening an existing file keeps the rows', () => {
  const f = tmpFile()
  const a = openDb(f)
  a.exec("INSERT INTO customers (id, name) VALUES (1, 'Acme')")
  a.close()
  const b = openDb(f) // same file, fresh handle
  assert.equal(b.prepare('SELECT name FROM customers WHERE id=1').get().name, 'Acme')
  b.close()
  unlinkSync(f)
})

test('one record can never have two queue rows', () => {
  const db = openDb(':memory:')
  insertQueueRow(db, 'contact', 1, ['city'], 'pending')
  assert.throws(
    () => insertQueueRow(db, 'contact', 1, ['phone'], 'needs_attention'),
    /UNIQUE|PRIMARY/,
  )
})

test('salesforce_id is unique but may be null many times', () => {
  const db = openDb(':memory:')
  db.exec("INSERT INTO customers (id, name) VALUES (1,'a'), (2,'b')") // both null
  db.exec("UPDATE customers SET salesforce_id='SF-1' WHERE id=1")
  assert.throws(() => db.exec("UPDATE customers SET salesforce_id='SF-1' WHERE id=2"), /UNIQUE/)
})
