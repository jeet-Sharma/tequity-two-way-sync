import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.ts'
import {
  applyChange, recordSuperseded, touchChangedAt, setLastSentValue,
  getValue, getFieldState, wasSentByUs,
} from '../src/state.ts'
import { makeContact, lastHistory, allHistory, historyCount, getContact } from './helpers.ts'

const T10 = '2026-12-19T10:00:00.000Z'
const T1008 = '2026-12-19T10:00:08.000Z'
const T09 = '2026-12-19T09:00:00.000Z'

function fresh() {
  const db = openDb(':memory:')
  makeContact(db, 1)
  return db
}

const city = (v: string | null, over: Record<string, unknown> = {}) => ({
  recordType: 'contact' as const, recordId: 1, fieldName: 'city', newValue: v,
  changedBy: 'finance@client', changedAt: T10, source: 'portal' as const, ...over,
})

test('applyChange writes the value, the state and an applied history row', () => {
  const db = fresh()
  applyChange(db, city('Noida'))
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Noida')
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.source, 'portal')
  assert.equal(lastHistory(db).outcome, 'applied')
})

test('a history row carries the old value as well as the new one', () => {
  const db = fresh()
  applyChange(db, city('Noida'))
  applyChange(db, city('Pune', { changedAt: T1008 }))
  assert.equal(lastHistory(db).old_value, 'Noida')
  assert.equal(lastHistory(db).new_value, 'Pune')
  // Without old_value the history cannot answer "what did it used to be",
  // which is the question the brief's audit requirement is really asking.
})

test('recordSuperseded writes history and nothing else', () => {
  const db = fresh()
  applyChange(db, city('Noida'))
  recordSuperseded(db, city('Pune', {
    changedBy: 'sales@vendor.com', changedAt: T09, source: 'salesforce',
  }))
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Noida')                 // unchanged
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.changed_at, T10)    // unchanged
  const h = allHistory(db, 'contact', 1, 'city')
  assert.deepEqual(h.map((r: any) => r.outcome), ['applied', 'superseded'])
  assert.equal(h[1].new_value, 'Pune')                 // the losing value is kept,
  assert.equal(h[1].changed_by, 'sales@vendor.com')    // with its real author
  assert.equal(h[1].old_value, 'Noida')                // and what it lost to
})

test('touchChangedAt moves the clock but keeps the author', () => {
  const db = fresh()
  applyChange(db, city('Noida'))
  touchChangedAt(db, 'contact', 1, 'city', T1008)
  const s = getFieldState(db, 'contact', 1, 'city')!
  assert.equal(s.changed_at, T1008)
  assert.equal(s.changed_by, 'finance@client')   // authorship is untouched
  assert.equal(s.source, 'portal')
})

test('applyChange updates the record updated_at', () => {
  const db = fresh()
  assert.equal(getContact(db, 1).updated_at, 'T0')
  applyChange(db, city('Noida'))
  assert.equal(getContact(db, 1).updated_at, T10)
})

test('a note survives onto the history row', () => {
  const db = fresh()
  applyChange(db, city('Noida', { note: 'intermediate history unavailable' }))
  assert.match(lastHistory(db).note, /intermediate history unavailable/)
})

test('caused_by_event_id survives onto the history row', () => {
  const db = fresh()
  applyChange(db, city('Noida', { causedByEventId: 'evt-1' }))
  assert.equal(lastHistory(db).caused_by_event_id, 'evt-1')
})

test('time_is_approximate is stored, and defaults to 0', () => {
  const db = fresh()
  applyChange(db, city('Noida'))
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.time_is_approximate, 0)
  applyChange(db, city('Pune', { changedAt: T1008, timeIsApproximate: true }))
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.time_is_approximate, 1)
})

test('sent values are set only by setLastSentValue', () => {
  const db = fresh()
  applyChange(db, city('Noida'))
  assert.deepEqual(JSON.parse(getFieldState(db, 'contact', 1, 'city')!.last_sent_values), [])
  setLastSentValue(db, 'contact', 1, 'city', 'Noida')
  assert.ok(wasSentByUs(db, 'contact', 1, 'city', 'Noida'))
  applyChange(db, city('Pune', { changedAt: T1008 }))     // a later change
  assert.ok(wasSentByUs(db, 'contact', 1, 'city', 'Noida'))   // untouched
})

test('several sends are remembered, most recent first, capped', () => {
  const db = fresh()
  applyChange(db, city('Noida'))
  for (const v of ['a', 'b', 'c', 'd', 'e', 'f']) setLastSentValue(db, 'contact', 1, 'city', v)
  const list = JSON.parse(getFieldState(db, 'contact', 1, 'city')!.last_sent_values)
  assert.deepEqual(list, ['f', 'e', 'd', 'c', 'b'])      // SENT_HISTORY = 5
  assert.ok(wasSentByUs(db, 'contact', 1, 'city', 'b'))
  assert.ok(!wasSentByUs(db, 'contact', 1, 'city', 'a')) // fell off the end
  // One value is not enough: Salesforce can apply our first write after the user
  // has saved a second one, so that echo arrives stamped later than the newer
  // portal edit it would revert.
})

test('history is never updated or deleted', () => {
  const db = fresh()
  applyChange(db, city('A'))
  applyChange(db, city('B', { changedAt: T1008 }))
  applyChange(db, city('C', { changedAt: '2026-12-19T11:00:00.000Z' }))
  const h = allHistory(db, 'contact', 1, 'city')
  assert.equal(h.length, 3)
  assert.equal(h[0].new_value, 'A')      // row 1 still holds its first value
  assert.equal(h[0].old_value, null)
})

test('an unknown field name is refused', () => {
  const db = fresh()
  assert.throws(() => applyChange(db, city('x', { fieldName: 'not_a_field' })), /unknown field/)
  assert.equal(historyCount(db), 0)
})

test('writing to a record that does not exist is refused', () => {
  const db = openDb(':memory:')          // no contact row at all
  assert.throws(() => applyChange(db, city('Noida')), /no contact with id 1/)
  assert.equal(historyCount(db), 0)
  // Record creation belongs to resolveRecordId (Task 3). Creating rows here as a
  // side effect would hide a missing-resolve bug behind a duplicate record.
})
