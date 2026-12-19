import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { openDb } from '../src/db.ts'
import { getValue } from '../src/state.ts'
import { savePortalEdit } from '../src/portal.ts'
import {
  startWebhookServer, verifySignature, badSignatureCount, resetCounters,
} from '../src/webhook.ts'
import { processStoredEvents, nearMissStaleCount } from '../src/processor.ts'
import {
  makeContact, makeCustomer, eventRow, eventCount, historyCount, lastHistory,
  getContact, contactCount,
} from './helpers.ts'

const SECRET = 'shh'
const T = (s: string) => `2026-12-19T${s}.000Z`
const sign = (b: string) => createHmac('sha256', SECRET).update(b).digest('hex')

const body = (over: Record<string, unknown> = {}) => JSON.stringify({
  eventId: 'evt-1', recordType: 'contact', recordId: 'SF-1',
  fields: { city: 'Pune' }, changedBy: 'sales@vendor.com', occurredAt: T('11:00:00'),
  ...over,
})

async function withServer(fn: (url: string, db: any) => Promise<void>, file?: string) {
  const db = openDb(file ?? ':memory:')
  resetCounters()
  const server = await startWebhookServer(db, SECRET, 0)
  const port = (server.address() as any).port
  try { await fn(`http://127.0.0.1:${port}`, db) } finally {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) })
  }
}

const post = (url: string, b: string, sig: string) =>
  fetch(url + '/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': sig },
    body: b,
  }).then(async (r) => ({ status: r.status, body: await r.text() }))

// ---- the front door ------------------------------------------------------

test('verifySignature accepts a good signature and rejects a bad one', () => {
  const b = body()
  assert.equal(verifySignature(SECRET, b, sign(b)), true)
  assert.equal(verifySignature(SECRET, b, sign(b).replace(/.$/, '0')), false)
  assert.equal(verifySignature(SECRET, b, 'short'), false)   // must not throw
})

test('a bad signature is rejected with 401 and stores nothing', async () => {
  await withServer(async (url, db) => {
    const res = await post(url, body(), 'wrong-signature')
    assert.equal(res.status, 401)
    assert.equal(eventCount(db), 0)
    assert.equal(badSignatureCount(), 1)      // a dashboard number, not a pager
  })
})

test('a malformed body is rejected with 400', async () => {
  await withServer(async (url, db) => {
    assert.equal((await post(url, 'not json', sign('not json'))).status, 400)
    const noId = body({ eventId: undefined })
    assert.equal((await post(url, noId, sign(noId))).status, 400)
    assert.equal(eventCount(db), 0)
  })
})

test('a good one is stored raw and acked, and nothing is applied yet', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))
    db.exec('DELETE FROM outbound_queue')               // pretend it was sent
    const b = body()
    assert.equal((await post(url, b, sign(b))).status, 200)
    assert.equal(eventRow(db, 'evt-1').status, 'stored')
    assert.equal(eventRow(db, 'evt-1').raw_body, b)     // exactly as received
    assert.equal(getValue(db, 'contact', 1, 'city'), 'Noida')   // the OLD value, still
  })
})

// ---- REGRESSION: duplicate events ---------------------------------------

test('the same event_id twice is stored once and applied once', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    const b = body()
    const r1 = await post(url, b, sign(b))
    const r2 = await post(url, b, sign(b))
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)     // still a 200: Salesforce must not retry forever
    assert.equal(eventCount(db), 1)
    processStoredEvents(db, 10, T('11:00:05'))
    assert.equal(historyCount(db), 1)
  })
})

// ---- REGRESSION: older events -------------------------------------------

test("the brief's own out-of-order story", async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    const newer = body({ eventId: 'evt-new', fields: { phone: '222' }, occurredAt: T('10:05:00') })
    const older = body({ eventId: 'evt-old', fields: { phone: '111' }, occurredAt: T('10:00:00') })
    await post(url, newer, sign(newer))     // the 10:05 letter arrives first
    processStoredEvents(db, 10, T('10:06:00'))
    await post(url, older, sign(older))     // then the 10:00 one
    processStoredEvents(db, 10, T('10:07:00'))

    assert.equal(getValue(db, 'contact', 1, 'phone'), '222')
    assert.equal(eventRow(db, 'evt-old').status, 'ignored')
    assert.match(eventRow(db, 'evt-old').note, /stale/)   // ignored WITH a reason
    assert.ok(eventRow(db, 'evt-old').raw_body)           // kept as evidence, not deleted
  })
})

test('an old phone event cannot drag the city backwards', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    const a = body({ eventId: 'e1', fields: { city: 'Pune' }, occurredAt: T('10:05:00') })
    await post(url, a, sign(a)); processStoredEvents(db, 10, T('10:06:00'))
    const b = body({ eventId: 'e2', fields: { city: 'Agra', phone: '111' }, occurredAt: T('10:00:00') })
    await post(url, b, sign(b)); processStoredEvents(db, 10, T('10:07:00'))

    assert.equal(getValue(db, 'contact', 1, 'city'), 'Pune')    // not dragged back
    assert.equal(getValue(db, 'contact', 1, 'phone'), '111')    // but phone is new, so it lands
    // this is what per-field comparison buys us; a record version would fail here
  })
})

test('a near-miss stale rejection is countable', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    const a = body({ eventId: 'e1', occurredAt: T('10:00:03') })
    await post(url, a, sign(a)); processStoredEvents(db, 10, T('10:01:00'))
    const b = body({ eventId: 'e2', fields: { city: 'Agra' }, occurredAt: T('10:00:01') })
    await post(url, b, sign(b)); processStoredEvents(db, 10, T('10:01:00'))
    assert.equal(nearMissStaleCount(db), 1)   // rejected by 2 seconds: our clock-drift signal
  })
})

// ---- Review Focus #1: the create race -----------------------------------

test('a webhook for an unknown recordId that is really our own create', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 4417)             // we created it; salesforce_id not back yet
    const b = body({ recordId: 'SF-991', reference: '4417' })
    await post(url, b, sign(b))
    processStoredEvents(db, 10, T('11:00:05'))
    assert.equal(contactCount(db), 1)                           // not two
    assert.equal(getContact(db, 4417).salesforce_id, 'SF-991')
  })
})

test('a webhook for a genuinely new Salesforce record does create one', async () => {
  await withServer(async (url, db) => {
    const b = body({ recordId: 'SF-NEW' })
    await post(url, b, sign(b))
    processStoredEvents(db, 10, T('11:00:05'))
    assert.equal(contactCount(db), 1)
    assert.equal(getValue(db, 'contact', 1, 'city'), 'Pune')
  })
})

test('a contact naming an unknown customer gets a stub, not an error', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    const b = body({ fields: { customer_id: 'SF-CUST' } })
    await post(url, b, sign(b))
    assert.equal(processStoredEvents(db, 10, T('11:00:05')), 1)
    assert.equal(eventRow(db, 'evt-1').status, 'processed')
    const cust = db.prepare("SELECT * FROM customers WHERE salesforce_id='SF-CUST'").get()
    assert.ok(cust)
    assert.equal(getValue(db, 'contact', 1, 'customer_id'), String(cust.id))  // OUR id
  })
})

test('a history row points back at the webhook that caused it', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    const b = body()
    await post(url, b, sign(b))
    processStoredEvents(db, 10, T('11:00:05'))
    assert.equal(lastHistory(db).caused_by_event_id, 'evt-1')
    // this is what makes "replay the originals through fixed code" possible
  })
})

// ---- failures ------------------------------------------------------------

test('a poison event is retried with growing waits, then marked failed', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    makeContact(db, 2, null, 'SF-2')
    const bad = body({ eventId: 'evt-bad', fields: { not_a_field: 'x' } })
    const good = body({ eventId: 'evt-good', recordId: 'SF-2', fields: { city: 'Pune' } })
    await post(url, bad, sign(bad))
    await post(url, good, sign(good))

    processStoredEvents(db, 10, T('11:00:00'))
    assert.equal(eventRow(db, 'evt-bad').attempts, 1)
    assert.equal(eventRow(db, 'evt-bad').status, 'stored')
    assert.equal(getValue(db, 'contact', 2, 'city'), 'Pune')   // not blocked behind it

    processStoredEvents(db, 10, T('11:10:00'))
    processStoredEvents(db, 10, T('11:20:00'))
    assert.equal(eventRow(db, 'evt-bad').status, 'failed')
    assert.equal(eventRow(db, 'evt-bad').attempts, 3)
    assert.match(eventRow(db, 'evt-bad').note, /unknown field/)
  })
})

test('a failed event is retried only after its next_attempt_at', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    const bad = body({ eventId: 'evt-bad', fields: { not_a_field: 'x' } })
    await post(url, bad, sign(bad))
    processStoredEvents(db, 10, T('11:00:00'))
    processStoredEvents(db, 10, T('11:00:01'))      // too soon
    assert.equal(eventRow(db, 'evt-bad').attempts, 1)
  })
})

test('applying and marking processed happen together', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    const bad = body({ fields: { city: 'Pune', not_a_field: 'x' } })
    await post(url, bad, sign(bad))
    processStoredEvents(db, 10, T('11:00:00'))
    assert.equal(eventRow(db, 'evt-1').status, 'stored')     // never 'processed'
    assert.equal(getValue(db, 'contact', 1, 'city'), null)   // and the good field rolled back
  })
})

// ---- REGRESSION: restart recovery (inbound) -----------------------------

test('an unprocessed event survives a restart', async () => {
  const f = `${process.env.TEMP || '/tmp'}/tws-webhook-${process.pid}-${Date.now()}.db`
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    const b = body()
    await post(url, b, sign(b))                  // stored, not yet processed
    assert.equal(eventRow(db, 'evt-1').status, 'stored')
    db.close()                                   // everything in memory is gone
  }, f)

  const db2 = openDb(f)                          // fresh handle
  assert.equal(processStoredEvents(db2, 10, T('11:00:05')), 1)
  assert.equal(getValue(db2, 'contact', 1, 'city'), 'Pune')
  // spec §10 claims durability in BOTH directions; the outbound half is Task 7's
  db2.close(); unlinkSync(f)
})

// ---- the loop rule -------------------------------------------------------

test('processing a webhook never queues anything outbound', async () => {
  await withServer(async (url, db) => {
    makeContact(db, 1, null, 'SF-1')
    const b = body()
    await post(url, b, sign(b))
    processStoredEvents(db, 10, T('11:00:05'))
    assert.equal(db.prepare('SELECT count(*) AS c FROM outbound_queue').get().c, 0)
  })
})
