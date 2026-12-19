import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.ts'
import { applyChange, getValue, getFieldState, setLastSentValue } from '../src/state.ts'
import { applyIncomingField, resolveRecordId, resolveCustomerId } from '../src/inbound.ts'
import {
  makeContact, makeCustomer, insertQueueRow, lastHistory, historyCount,
  getCustomer, getContact, contactCount,
} from './helpers.ts'

const T = (s: string) => `2026-12-19T${s}.000Z`

function fresh(city = 'Noida', at = T('10:00:00'), source: any = 'portal') {
  const db = openDb(':memory:')
  makeContact(db, 1)
  applyChange(db, {
    recordType: 'contact', recordId: 1, fieldName: 'city', newValue: city,
    changedBy: source === 'portal' ? 'finance@client' : 'sales@vendor.com',
    changedAt: at, source,
  })
  return db
}

const inc = (over: Record<string, unknown> = {}) => ({
  recordType: 'contact' as const, recordId: 1, fieldName: 'city', value: 'Pune',
  changedBy: 'sales@vendor.com', occurredAt: T('11:00:00'), approximate: false, ...over,
})

// ---- step 1: our own echo ------------------------------------------------

test('same value writes no history row', () => {
  const db = fresh()
  assert.equal(applyIncomingField(db, inc({ value: 'Noida' })), 'same-value')
  assert.equal(historyCount(db), 1)          // still just the original
})

test('same value advances the clock only when the incoming time is newer AND precise', () => {
  const db = fresh()
  applyIncomingField(db, inc({ value: 'Noida', occurredAt: T('10:00:08') }))
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.changed_at, T('10:00:08'))

  applyIncomingField(db, inc({ value: 'Noida', occurredAt: T('09:00:00') }))
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.changed_at, T('10:00:08'))  // older: no

  applyIncomingField(db, inc({ value: 'Noida', occurredAt: T('12:00:00'), approximate: true }))
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.changed_at, T('10:00:08'))  // guess: no
})

test('a frozen clock would let an older event win afterwards', () => {
  const db = fresh()                                     // portal Noida at 10:00
  applyIncomingField(db, inc({ value: 'Noida', occurredAt: T('10:00:08') }))  // echo
  assert.equal(applyIncomingField(db, inc({ value: 'Pune', occurredAt: T('10:00:05') })), 'stale')
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Noida')
  // Without step 1 advancing the clock, Pune would win. This is the bug it prevents.
})

// ---- step 2: locked by a queue row ---------------------------------------

test('a field named in a queue row refuses every incoming change, whatever the time', () => {
  const db = fresh()
  insertQueueRow(db, 'contact', 1, ['city'], 'pending')
  assert.equal(applyIncomingField(db, inc({ occurredAt: T('23:59:59') })), 'locked')
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Noida')     // our value stands
  assert.equal(lastHistory(db).outcome, 'superseded')           // but theirs is on record
  assert.equal(lastHistory(db).new_value, 'Pune')
})

test('a needs_attention row locks its fields too', () => {
  const db = fresh()
  insertQueueRow(db, 'contact', 1, ['city'], 'needs_attention')
  assert.equal(applyIncomingField(db, inc()), 'locked')
  // spec §7: unlocking it would let the sweep quietly undo the finance user's
  // change -- the exact work the human is there to review.
})

test('a queue row locks only the fields it names', () => {
  const db = fresh()
  makeCustomer(db, 5)
  insertQueueRow(db, 'contact', 1, ['phone'], 'pending')
  assert.equal(applyIncomingField(db, inc()), 'applied')     // city is not pending
})

// ---- step 3: the late echo, after the lock has gone ----------------------

test('an echo arriving after the queue row is deleted does not revert a newer edit', () => {
  const db = fresh()
  setLastSentValue(db, 'contact', 1, 'city', 'Noida')        // we sent Noida, row gone
  applyChange(db, {                                          // then finance saved Mumbai
    recordType: 'contact', recordId: 1, fieldName: 'city', newValue: 'Mumbai',
    changedBy: 'finance@client', changedAt: T('10:00:06'), source: 'portal',
  })
  setLastSentValue(db, 'contact', 1, 'city', 'Mumbai')
  // the OLD Noida echo arrives at 10:00:20, stamped with Salesforce's later clock
  assert.equal(
    applyIncomingField(db, inc({ value: 'Noida', occurredAt: T('10:00:20') })),
    'late-echo',
  )
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Mumbai')
  assert.equal(lastHistory(db).outcome, 'superseded')
})

test('nothing on the inbound path ever writes last_sent_values', () => {
  const db = fresh()
  setLastSentValue(db, 'contact', 1, 'city', 'Delhi')
  applyIncomingField(db, inc({ value: 'Noida' }))                        // same-value
  applyIncomingField(db, inc({ value: 'Delhi', occurredAt: T('11:00:00') })) // late-echo
  applyIncomingField(db, inc({ value: 'Agra', occurredAt: T('09:00:00') }))  // stale
  applyIncomingField(db, inc({ value: 'Pune' }))                         // applied
  assert.deepEqual(JSON.parse(getFieldState(db, 'contact', 1, 'city')!.last_sent_values), ['Delhi'])
  // If inbound could move it, step 3 would start mistaking real edits for echoes.
})

// ---- step 4: ordering, precise payloads ----------------------------------

test('newer precise beats older', () => {
  const db = fresh()
  assert.equal(applyIncomingField(db, inc()), 'applied')
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Pune')
})

test('older precise is stale and is kept as superseded history', () => {
  const db = fresh()
  assert.equal(applyIncomingField(db, inc({ occurredAt: T('09:00:00') })), 'stale')
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Noida')
  assert.equal(lastHistory(db).outcome, 'superseded')
  assert.equal(lastHistory(db).new_value, 'Pune')      // the losing value is kept
})

test('a precise payload always beats an approximate incumbent, even if older', () => {
  const db = openDb(':memory:')
  makeContact(db, 1)
  applyChange(db, {                                    // an approximate guess at 11:00
    recordType: 'contact', recordId: 1, fieldName: 'city', newValue: 'Noida',
    changedBy: 'sales@vendor.com', changedAt: T('11:00:00'), source: 'reconciliation',
    timeIsApproximate: true,
  })
  assert.equal(applyIncomingField(db, inc({ occurredAt: T('09:00:00') })), 'applied')
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Pune')
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.time_is_approximate, 0)
  // the guess is provisional by design -- spec §5 step 4
})

// ---- step 4: ordering, whole-record payloads -----------------------------

test('a whole-record payload does not compare times at all', () => {
  const db = fresh('Noida', T('11:00:00'))
  // the sweep says Pune with a record-level time of 10:00 -- older!
  // unlocked means Salesforce accepted Noida, so Pune came after it -> apply
  assert.equal(
    applyIncomingField(db, inc({ occurredAt: T('10:00:00'), approximate: true })),
    'applied',
  )
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Pune')
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.time_is_approximate, 1)
})

// ---- the tie-break -- spec §7 --------------------------------------------

test('tie with a portal incumbent: Salesforce wins', () => {
  const db = fresh('Noida', T('10:00:00'), 'portal')
  assert.equal(applyIncomingField(db, inc({ occurredAt: T('10:00:00') })), 'applied')
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Pune')
})

test('tie with a salesforce incumbent: first applied wins', () => {
  const db = fresh('Noida', T('10:00:00'), 'salesforce')
  assert.equal(applyIncomingField(db, inc({ occurredAt: T('10:00:00') })), 'stale')
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Noida')
  // two sales edits both stamped 10:00:00 arriving out of order.
  // Without this, the older would overwrite the newer.
})

// ---- the loop rule -- spec §9 --------------------------------------------

test('nothing inbound ever touches outbound_queue', () => {
  const db = fresh()
  setLastSentValue(db, 'contact', 1, 'city', 'Delhi')
  applyIncomingField(db, inc({ value: 'Noida' }))                            // same-value
  applyIncomingField(db, inc({ value: 'Delhi', occurredAt: T('11:30:00') })) // late-echo
  applyIncomingField(db, inc({ occurredAt: T('09:00:00') }))                 // stale
  applyIncomingField(db, inc())                                              // applied
  applyIncomingField(db, inc({ approximate: true, value: 'Agra' }))          // whole-record
  assert.equal(db.prepare('SELECT count(*) AS c FROM outbound_queue').get().c, 0)
})

// ---- the record lookup -- spec §5 ----------------------------------------

test('resolveRecordId matches on salesforce_id first', () => {
  const db = openDb(':memory:')
  makeContact(db, 42, null, 'SF-9')
  assert.equal(resolveRecordId(db, 'contact', 'SF-9'), 42)
  assert.equal(contactCount(db), 1)
})

test('resolveRecordId falls back to our own reference', () => {
  const db = openDb(':memory:')
  makeContact(db, 4417)                           // created, salesforce_id not back yet
  assert.equal(resolveRecordId(db, 'contact', 'SF-991', '4417'), 4417)
  assert.equal(getContact(db, 4417).salesforce_id, 'SF-991')   // and it is filled in
  assert.equal(contactCount(db), 1)                            // not two
})

test('resolveRecordId creates only when both lookups miss', () => {
  const db = openDb(':memory:')
  const id = resolveRecordId(db, 'contact', 'SF-NEW')
  assert.equal(getContact(db, id).salesforce_id, 'SF-NEW')
  assert.equal(contactCount(db), 1)
  assert.equal(resolveRecordId(db, 'contact', 'SF-NEW'), id)   // called twice, same row
})

// ---- Review Focus #2 -----------------------------------------------------

test('a contact naming a customer we have never seen creates a stub', () => {
  const db = openDb(':memory:')
  const id = resolveCustomerId(db, 'SF-NEW')
  assert.equal(getCustomer(db, id).salesforce_id, 'SF-NEW')
  assert.equal(getCustomer(db, id).name, null)        // filled in later, by the normal rules
  assert.equal(resolveCustomerId(db, 'SF-NEW'), id)   // called twice, same row
})
