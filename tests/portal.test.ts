import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.ts'
import { getValue, getFieldState } from '../src/state.ts'
import { savePortalEdit } from '../src/portal.ts'
import { makeContact, queueRow, queueRowCount, lastHistory, historyCount } from './helpers.ts'

const T = (s: string) => `2026-12-19T${s}.000Z`

function fresh() {
  const db = openDb(':memory:')
  makeContact(db, 1)
  return db
}

test('a three-field save makes one queue row with three fields and version 1', () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida', phone: '111', email: 'r@x.com' },
    'finance@client', T('10:00:00'))
  const row = queueRow(db, 'contact', 1)
  assert.deepEqual(JSON.parse(row.fields_pending).sort(), ['city', 'email', 'phone'])
  assert.equal(row.version, 1)
  assert.equal(row.status, 'pending')
  assert.equal(queueRowCount(db), 1)
  assert.equal(historyCount(db), 3)       // one per field
})

test('a second save merges into the same row and bumps the version', () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'finance@client', T('10:00:00'))
  savePortalEdit(db, 'contact', 1, { phone: '222' }, 'finance@client', T('10:01:00'))
  const row = queueRow(db, 'contact', 1)
  assert.deepEqual(JSON.parse(row.fields_pending).sort(), ['city', 'phone'])
  assert.equal(row.version, 2)
  assert.equal(queueRowCount(db), 1)          // never two rows for one record
})

test('saving the same field twice does not list it twice', () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'finance@client', T('10:00:00'))
  savePortalEdit(db, 'contact', 1, { city: 'Mumbai' }, 'finance@client', T('10:01:00'))
  assert.deepEqual(JSON.parse(queueRow(db, 'contact', 1).fields_pending), ['city'])
  assert.equal(queueRow(db, 'contact', 1).version, 2)
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Mumbai')
})

test('a save on a needs_attention row puts it back to pending', () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'finance@client', T('10:00:00'))
  db.exec("UPDATE outbound_queue SET status='needs_attention', last_error='refused'")
  savePortalEdit(db, 'contact', 1, { city: 'Mumbai' }, 'finance@client', T('10:05:00'))
  assert.equal(queueRow(db, 'contact', 1).status, 'pending')
  // the user may well have corrected whatever Salesforce refused
})

test('the queue row stores no value', () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'finance@client', T('10:00:00'))
  assert.equal('value' in queueRow(db, 'contact', 1), false)
  // the worker reads the current value at send time; a snapshot could be stale
})

test('editedBy from the body is recorded but never becomes the author', () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'finance@client', T('10:00:00'),
    'someone.else@x')
  assert.equal(lastHistory(db).changed_by, 'finance@client')
  assert.match(lastHistory(db).note, /someone\.else@x/)
})

test('the save is tagged source=portal, which the tie-break depends on', () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'finance@client', T('10:00:00'))
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.source, 'portal')
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.changed_at, T('10:00:00'))
})

test('a failure partway through writes nothing at all', () => {
  const db = fresh()
  assert.throws(
    () => savePortalEdit(db, 'contact', 1, { city: 'Noida', not_a_field: 'x' },
      'finance@client', T('10:00:00')),
    /unknown field/,
  )
  assert.equal(queueRowCount(db), 0)
  assert.equal(historyCount(db), 0)
  assert.equal(getValue(db, 'contact', 1, 'city'), null)
})
