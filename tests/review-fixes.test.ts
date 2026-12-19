// Regression tests for the findings of the final whole-branch review.
// Each one failed before the fix it is named for.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { connect } from 'node:net'
import { openDb } from '../src/db.ts'
import { applyChange, getValue, getFieldState } from '../src/state.ts'
import { applyIncomingField, resolveRecordId } from '../src/inbound.ts'
import { startWebhookServer, resetCounters } from '../src/webhook.ts'
import { processStoredEvents } from '../src/processor.ts'
import { RateLimiter } from '../src/ratelimit.ts'
import { Worker } from '../src/outbound.ts'
import { runSweep } from '../src/sweep.ts'
import { savePortalEdit } from '../src/portal.ts'
import { startFakeSalesforce } from '../src/fake-salesforce.ts'
import { makeContact, makeCustomer, getContact, contactCount } from './helpers.ts'

const T = (s: string) => `2026-12-19T${s}.000Z`
const SECRET = 'shh'
const sign = (b: string) => createHmac('sha256', SECRET).update(b).digest('hex')

// ---------------------------------------------------------------- finding 1
test('a confirmed value is no longer a guess, so an older event cannot beat it', () => {
  const db = openDb(':memory:')
  makeContact(db, 1)

  // 10:00 the sweep recovers a value. The time is a record-level guess.
  applyIncomingField(db, {
    recordType: 'contact', recordId: 1, fieldName: 'city', value: 'Pune',
    changedBy: 'sales@vendor.com', occurredAt: T('10:00:00'),
    approximate: true, eventId: null, source: 'reconciliation',
  })

  // 10:30 the real webhook for that same change arrives. Same value, precise
  // time. The field is now confirmed at 10:30, not guessed.
  applyIncomingField(db, {
    recordType: 'contact', recordId: 1, fieldName: 'city', value: 'Pune',
    changedBy: 'sales@vendor.com', occurredAt: T('10:30:00'),
    approximate: false, eventId: 'evt-echo',
  })
  const after = getFieldState(db, 'contact', 1, 'city')
  assert.equal(after?.changed_at, T('10:30:00'), 'clock moved to the confirmed time')
  assert.equal(after?.time_is_approximate, 0, 'and it is no longer a guess')

  // 10:20 an older webhook arrives late. It must lose.
  const out = applyIncomingField(db, {
    recordType: 'contact', recordId: 1, fieldName: 'city', value: 'Agra',
    changedBy: 'sales@vendor.com', occurredAt: T('10:20:00'),
    approximate: false, eventId: 'evt-old',
  })
  assert.equal(out, 'stale')
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Pune')
})

// ---------------------------------------------------------------- finding 6
test('a reference is only trusted for a record that has no salesforce_id yet', () => {
  const db = openDb(':memory:')
  makeContact(db, 1, undefined, 'SF-1')   // already linked to SF-1

  // A payload naming SF-999 but carrying reference "1". Contact 1 belongs to
  // SF-1, so it must NOT be reused: that would merge two Salesforce records.
  const id = resolveRecordId(db, 'contact', 'SF-999', '1')
  assert.notEqual(id, 1, 'did not graft SF-999 onto SF-1 record')
  assert.equal(getContact(db, 1).salesforce_id, 'SF-1', 'SF-1 link untouched')
  assert.equal(contactCount(db), 2)
})

// ---------------------------------------------------------------- finding 3
test('the front door accepts the webhook shape printed in the brief', async () => {
  const db = openDb(':memory:')
  makeContact(db, 1, undefined, '0031A00000Abc')
  resetCounters()
  const server = await startWebhookServer(db, SECRET, 0)
  const port = (server.address() as any).port
  try {
    // Copied from the brief's "Sample webhook", field names and all.
    const raw = JSON.stringify({
      eventId: 'evt_1001',
      recordId: '0031A00000Abc',
      objectType: 'Contact',
      occurredAt: T('11:30:04'),
      changedBy: 'sales.user@client.example',
      changedFields: { phone: '+919876543210' },
    })
    const res = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', body: raw, headers: { 'x-signature': sign(raw) },
    })
    assert.equal(res.status, 200, "the brief's own payload is accepted")

    processStoredEvents(db, 10, T('11:31:00'))
    assert.equal(getValue(db, 'contact', 1, 'phone'), '+919876543210',
      'and it is applied to the right record')
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
})

// ---------------------------------------------------------------- finding 9
test('a body split mid-character is still verified and applied', async () => {
  const db = openDb(':memory:')
  makeContact(db, 1, undefined, 'SF-1')
  resetCounters()
  const server = await startWebhookServer(db, SECRET, 0)
  const port = (server.address() as any).port
  try {
    // A real name, in Devanagari. Its bytes get split across two TCP writes.
    const raw = JSON.stringify({
      eventId: 'evt-utf8', recordType: 'contact', recordId: 'SF-1',
      fields: { full_name: 'रमेश कुमार' },
      changedBy: 'sales@vendor.com', occurredAt: T('11:00:00'),
    })
    const buf = Buffer.from(raw, 'utf8')
    const cut = buf.indexOf(Buffer.from('रमेश', 'utf8')) + 1   // inside a character
    const head =
      `POST /webhook HTTP/1.1\r\nHost: x\r\nx-signature: ${sign(raw)}\r\n`
      + `Content-Type: application/json\r\nContent-Length: ${buf.length}\r\n\r\n`

    const status = await new Promise<number>((resolve, reject) => {
      const sock = connect(port, '127.0.0.1', () => {
        sock.write(head)
        sock.write(buf.subarray(0, cut))
        setTimeout(() => sock.write(buf.subarray(cut)), 20)
      })
      let got = ''
      sock.on('data', (d) => {
        got += d.toString()
        if (got.includes('\r\n')) { sock.end(); resolve(Number(got.split(' ')[1])) }
      })
      sock.on('error', reject)
    })
    assert.equal(status, 200, 'signature still verifies across the split')

    processStoredEvents(db, 10, T('11:01:00'))
    assert.equal(getValue(db, 'contact', 1, 'full_name'), 'रमेश कुमार',
      'and the name is stored intact')
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
})

// ---------------------------------------------------------------- finding 7
test('a create whose response carries no id is retried, not silently stranded', async () => {
  const db = openDb(':memory:')
  makeCustomer(db, 1)
  savePortalEdit(db, 'customer', 1, { name: 'Acme' }, 'finance@client', T('10:00:00'))

  const limiter = new RateLimiter(1000)
  // A 2xx with an empty body. A-6 says this cannot happen; if it does, the
  // record must not be left with no salesforce_id and nothing queued.
  const w = new Worker(db, async () => ({ kind: 'success', body: {} }), limiter)
  await w.tick(T('10:00:01'))
  limiter.stop()

  const row = db.prepare('SELECT * FROM outbound_queue WHERE record_id = 1').get()
  assert.ok(row, 'the row is still owed')
  assert.notEqual(row.status, 'done')
  assert.equal(db.prepare('SELECT salesforce_id FROM customers WHERE id=1').get().salesforce_id,
    null, 'no id was invented')
})

// ---------------------------------------------------------------- finding 4
test('worker retries and sweep pages really do share one budget', async () => {
  const db = openDb(':memory:')
  makeCustomer(db, 1, 'SF-1')
  makeCustomer(db, 2, 'SF-2')
  savePortalEdit(db, 'customer', 1, { name: 'A' }, 'finance@client', T('10:00:00'))
  savePortalEdit(db, 'customer', 2, { name: 'B' }, 'finance@client', T('10:00:00'))

  const limiter = new RateLimiter(1000)

  // Two writes, the first of which fails once and is retried: 3 calls.
  let n = 0
  const send = async () => {
    n += 1
    return n === 1 ? { kind: 'temporary', error: 'flaky' } : { kind: 'success', body: { id: `SF-${n}` } }
  }
  const w = new Worker(db, send as any, limiter)
  await w.tick(T('10:00:01'))
  await w.tick(T('10:05:00'))            // past the backoff, so the retry goes

  // A sweep over two pages: 2 more calls on the SAME limiter.
  let page = 0
  const fetchChanged = async () => {
    page += 1
    return page === 1
      ? { records: [], cursor: 'p2' }
      : { records: [], cursor: null }
  }
  await runSweep(db, fetchChanged as any, T('10:06:00'), limiter)
  limiter.stop()

  assert.equal(n + page, limiter.used(),
    'every write, every retry and every sweep page came out of one budget')
  assert.ok(n >= 3, 'the retry really happened')
  assert.equal(page, 2, 'both sweep pages really happened')
})

// ---------------------------------------------------------------- finding 2
test('the create echo carries our reference, so it cannot duplicate the record', async () => {
  const db = openDb(':memory:')
  makeContact(db, 7)              // no salesforce_id yet
  savePortalEdit(db, 'contact', 7, { full_name: 'Ramesh' }, 'finance@client', T('10:00:00'))

  const fake = await startFakeSalesforce({ maxPerSecond: 1000 })
  try {
    const limiter = new RateLimiter(1000)
    const { makeHttpSender } = await import('../src/outbound.ts')
    const w = new Worker(db, makeHttpSender(fake.url), limiter)
    await w.tick(T('10:00:01'))
    limiter.stop()

    const bodies = fake.webhooks().map((w) => JSON.parse(w.body))
    const create = bodies.find((b) => b.changedFields?.full_name === 'Ramesh')
    assert.ok(create, 'the fake posted the create echo')
    assert.equal(create.reference, '7', 'and it names our reference')

    // Feed that echo back in. It must land on contact 7, not make a second one.
    const id = resolveRecordId(db, 'contact', create.recordId, create.reference)
    assert.equal(id, 7)
    assert.equal(contactCount(db), 1)
  } finally { fake.stop() }
})
