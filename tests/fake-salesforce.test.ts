import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { startFakeSalesforce, type Fake } from '../src/fake-salesforce.ts'

const SECRET = 'test-secret'

async function call(url: string, method: string, path: string, body?: unknown) {
  const res = await fetch(url + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

const create = (f: Fake, ref: string, fields: Record<string, string>) =>
  call(f.url, 'POST', '/records/contact', { reference: ref, fields })

test('ids are minted SF-1, SF-2 in order and records() is keyed by them', async () => {
  const f = await startFakeSalesforce({})
  const a = await create(f, '1', { city: 'Noida' })
  const b = await create(f, '2', { city: 'Pune' })
  assert.equal(a.body.id, 'SF-1')
  assert.equal(b.body.id, 'SF-2')
  assert.deepEqual([...f.records().keys()], ['SF-1', 'SF-2'])
  assert.equal(f.records().get('SF-1')!.city, 'Noida')
  await f.stop()
})

test('a create returns an id, and the same reference again returns 409 with that id', async () => {
  const f = await startFakeSalesforce({})
  const first = await create(f, '4417', { city: 'Noida' })
  assert.equal(first.status, 201)
  const again = await create(f, '4417', { city: 'Noida' })
  assert.equal(again.status, 409)
  assert.equal(again.body.id, first.body.id)   // the expected answer when a response was lost
  assert.equal(f.records().size, 1)            // and no second record
  await f.stop()
})

test('over the cap it answers 429, and both counters see it', async () => {
  const f = await startFakeSalesforce({ maxPerSecond: 5 })
  const results = []
  for (let i = 0; i < 6; i++) results.push(await create(f, String(i), { city: 'x' }))
  assert.equal(results[5].status, 429)
  assert.equal(f.rejectedCount(), 1)
  assert.equal(f.callCount(), 6)   // the cap counts every call, not just the good ones
  await f.stop()
})

test('setDown(true) makes every call fail, setDown(false) restores it', async () => {
  const f = await startFakeSalesforce({})
  f.setDown(true)
  await assert.rejects(() => create(f, '1', { city: 'x' }))
  f.setDown(false)
  assert.equal((await create(f, '1', { city: 'x' })).status, 201)
  await f.stop()
})

test('failNext(permanent) answers 422 for the next call only', async () => {
  const f = await startFakeSalesforce({})
  f.failNext('permanent', 1)
  assert.equal((await create(f, '1', { city: 'x' })).status, 422)
  assert.equal((await create(f, '1', { city: 'x' })).status, 201)
  await f.stop()
})

test('failNext(temporary) answers 503 for the next call only', async () => {
  const f = await startFakeSalesforce({})
  f.failNext('temporary', 1)
  assert.equal((await create(f, '1', { city: 'x' })).status, 503)
  assert.equal((await create(f, '1', { city: 'x' })).status, 201)
  await f.stop()
})

test('an edit posts a signed webhook, and webhooks() captures it', async () => {
  const seen: any[] = []
  const sink = await startSink(seen)
  const f = await startFakeSalesforce({ webhookUrl: sink.url, secret: SECRET })
  await create(f, '1', { city: 'Noida' })
  f.edit('contact', 'SF-1', { city: 'Pune' }, 'sales@vendor.com', '2026-12-19T10:00:00.123Z')
  await f.flushWebhooks()

  const w = f.webhooks().at(-1)!
  const expected = createHmac('sha256', SECRET).update(w.body).digest('hex')
  assert.equal(w.signature, expected)
  // Two: Salesforce announces the create as well as the edit. That create echo
  // is exactly what the loop rule (spec §9) has to survive, so the fake must send it.
  assert.equal(seen.length, 2)                       // they really went over the wire
  // The names are the brief's own: objectType and changedFields.
  const first = JSON.parse(seen[0].body)
  assert.equal(first.changedFields.city, 'Noida')
  assert.equal(first.objectType, 'contact')
  assert.equal(first.reference, '1', 'a create echo names the reference we gave')
  const second = JSON.parse(seen[1].body)
  assert.equal(second.changedFields.city, 'Pune')
  assert.equal(second.reference, undefined, 'an ordinary edit has no reference')
  await f.stop(); await sink.stop()
})

test('the webhooks it posts have second-rounded times', async () => {
  const f = await startFakeSalesforce({ secret: SECRET })
  await create(f, '1', { city: 'Noida' })
  f.edit('contact', 'SF-1', { city: 'Pune' }, 'sales@vendor.com', '2026-12-19T10:00:00.789Z')
  assert.match(JSON.parse(f.webhooks().at(-1)!.body).occurredAt, /:\d\d\.000Z$/)
  // Salesforce may round to the second. A millisecond-precise fake would never
  // produce the tie the spec's §7 tie-break exists for.
  await f.stop()
})

test('changed-since returns whole records with one record-level time, 200 at a time', async () => {
  const f = await startFakeSalesforce({ maxPerSecond: 100000 })   // not what this test is about
  for (let i = 0; i < 205; i++) await create(f, String(i), { city: 'x' })
  const page = await call(f.url, 'GET', '/changed-since?since=2000-01-01T00:00:00.000Z')
  assert.equal(page.body.records.length, 200)
  assert.ok(page.body.cursor)
  // This is A-3b: no per-field times. The fake must NOT offer them, or our sweep
  // would be tested against a capability we have not been promised.
  assert.equal('fieldTimes' in page.body.records[0], false)
  assert.ok(page.body.records[0].changedAt)
  assert.ok(page.body.records[0].fields)

  const rest = await call(f.url, 'GET',
    `/changed-since?since=2000-01-01T00:00:00.000Z&cursor=${page.body.cursor}`)
  assert.equal(rest.body.records.length, 5)
  assert.equal(rest.body.cursor, undefined)
  await f.stop()
})

test('changed-since only returns records changed after since', async () => {
  const f = await startFakeSalesforce({})
  await create(f, '1', { city: 'Noida' })
  f.edit('contact', 'SF-1', { city: 'Pune' }, 'sales@vendor.com', '2026-12-19T10:00:00.000Z')
  const before = await call(f.url, 'GET', '/changed-since?since=2026-12-19T09:00:00.000Z')
  const after = await call(f.url, 'GET', '/changed-since?since=2026-12-19T11:00:00.000Z')
  assert.equal(before.body.records.length, 1)
  assert.equal(after.body.records.length, 0)
  await f.stop()
})

// a tiny server that records what the fake posts to it
async function startSink(into: any[]) {
  const { createServer } = await import('node:http')
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      into.push({ body, signature: req.headers['x-signature'] })
      res.writeHead(200).end()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => new Promise<void>((r) => server.close(() => r())),
  }
}
