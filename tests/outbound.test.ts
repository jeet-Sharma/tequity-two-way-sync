import test from 'node:test'
import assert from 'node:assert/strict'
import { unlinkSync } from 'node:fs'
import { openDb } from '../src/db.ts'
import { applyChange, getValue, getFieldState, wasSentByUs } from '../src/state.ts'
import { savePortalEdit } from '../src/portal.ts'
import { applyIncomingField } from '../src/inbound.ts'
import { RateLimiter } from '../src/ratelimit.ts'
import { Worker, makeHttpSender, type SendResult } from '../src/outbound.ts'
import { startFakeSalesforce, type Fake } from '../src/fake-salesforce.ts'
import {
  makeContact, makeCustomer, queueRow, queueRowCount, getContact, lastHistory,
} from './helpers.ts'

const T = (s: string) => `2026-12-19T${s}.000Z`
const limiter = () => new RateLimiter(100000)

function fresh() {
  const db = openDb(':memory:')
  makeContact(db, 1)
  return db
}

// ---- the version gate (REGRESSION: concurrent edits) --------------------

test('a save landing mid-flight is not marked as sent', async () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))   // version 1
  const send = async (): Promise<SendResult> => {                             // in-flight
    savePortalEdit(db, 'contact', 1, { city: 'Mumbai' }, 'f@c', T('10:00:02')) // version 2
    return { kind: 'success', salesforceId: 'SF-1' }
  }
  await new Worker(db, send, limiter()).tick(T('10:00:01'))
  assert.ok(queueRow(db, 'contact', 1))                                       // still pending
  assert.deepEqual(JSON.parse(queueRow(db, 'contact', 1).fields_pending), ['city'])
  assert.equal(queueRow(db, 'contact', 1).status, 'pending')

  // and the NEXT tick sends Mumbai, the current value, not the stale Noida
  let seen: any = null
  await new Worker(db, async (r) => { seen = r; return { kind: 'success' } }, limiter())
    .tick(T('10:00:03'))
  assert.equal(seen.fields.city, 'Mumbai')
  assert.equal(queueRowCount(db), 0)
})

test('a create whose version moved still writes salesforce_id', async () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
  const send = async (): Promise<SendResult> => {
    savePortalEdit(db, 'contact', 1, { city: 'Mumbai' }, 'f@c', T('10:00:02'))
    return { kind: 'success', salesforceId: 'SF-991' }
  }
  await new Worker(db, send, limiter()).tick(T('10:00:01'))
  assert.equal(getContact(db, 1).salesforce_id, 'SF-991')
  // the one write allowed through the gate. Without it the record is stranded
  // and every contact pointing at it is stuck forever.
  assert.ok(queueRow(db, 'contact', 1))        // but the queue row still stands
})

// ---- Review Focus #5 -----------------------------------------------------

test('a permanent error parks the record for a human', async () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
  await new Worker(db, async () => ({ kind: 'permanent', reason: 'bad picklist' }), limiter())
    .tick(T('10:00:01'))
  assert.equal(queueRow(db, 'contact', 1).status, 'needs_attention')
  assert.match(queueRow(db, 'contact', 1).last_error, /bad picklist/)
})

test('a permanent error on a record a newer edit has corrected goes back to pending', async () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
  const send = async (): Promise<SendResult> => {
    savePortalEdit(db, 'contact', 1, { city: 'Mumbai' }, 'f@c', T('10:00:02'))  // the fix
    return { kind: 'permanent', reason: 'bad picklist' }
  }
  await new Worker(db, send, limiter()).tick(T('10:00:01'))
  assert.equal(queueRow(db, 'contact', 1).status, 'pending')
  // not parked for a human over a value nobody is using any more
})

// ---- one transaction per outcome ----------------------------------------

test('a crash between writing salesforce_id and clearing the queue leaves neither half', async () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
  const w = new Worker(db, async () => ({ kind: 'success', salesforceId: 'SF-1' }), limiter())
  ;(w as any).failAfterSalesforceId = true           // test hook, see outbound.ts
  await assert.rejects(() => w.tick(T('10:00:01')))
  assert.equal(getContact(db, 1).salesforce_id, null)   // rolled back
  assert.ok(queueRow(db, 'contact', 1))                 // and the work is still owed
  // spec §6: a record that exists in Salesforce with no id on our side is
  // permanently stuck, so the two writes must be one transaction.
})

// ---- classification (makeHttpSender) ------------------------------------

test('429 becomes temporary and the work is kept', async () => {
  const fake = await startFakeSalesforce({ maxPerSecond: 1 })
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
  const sender = makeHttpSender(fake.url)
  await sender({ op: 'create', recordType: 'contact', reference: '9', fields: {} })  // uses the 1
  const second = await sender({ op: 'create', recordType: 'contact', reference: '1', fields: {} })
  assert.deepEqual(second, { kind: 'temporary' })
  // spec §6 / FR-13: we slow down, we do not drop
  await fake.stop()
})

test('409 becomes already-exists, 422 becomes permanent, 503 becomes temporary', async () => {
  const fake = await startFakeSalesforce({})
  const sender = makeHttpSender(fake.url)
  const req = { op: 'create' as const, recordType: 'contact' as const, reference: '1', fields: {} }

  const first = await sender(req)
  assert.equal(first.kind, 'success')
  const again = await sender(req)
  assert.deepEqual(again, { kind: 'already-exists', salesforceId: 'SF-1' })

  fake.failNext('permanent', 1)
  assert.equal((await sender({ ...req, reference: '2' })).kind, 'permanent')
  fake.failNext('temporary', 1)
  assert.equal((await sender({ ...req, reference: '3' })).kind, 'temporary')
  await fake.stop()
})

test('a connection refused becomes temporary, not permanent', async () => {
  const fake = await startFakeSalesforce({})
  const sender = makeHttpSender(fake.url)
  fake.setDown(true)
  const r = await sender({ op: 'create', recordType: 'contact', reference: '1', fields: {} })
  assert.deepEqual(r, { kind: 'temporary' })
  await fake.stop()
})

// ---- creates and relationships ------------------------------------------

test('"already exists" is a success, not a failure', async () => {
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
  await new Worker(db, async () => ({ kind: 'already-exists', salesforceId: 'SF-77' }), limiter())
    .tick(T('10:00:01'))
  assert.equal(getContact(db, 1).salesforce_id, 'SF-77')
  assert.equal(queueRowCount(db), 0)
})

test('a timeout followed by a retry creates exactly one record', async () => {
  const fake = await startFakeSalesforce({})
  const db = fresh()
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
  const real = makeHttpSender(fake.url)
  let first = true
  const flaky = async (r: any): Promise<SendResult> => {
    const out = await real(r)
    if (first) { first = false; return { kind: 'temporary' } }   // response lost in transit
    return out
  }
  const w = new Worker(db, flaky, limiter())
  await w.tick(T('10:00:01'))                 // lands in Salesforce; we never hear
  assert.equal(queueRow(db, 'contact', 1).attempts, 1)
  await w.tick(T('10:10:00'))                 // retry: 409, taken as success
  assert.equal(fake.records().size, 1)        // A-6: our id as the reference makes this safe
  assert.equal(getContact(db, 1).salesforce_id, 'SF-1')
  assert.equal(queueRowCount(db), 0)
  await fake.stop()
})

test('a contact waits for its customer to get a salesforce_id', async () => {
  const db = openDb(':memory:')
  makeCustomer(db, 7)
  makeContact(db, 1, 7)
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
  let calls = 0
  const w = new Worker(db, async () => { calls++; return { kind: 'success' } }, limiter())
  await w.tick(T('10:00:01'))
  assert.equal(calls, 0)                       // held back
  assert.ok(queueRow(db, 'contact', 1))
  db.exec("UPDATE customers SET salesforce_id='SF-3' WHERE id=7")
  await w.tick(T('10:00:02'))
  assert.equal(calls, 1)
})

test("customer_id is sent as the customer's salesforce_id, never ours", async () => {
  const db = openDb(':memory:')
  makeCustomer(db, 7, 'SF-3')
  makeContact(db, 1, null, 'SF-9')
  savePortalEdit(db, 'contact', 1, { customer_id: '7' }, 'f@c', T('10:00:00'))
  let seen: any = null
  await new Worker(db, async (r) => { seen = r; return { kind: 'success' } }, limiter())
    .tick(T('10:00:01'))
  assert.equal(seen.fields.customer_id, 'SF-3')
  // sending our own 7 would point the contact at a record Salesforce does not have
})

// ---- REGRESSION: delayed echo -------------------------------------------

test('the full echo story, end to end', async () => {
  const db = fresh()
  const sent: string[] = []
  const send = async (r: any): Promise<SendResult> => {
    sent.push(r.fields.city); return { kind: 'success', salesforceId: 'SF-1' }
  }
  const w = new Worker(db, send, limiter())

  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))   // queued, locked
  await w.tick(T('10:00:05'))                        // row deleted, Noida remembered
  assert.ok(wasSentByUs(db, 'contact', 1, 'city', 'Noida'))

  savePortalEdit(db, 'contact', 1, { city: 'Mumbai' }, 'f@c', T('10:00:06'))
  await w.tick(T('10:00:07'))
  assert.deepEqual(sent, ['Noida', 'Mumbai'])

  // Salesforce only applied our Noida write at 10:00:08, so its echo is stamped
  // LATER than the Mumbai save it would revert.
  const outcome = applyIncomingField(db, {
    recordType: 'contact', recordId: 1, fieldName: 'city', value: 'Noida',
    changedBy: 'integration', occurredAt: T('10:00:08'), approximate: false,
  })
  assert.equal(outcome, 'late-echo')
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Mumbai')
  assert.equal(lastHistory(db).outcome, 'superseded')
})

// ---- REGRESSION: restart recovery (outbound) ----------------------------

test('a pending call survives losing every bit of in-memory state', async () => {
  const fake = await startFakeSalesforce({})
  const f = tmp()
  let db = openDb(f)
  makeContact(db, 1)
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
  fake.setDown(true)
  await new Worker(db, makeHttpSender(fake.url), limiter()).tick(T('10:00:01'))
  assert.ok(queueRow(db, 'contact', 1))        // failed, stays pending
  db.close()                                   // everything in memory is gone

  db = openDb(f)                               // fresh handle, fresh Worker
  fake.setDown(false)
  await new Worker(db, makeHttpSender(fake.url), limiter()).tick(T('10:05:00'))
  assert.equal(queueRowCount(db), 0)           // it went, after the restart
  assert.equal(fake.records().get('SF-1')!.city, 'Noida')
  db.close(); unlinkSync(f); await fake.stop()
})

// ---- rate limiting -------------------------------------------------------

test('the worker never exceeds the cap the fake enforces', async () => {
  const fake = await startFakeSalesforce({ maxPerSecond: 100 })
  const db = openDb(':memory:')
  for (let i = 1; i <= 300; i++) {
    makeContact(db, i)
    savePortalEdit(db, 'contact', i, { city: 'x' }, 'f@c', T('10:00:00'))
  }
  const l = new RateLimiter(80)
  const w = new Worker(db, makeHttpSender(fake.url), l)
  while (queueRowCount(db) > 0) await w.tick(T('10:00:01'))
  assert.equal(fake.rejectedCount(), 0)
  assert.equal(fake.records().size, 300)
  l.stop(); await fake.stop()
})

// ---- the loop rule, from the other side ---------------------------------

test('a full round trip settles and stops', async () => {
  const db = fresh()
  const fake = await startFakeSalesforce({})
  const w = new Worker(db, makeHttpSender(fake.url), limiter())
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
  await w.tick(T('10:00:01'))
  assert.equal(queueRowCount(db), 0)

  // the fake posts an echo; we feed it through the inbound rule
  const echo = JSON.parse(fake.webhooks().at(-1)!.body)
  applyIncomingField(db, {
    recordType: 'contact', recordId: 1, fieldName: 'city', value: echo.changedFields.city,
    changedBy: echo.changedBy, occurredAt: echo.occurredAt, approximate: false,
  })
  assert.equal(queueRowCount(db), 0)        // nothing queued back. There is no step 5.
  await w.tick(T('10:00:10'))
  assert.equal(queueRowCount(db), 0)        // and it stays empty
  await fake.stop()
})

function tmp(): string {
  return `${process.env.TEMP || '/tmp'}/tws-worker-${process.pid}-${Date.now()}.db`
}
